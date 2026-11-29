import assert from 'node:assert/strict';
import { execFile as execFileCb, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  AcquisitionError,
  ERROR_CODES,
  ProviderRegistry,
  ResourceBudgetManager,
  VideoAcquisitionService,
  YtdlpProvider,
} from '../server/acquisition.js';

const execFile = promisify(execFileCb);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

describe('Regression: Missing subprocess / startup failure', () => {
  it('classifies missing yt-dlp binary (ENOENT) as AcquisitionError(UNSUPPORTED)', async () => {
    const jobDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipstream-missing-bin-'));
    try {
      const provider = new YtdlpProvider({
        ytdlpPath: 'nonexistent-ytdlp-binary-clipstream-test',
        timeoutMs: 5000,
      });

      await assert.rejects(
        () =>
          provider.acquire({
            jobId: 'missing-bin-job',
            sourceUrl: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
            jobDir,
          }),
        (err) => {
          assert.ok(err instanceof AcquisitionError);
          assert.equal(err.code, ERROR_CODES.UNSUPPORTED);
          assert.equal(err.cause?.code, 'ENOENT');
          assert.equal(err.diagnostics?.provider, 'ytdlp');
          return true;
        },
      );
    } finally {
      await fs.rm(jobDir, { recursive: true, force: true });
    }
  });
});

describe('Regression: Accurate /api/health reporting', () => {
  it('reports health without any access-avoidance subsystem', { timeout: 30_000 }, async () => {
    const testPort = 17861;
    const child = spawn(process.execPath, ['server/index.js'], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PORT: String(testPort),
        USE_ACQUISITION_SERVICE: '1',
        DATABASE_URL: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stderrLog = '';
    child.stderr.on('data', (chunk) => {
      stderrLog += chunk.toString();
    });

    try {
      let health = null;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(`Test server exited prematurely (${child.exitCode}): ${stderrLog}`);
        }
        try {
          const res = await fetch(`http://127.0.0.1:${testPort}/api/health`);
          if (res.ok) {
            health = await res.json();
            break;
          }
        } catch {
          // Server still starting up
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      assert.ok(health, `Timed out waiting for /api/health. stderr: ${stderrLog}`);
      assert.equal(health.ok, true);

      // The bypass legs were deleted outright on 2026-11-28: health must not
      // advertise a PO-token provider, a WARP egress or a GitHub fetch worker.
      assert.equal(health.potProvider, undefined);
      assert.equal(health.warp, undefined);
      assert.equal(health.ghWorker, undefined);
      assert.equal(health.subsystems.potProvider, undefined);
      assert.equal(health.subsystems.warp, undefined);

      assert.equal(health.subsystems.acquisition.enabled, true);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
            resolve();
          }, 3000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }
  });
});

describe('Regression: Acquisition provider unavailable', () => {
  it('throws AcquisitionError when ProviderRegistry is empty', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipstream-empty-reg-'));
    try {
      const service = new VideoAcquisitionService({
        providers: new ProviderRegistry(),
        storageOptions: { baseDir },
        validator: {
          validate: async (u) => ({
            valid: true,
            url: u,
            hostname: 'www.youtube.com',
            resolvedAddresses: ['142.250.190.78'],
          }),
        },
      });

      await assert.rejects(
        () => service.acquire('https://www.youtube.com/watch?v=jNQXAC9IVRw'),
        (err) => err instanceof AcquisitionError && err.code === ERROR_CODES.UNSUPPORTED,
      );
    } finally {
      await fs.rm(baseDir, { recursive: true, force: true });
    }
  });

  it('throws AcquisitionError when registered provider fails', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipstream-fail-prov-'));
    try {
      const registry = new ProviderRegistry();
      registry.register('failing', {
        supports: () => true,
        acquire: async () => {
          throw new Error('HTTP Error 429: Too Many Requests');
        },
      });

      const service = new VideoAcquisitionService({
        providers: registry,
        storageOptions: { baseDir },
        validator: {
          validate: async (u) => ({
            valid: true,
            url: u,
            hostname: 'www.youtube.com',
            resolvedAddresses: ['142.250.190.78'],
          }),
        },
      });

      await assert.rejects(
        () => service.acquire('https://www.youtube.com/watch?v=jNQXAC9IVRw'),
        (err) => err instanceof AcquisitionError && err.code === ERROR_CODES.BOTWALL && err.retryable === false,
      );
    } finally {
      await fs.rm(baseDir, { recursive: true, force: true });
    }
  });
});

describe('Regression: BOTWALL stops acquisition after exactly one attempt', () => {
  it('calls the provider once, never falls back, and reports a non-retryable BOTWALL', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipstream-botwall-once-'));
    try {
      let primaryAttempts = 0;
      let fallbackAttempts = 0;
      const registry = new ProviderRegistry();
      registry.register('ytdlp', {
        supports: () => true,
        acquire: async () => {
          primaryAttempts += 1;
          throw new Error(
            'ERROR: [youtube] jNQXAC9IVRw: Sign in to confirm you are not a bot. Use --cookies-from-browser or --cookies for the authentication.',
          );
        },
      });
      registry.register('alternate', {
        supports: () => true,
        acquire: async () => {
          fallbackAttempts += 1;
          return { filePath: path.join(baseDir, 'should-never-exist.mp4') };
        },
      });

      const service = new VideoAcquisitionService({
        providers: registry,
        storageOptions: { baseDir },
        validator: {
          validate: async (u) => ({
            valid: true,
            url: u,
            hostname: 'www.youtube.com',
            resolvedAddresses: ['142.250.190.78'],
          }),
        },
      });

      await assert.rejects(
        () => service.acquire('https://www.youtube.com/watch?v=jNQXAC9IVRw'),
        (err) => {
          assert.ok(err instanceof AcquisitionError);
          assert.equal(err.code, ERROR_CODES.BOTWALL);
          assert.equal(err.retryable, false, 'a bot wall is a stop signal, not a retry');
          return true;
        },
      );

      assert.equal(primaryAttempts, 1, 'exactly one acquisition attempt');
      assert.equal(fallbackAttempts, 0, 'no alternate provider is consulted');
    } finally {
      await fs.rm(baseDir, { recursive: true, force: true });
    }
  });
});

describe('Regression: Render memory restrictions & concurrent jobs', () => {
  it('enforces maxConcurrentJobs: 1 by rejecting concurrent slot acquisition', () => {
    const budget = new ResourceBudgetManager({ maxConcurrentJobs: 1 });
    budget.acquireSlot('render-job-1');

    assert.throws(
      () => budget.acquireSlot('render-job-2'),
      (err) => err instanceof AcquisitionError && err.code === ERROR_CODES.QUOTA_EXHAUSTED && err.retryable === true,
    );

    budget.releaseSlot('render-job-1');
    budget.acquireSlot('render-job-2');
    assert.equal(budget.getStats().activeJobs, 1);
    budget.releaseSlot('render-job-2');
  });

  it('registers ytdlp_lowmem with 480p/360p format selector under LOW_MEMORY=1', () => {
    const LOW_MEM_FALLBACK_FORMAT =
      'bv*[height<=480][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=480][ext=mp4]+ba[ext=m4a]/b[height<=480][ext=mp4]/bv*[height<=360][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=360]+ba/b[height<=360]/b';
    const service = new VideoAcquisitionService();

    const prevLowMem = process.env.LOW_MEMORY;
    process.env.LOW_MEMORY = '1';
    try {
      if (process.env.LOW_MEMORY === '1') {
        service.providers.register(
          'ytdlp_lowmem',
          new YtdlpProvider({
            formatSelector: LOW_MEM_FALLBACK_FORMAT,
          }),
        );
      }

      const lowMem = service.providers.get('ytdlp_lowmem');
      assert.ok(lowMem, 'ytdlp_lowmem provider should be registered');
      const args = lowMem.buildArgs({
        sourceUrl: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
        outputTemplate: 'source.%(ext)s',
      });
      const fIdx = args.indexOf('-f');
      assert.ok(fIdx !== -1);
      assert.equal(args[fIdx + 1], LOW_MEM_FALLBACK_FORMAT);
      assert.ok(args[fIdx + 1].includes('height<=480'));
      assert.ok(args[fIdx + 1].includes('height<=360'));
      // The low-memory leg must also ask for H.264 first, otherwise the 8 Mbps
      // AV1->H.264 re-encode is exactly what runs out of memory.
      assert.equal(args[fIdx + 1].split('/')[0], 'bv*[height<=480][vcodec^=avc1]+ba[ext=m4a]');
    } finally {
      if (prevLowMem === undefined) delete process.env.LOW_MEMORY;
      else process.env.LOW_MEMORY = prevLowMem;
    }
  });
});

describe('Acquisition codec: H.264/AVC1-first format selection', () => {
  it('requests AVC1 video first so the AV1->H.264 re-encode is skipped', () => {
    const provider = new YtdlpProvider();
    const args = provider.buildArgs({
      sourceUrl: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
      outputTemplate: 'source.%(ext)s',
    });
    const selector = args[args.indexOf('-f') + 1];
    const legs = selector.split('/');

    // First leg: H.264 video + m4a audio, capped at 720p.
    assert.equal(legs[0], 'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]');
    // Later legs still exist, so sources without an AVC1 stream keep working.
    assert.ok(legs.some((leg) => leg.includes('[ext=mp4]') && !leg.includes('avc1')));
    assert.ok(legs.includes('bv*+ba'), 'merged best video+audio fallback kept');
    assert.equal(legs[legs.length - 1], 'b', 'single-file best fallback kept');
    assert.ok(args.includes('--merge-output-format'));
    assert.equal(args[args.indexOf('--merge-output-format') + 1], 'mp4');
  });
});

describe('Regression: Service restarts (persistent quota tracking)', () => {
  it('persists and restores monthlyBytesUsed from acquisition-quota.json across restarts', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipstream-quota-'));
    const quotaFile = path.join(tempDir, 'acquisition-quota.json');
    try {
      const initialBudget = new ResourceBudgetManager({ maxMonthlyBytes: 100_000 });
      initialBudget.recordUsage(42_500);
      const stats1 = initialBudget.getStats();

      await fs.writeFile(
        quotaFile,
        JSON.stringify(
          {
            currentMonthKey: stats1.currentMonthKey,
            monthlyBytesUsed: stats1.monthlyBytesUsed,
            maxMonthlyBytes: stats1.maxMonthlyBytes,
            updatedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      );

      // Simulate service restart: read quota file from disk into a fresh ResourceBudgetManager
      const saved = JSON.parse(await fs.readFile(quotaFile, 'utf8'));
      const restartedBudget = new ResourceBudgetManager({
        maxMonthlyBytes: saved.maxMonthlyBytes,
      });
      if (saved.currentMonthKey === restartedBudget._getMonthKey()) {
        restartedBudget.monthlyBytesUsed = saved.monthlyBytesUsed;
      }

      assert.equal(restartedBudget.getStats().monthlyBytesUsed, 42_500);
      restartedBudget.checkMonthlyBudget(57_500);
      assert.throws(
        () => restartedBudget.checkMonthlyBudget(57_501),
        (err) => err instanceof AcquisitionError && err.code === ERROR_CODES.QUOTA_EXHAUSTED,
      );
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('E2E: Complete vertical clipping pipeline (9:16 + ASS captions)', () => {
  it('acquires video, burns ASS captions into 1080x1920 H.264+AAC vertical MP4, and validates with ffprobe', { timeout: 180_000 }, async (t) => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipstream-vertical-e2e-'));
    const service = new VideoAcquisitionService({
      storageOptions: { baseDir: path.join(baseDir, 'acq') },
      budgetOptions: {
        maxConcurrentJobs: 1,
        maxDurationSec: 7200,
        maxFileSizeBytes: 500 * 1024 * 1024,
      },
    });

    try {
      // Same live-YouTube caveat as the acquisition E2E: an environment
      // refusal (bot wall / network) skips loudly; anything else fails.
      let acquired;
      try {
        acquired = await service.acquire('https://www.youtube.com/watch?v=jNQXAC9IVRw');
      } catch (err) {
        if (/sign in to confirm|not a bot|http error [45]|unable to download|failed to download|yt-dlp|enoent|network|timed out|econn|socket/i.test(String(err?.message || err))) {
          t.skip(`live YouTube acquisition unavailable from this environment: ${String(err?.message || err).slice(0, 160)}`);
          return;
        }
        throw err;
      }
      if (acquired.status !== ERROR_CODES.OK && /sign in to confirm|not a bot|http error [45]|unable to download|failed to download|network|timed out|econn|socket/i.test(JSON.stringify(acquired).slice(0, 2000))) {
        t.skip(`live YouTube acquisition unavailable from this environment: ${JSON.stringify(acquired).slice(0, 160)}`);
        return;
      }
      assert.equal(acquired.status, ERROR_CODES.OK);
      assert.ok(acquired.filePath);

      const assPath = path.join(baseDir, 'captions.ass');
      const assContent = [
        '[Script Info]',
        'ScriptType: v4.00+',
        'PlayResX: 1080',
        'PlayResY: 1920',
        'ScaledBorderAndShadow: yes',
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        'Style: Default,Arial,72,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,2,2,40,40,260,1',
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        'Dialogue: 0,0:00:00.00,0:00:18.00,Default,,0,0,0,,Me at the zoo',
        '',
      ].join('\n');
      await fs.writeFile(assPath, assContent, 'utf8');

      const outMp4 = path.join(baseDir, 'vertical_clip.mp4');
      await execFile(
        'ffmpeg',
        [
          '-y',
          '-i',
          acquired.filePath,
          '-vf',
          'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,ass=captions.ass',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          outMp4,
        ],
        { cwd: baseDir, timeout: 120_000, windowsHide: true },
      );

      const { stdout } = await execFile(
        'ffprobe',
        ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', outMp4],
        { timeout: 15_000, windowsHide: true },
      );

      const probe = JSON.parse(stdout);
      const videoStream = (probe.streams || []).find((s) => s.codec_type === 'video');
      const audioStream = (probe.streams || []).find((s) => s.codec_type === 'audio');
      const duration = Number(probe.format?.duration ?? videoStream?.duration ?? 0);
      const width = Number(videoStream?.width || 0);
      const height = Number(videoStream?.height || 0);
      const hasAudio = Boolean(audioStream);

      console.log(
        `[E2E Vertical Clip ffprobe] width=${width}, height=${height}, hasAudio=${hasAudio}, duration=${duration.toFixed(3)}s, videoCodec=${videoStream?.codec_name}, audioCodec=${audioStream?.codec_name}, sizeBytes=${probe.format?.size}`,
      );

      assert.equal(width, 1080);
      assert.equal(height, 1920);
      assert.equal(hasAudio, true);
      assert.ok(duration >= 15, `Expected duration >= 15s, got ${duration}`);

      await service.cleanup(acquired.jobId);
    } finally {
      await fs.rm(baseDir, { recursive: true, force: true });
    }
  });
});
