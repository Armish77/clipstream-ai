/**
 * Application-level integration test for split acquisition (remote mode).
 *
 * The defect this covers (2026-11-28, production): with ACQUISITION_PROVIDER=remote
 * the job still ran a local yt-dlp metadata/subtitle probe before the remote
 * acquire. From Render's blocked egress that probe died as
 * "ProxyError: Tunnel connection failed: 403 Forbidden" - the remote worker was
 * never called. The test boots the real server (server/index.js), points
 * ACQUISITION_REMOTE_URL at a stand-in worker, and asserts:
 *
 *   - the worker receives exactly one POST /acquire per job,
 *   - the local yt-dlp entry point is never executed (sentinel python shim),
 *   - the legacy YTDLP_PROXY is neither used nor forwarded,
 *   - the delivered MP4 becomes the job's source file,
 *   - an explicit source refusal (BOTWALL) stops the job with no retry and no
 *     fallback to local yt-dlp.
 */
import assert from 'node:assert/strict';
import { execFile as execFileCb, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSIX = process.platform !== 'win32';
let shimEnv = {};
// A permitted source: no YouTube, no bot wall. Only its URL string reaches the
// worker; the stand-in returns a local H.264/AAC MP4.
const SOURCE_URL = 'https://archive.org/details/viracut-remote-mode-fixture';
const BOTWALL_URL = 'https://archive.org/details/viracut-remote-mode-botwall';

let fixtureDir;
let sentinelLog;
let pythonShim;
let mp4;
let remoteServer;
let remotePort;
let remoteMode = 'ok';
let requests = [];
let child;
let childPort;
let stderrLog = '';

async function waitForHealth(deadlineMs = 20_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Test server exited prematurely (${child.exitCode}): ${stderrLog}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${childPort}/api/health`);
      if (res.ok) {
        await res.arrayBuffer();
        return;
      }
    } catch {
      // still starting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for the test server. stderr: ${stderrLog}`);
}

async function postJob(url) {
  const res = await fetch(`http://127.0.0.1:${childPort}/api/process-video`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, captionLang: 'english', async: true }),
  });
  const body = await res.json();
  assert.equal(res.status, 202, `expected an async job, got ${res.status}: ${JSON.stringify(body)}`);
  assert.ok(body.jobId, 'no jobId returned');
  return body.jobId;
}

async function waitForJob(jobId, deadlineMs = 90_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const res = await fetch(`http://127.0.0.1:${childPort}/api/jobs/${jobId}`);
    if (res.ok) {
      const job = await res.json();
      if (job.status !== 'running' && job.status !== 'waiting') return job;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Job ${jobId} did not settle. stderr: ${stderrLog}`);
}

async function sentinelInvocations() {
  return fs.readFile(sentinelLog, 'utf8').catch(() => '');
}

function startRemote() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (!req.url.endsWith('/acquire')) {
          res.writeHead(404);
          return res.end();
        }
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch {}
        requests.push({
          auth: req.headers.authorization || null,
          headers: req.headers,
          body: parsed,
        });
        if (remoteMode === 'botwall') {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            error: 'Sign in to confirm you are not a bot',
            code: 'BOTWALL',
          }));
        }
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': String(mp4.length),
          'x-source-title': encodeURIComponent('Remote Mode Fixture'),
        });
        res.end(mp4);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

describe('Application integration: ACQUISITION_PROVIDER=remote runs no local yt-dlp', () => {
  before(async () => {
    fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), 'viracut-remote-mode-'));
    sentinelLog = path.join(fixtureDir, 'ytdlp-invocations.log');

    // Stand-in for the Python interpreter. Any local yt-dlp metadata or
    // subtitle request would record "-m yt_dlp" here; the assertion at the end
    // is that nothing does.
    if (POSIX) {
      pythonShim = path.join(fixtureDir, 'fake-python');
      await fs.writeFile(pythonShim,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${sentinelLog}"\nexit 2\n`, { mode: 0o755 });
    } else {
      // Windows cannot spawn a shebang file. Use the configured Python's
      // startup hook only in this disposable fixture and its child server.
      pythonShim = process.env.CLIPSTREAM_PYTHON || 'python';
      shimEnv = { PYTHONPATH:fixtureDir, PYTHONDONTWRITEBYTECODE:'1' };
      await fs.writeFile(path.join(fixtureDir, 'sitecustomize.py'), [
        'import os, sys',
        `with open(${JSON.stringify(sentinelLog)}, "a", encoding="utf-8") as log:`,
        '    print(" ".join(sys.orig_argv[1:]), file=log)',
        'os._exit(2)'
      ].join('\n'));
      await assert.rejects(execFile(pythonShim, ['-m','fixture_probe'], {
        env:{...process.env,...shimEnv}, windowsHide:true
      }), err => err.code === 2);
      assert.match(await sentinelInvocations(), /-m fixture_probe/);
    }

    const mp4Path = path.join(fixtureDir, 'fixture.mp4');
    await execFile('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x240:d=2:r=15',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-shortest', mp4Path,
    ], { timeout: 60_000 });
    mp4 = await fs.readFile(mp4Path);

    const remote = await startRemote();
    remoteServer = remote.server;
    remotePort = remote.port;

    childPort = 17862;
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PORT: String(childPort),
        USE_ACQUISITION_SERVICE: '1',
        ACQUISITION_PROVIDER: 'remote',
        GOOGLE_CLIENT_ID: 'qa.example.invalid', GOOGLE_CLIENT_SECRET: 'unused-fixture',
        CLIPVORO_AD_INVENTORY_APPROVED_FOR_GENERAL_AUDIENCE: '1', CLIPVORO_ADULT_ADS_ENABLED: '1',
        BOTWALL_RETRY_DELAYS_MS: '10,20', // A stale setting must never retry a refusal.
        ACQUISITION_REMOTE_URL: `http://127.0.0.1:${remotePort}`,
        ACQUISITION_REMOTE_TOKEN: 'test-token',
        ACQUISITION_MAX_FILE_BYTES: String(10 * 1024 * 1024),
        ACQUISITION_MAX_DURATION_SEC: '600',
        ACQUISITION_TIMEOUT_MS: '30000',
        // Legacy local-path settings: if remote mode honoured either of these,
        // the job would fail with a proxy/tunnel error instead of acquiring.
        YTDLP_PROXY: 'http://127.0.0.1:9',
        YTDLP_PROXY_URL: 'http://127.0.0.1:9',
        YTDLP_PATH: pythonShim,
        CLIPSTREAM_PYTHON: pythonShim,
        ...shimEnv,
        CLIPSTREAM_ASR_MODEL: 'tiny',
        YOUTUBE_COOKIES: '',
        YOUTUBE_COOKIES_B64: '',
        DATABASE_URL: '',
        LOW_MEMORY: '',
        RENDER: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stderr.on('data', (chunk) => { stderrLog += chunk.toString(); });
    child.stdout.on('data', () => {});

    await waitForHealth();
  });

  after(async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    if (remoteServer) await new Promise((resolve) => remoteServer.close(resolve));
    if (fixtureDir) await fs.rm(fixtureDir, { recursive: true, force: true });
    // Remove the downloaded fixture sources this test caused.
    const downloads = path.join(ROOT_DIR, 'public', 'downloads');
    for (const url of [SOURCE_URL, BOTWALL_URL]) {
      const id = `vid_${createHash('md5').update(url).digest('hex').slice(0, 8)}`;
      await fs.rm(path.join(downloads, `${id}.mp4`), { force: true }).catch(() => {});
      await fs.rm(path.join(downloads, `${id}.mp4.english.asr.json`), { force: true }).catch(() => {});
      for (const suffix of ['.mp4', '.webm', '.mkv']) {
        await fs.rm(path.join(downloads, `${id}${suffix}.part`), { force: true }).catch(() => {});
      }
    }
  });

  it('acquires through the worker only, with no local yt-dlp metadata probe', async () => {
    remoteMode = 'ok';
    requests = [];

    const jobId = await postJob(SOURCE_URL);
    const job = await waitForJob(jobId);

    // Exactly one remote acquisition, authenticated, and carrying no proxy.
    assert.equal(requests.length, 1, `worker received ${requests.length} requests, stderr: ${stderrLog}`);
    assert.equal(requests[0].auth, 'Bearer test-token');
    assert.equal(requests[0].body.url, SOURCE_URL);
    assert.deepEqual(Object.keys(requests[0].body).sort(), ['maxBytes', 'quality', 'timeoutMs', 'url']);
    assert.equal(requests[0].body.quality, 'auto');
    assert.equal(requests[0].headers['x-proxy'], undefined);

    // The delivered MP4 became the source file, so the remote leg really ran.
    const id = `vid_${createHash('md5').update(SOURCE_URL).digest('hex').slice(0, 8)}`;
    const downloaded = path.join(ROOT_DIR, 'public', 'downloads', `${id}.mp4`);
    const stat = await fs.stat(downloaded);
    assert.equal(stat.size, mp4.length);

    // The whole point: not one local yt-dlp invocation, and no local yt-dlp
    // log line either.
    const invocations = await sentinelInvocations();
    assert.doesNotMatch(invocations, /-m yt_dlp/, `local yt-dlp was invoked:\n${invocations}`);
    assert.doesNotMatch(stderrLog, /\[yt-dlp\]/);

    // The job may still fail after acquisition (this host has no Whisper), but
    // it must not fail the way the production defect did.
    if (job.status === 'error') {
      assert.doesNotMatch(String(job.error || ''), /ProxyError|Tunnel connection failed|403 Forbidden/i);
    }
  });

  it('ignores stale Google and advertising flags during the limited release', async () => {
    const get = route => fetch('http://127.0.0.1:'+childPort+route,{redirect:'manual'});
    const cfg = await (await get('/api/billing/config')).json();
    assert.equal(cfg.adultAdsEnabled,false);
    assert.equal(cfg.oauthEnabled,false);
    assert.equal((await (await get('/api/auth/me')).json()).googleEnabled,false);
    assert.deepEqual(await (await get('/api/drive/status')).json(),{enabled:false,connected:false,youtube:false});
    for (const route of ['/api/auth/google','/api/auth/google/callback','/drive/callback']) {
      assert.equal((await get(route)).status,503);
    }
  });

  it('keeps credits untouched after refusal or a broken upload and refuses ad unlocks', async () => {
    const base = 'http://127.0.0.1:' + childPort;
    const post = (route,body,cookie='')=>fetch(base+route,{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify(body)});
    const id = (await import('node:crypto')).randomUUID();
    const registration = await post('/api/auth/register',{email:id+'@example.invalid',password:id,name:'QA'});
    assert.equal(registration.status,200);
    const cookie=registration.headers.get('set-cookie').split(';')[0];
    const balance=async()=>{
      const me=await (await fetch(base+'/api/auth/me',{headers:{cookie}})).json();
      return me.wallet.credits;
    };
    const credits=await balance();
    assert.equal(credits,3);
    const opted=await post('/api/account/adult-ads-attestation',{attested:true},cookie);
    assert.equal(opted.status,200);
    assert.equal((await opted.json()).adEligible,false);
    for(const route of ['/api/ad-start','/api/ad-unlock','/api/ad-reward-credit']){
      assert.equal((await post(route,{},cookie)).status,503);
    }
    remoteMode='botwall';requests=[];
    const refused=await post('/api/process-video',{url:BOTWALL_URL,async:false},cookie);
    assert.equal(refused.ok,false);
    assert.match((await refused.json()).error,/No credits were spent/);
    assert.equal(requests.length,1);
    assert.equal(await balance(),credits);
    assert.equal((await post('/api/process-upload',{},cookie)).status,422);
    assert.equal(await balance(),credits);
  });

  it('stops on an explicit source refusal instead of retrying or falling back', async () => {
    remoteMode = 'botwall';
    requests = [];

    const jobId = await postJob(BOTWALL_URL);
    const job = await waitForJob(jobId);

    // No timed retry even with the old opt-in, and no local fallback.
    assert.equal(requests.length, 1, `worker was called ${requests.length} times for a refusal`);
    assert.equal(job.status, 'error');
    assert.match(String(job.error || ''), /not releasing this video|busy right now/i);

    const invocations = await sentinelInvocations();
    assert.doesNotMatch(invocations, /-m yt_dlp/, `local yt-dlp was invoked:\n${invocations}`);
    assert.doesNotMatch(stderrLog, /\[yt-dlp\]/);
  });
});
