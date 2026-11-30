/**
 * App-side client for the remote HD render worker (scripts/render-service.mjs).
 *
 * Mirrors the acquisition split: the app stays the brain and the worker is
 * pure muscle. The export handler assembles the exact ffmpeg argument array
 * it would have run locally; this module rewrites the local paths in that
 * array to job-local file names, uploads the inputs (source, filler, logo,
 * sticker, caption .ass), lets the worker run the array under its quota
 * ledger, and downloads the finished MP4 back to the local output path so
 * every post-step (reaction, music, Drive, credit commit) is unchanged.
 *
 * Inputs are content-hashed (sha256) and declared at job creation; the
 * worker's content cache materializes repeats in place, so a source file
 * is uploaded once, not once per job (see scripts/render-service.mjs).
 *
 * Enabled only when all three are set (same pattern as ACQUISITION_*):
 *   RENDER_REMOTE_URL    e.g. https://viracut-render.style.dev
 *   RENDER_REMOTE_TOKEN  shared bearer token with the worker
 *   RENDER_PROVIDER=remote
 * Unset means today's local rendering, byte for byte.
 */
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { createHash } from 'crypto';
import { recordEgress } from './bandwidth.js';

const baseUrl = String(process.env.RENDER_REMOTE_URL || '').replace(/\/+$/, '');
const token = String(process.env.RENDER_REMOTE_TOKEN || '');
const remoteFontsDir = String(process.env.RENDER_REMOTE_FONTSDIR || '/opt/viracut-render/fonts');
const CLIENT_TIMEOUT_MS = Number(process.env.RENDER_REMOTE_TIMEOUT_MS || 12 * 60 * 1000);

export function remoteRenderEnabled() {
  return process.env.RENDER_PROVIDER === 'remote' && Boolean(baseUrl) && Boolean(token);
}

function escapeFilterPath(p) {
  return String(p).replace(/\\/g, '/').replace(/:/g, '\\:');
}

async function api(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
  });
  if (!response.ok) {
    let message = `Remote render worker returned ${response.status}.`;
    try { message = (await response.json())?.error || message; } catch { /* keep default */ }
    throw new Error(message);
  }
  return response;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// Owner-facing worker status for the admin overview: last known ledger
// snapshot, refreshed in the background at most every 30s so the overview
// never blocks on the worker.
let statusCache = { at: 0, value: null, pending: null };
export function getRenderWorkerStatus() {
  if (!remoteRenderEnabled()) return { configured: false };
  const now = Date.now();
  if (now - statusCache.at > 30000 && !statusCache.pending) {
    statusCache.pending = (async () => {
      try {
        const res = await fetch(`${baseUrl}/healthz`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(8000),
        });
        const data = await res.json();
        statusCache = { at: Date.now(), value: { configured: true, ok: Boolean(data.ok), running: Boolean(data.running), ledger: data.ledger || null }, pending: null };
      } catch {
        statusCache = { at: Date.now(), value: { configured: true, ok: false }, pending: null };
      }
    })();
  }
  return statusCache.value || { configured: true, ok: null, note: 'status check in flight' };
}

/**
 * Run one export on the worker.
 * @param {object} job
 * @param {string[]} job.ffmpegArgs  the locally assembled argument array
 * @param {string} job.assPath       local caption file referenced by the graph
 * @param {string} job.fontsDir      local fonts dir referenced by the graph
 * @param {string} job.outputPath    local destination for the finished MP4
 * @param {(outTimeUs:number)=>void} job.onProgress
 */
export async function runRemoteExport({ ffmpegArgs, assPath, fontsDir, outputPath, onProgress, onPhase }) {
  // Map every -i input to a job-local name, in order.
  const uploads = [];
  const nameByLocalPath = new Map();
  const extOf = (p) => {
    const ext = path.extname(String(p)).toLowerCase();
    return /^[.][a-z0-9]{1,5}$/.test(ext) ? ext : '.mp4';
  };
  for (let i = 0; i < ffmpegArgs.length; i += 1) {
    if (ffmpegArgs[i] === '-i') {
      const local = ffmpegArgs[i + 1];
      if (!nameByLocalPath.has(local)) {
        const name = `in${uploads.length}${extOf(local)}`;
        nameByLocalPath.set(local, name);
        uploads.push({ local, name });
      }
    }
  }
  uploads.push({ local: assPath, name: 'subs.ass' });

  const escapedAss = escapeFilterPath(assPath);
  const escapedFonts = escapeFilterPath(fontsDir);
  const escapedRemoteFonts = escapeFilterPath(remoteFontsDir);
  const args = ffmpegArgs.map((arg) => {
    if (nameByLocalPath.has(arg)) return nameByLocalPath.get(arg);
    if (arg === outputPath) return 'out.mp4';
    let out = arg;
    if (out.includes(escapedAss)) out = out.split(escapedAss).join('subs.ass');
    if (out.includes(escapedFonts)) out = out.split(escapedFonts).join(escapedRemoteFonts);
    return out;
  });
  if (args[args.length - 1] !== 'out.mp4') throw new Error('Remote render: output path was not rewritten.');

  // Content-hash every input and declare the hashes at job creation.
  // The worker materializes any input its content cache already holds
  // and answers with `needUpload`; only those files cross the network.
  // (November's measured leak: the same ~51 MB source re-uploaded in
  // full for every job — 316.6 MB in two days.) Workers that predate
  // the cache ignore the hashes and omit `needUpload`, in which case
  // every file is uploaded exactly as before.
  const files = [];
  for (const { local, name } of uploads) {
    files.push({ name, size: fs.statSync(local).size, hash: await sha256File(local) });
  }
  const created = await (await api('/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files, args }),
  })).json();
  const jobId = created.id;
  const needUpload = new Set(
    Array.isArray(created.needUpload) ? created.needUpload : uploads.map((u) => u.name),
  );

  try {
    onPhase?.('upload');
    for (const { local, name } of uploads) {
      const stat = fs.statSync(local);
      if (!needUpload.has(name)) {
        recordEgress({ cls: 'worker-upload', bytes: 0, savedBytes: stat.size });
        continue;
      }
      await api(`/jobs/${jobId}/files/${name}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(stat.size) },
        body: fs.createReadStream(local),
        duplex: 'half',
      });
      recordEgress({ cls: 'worker-upload', bytes: stat.size });
    }
    onPhase?.('render');
    await api(`/jobs/${jobId}/run`, { method: 'POST' });

    const deadline = Date.now() + CLIENT_TIMEOUT_MS;
    for (;;) {
      await sleep(2000);
      const state = await (await api(`/jobs/${jobId}`)).json();
      if (state.status === 'running') {
        if (state.outTimeUs) onProgress?.(state.outTimeUs);
        if (Date.now() > deadline) throw new Error('Remote render timed out.');
        continue;
      }
      if (state.status === 'done') break;
      throw new Error(state.error || `Remote render ended with status ${state.status}.`);
    }

    onPhase?.('download');
    const fileResponse = await api(`/jobs/${jobId}/file`);
    const tempOut = `${outputPath}.remote-tmp`;
    await pipeline(Readable.fromWeb(fileResponse.body), fs.createWriteStream(tempOut));
    fs.renameSync(tempOut, outputPath);
  } finally {
    api(`/jobs/${jobId}`, { method: 'DELETE' }).catch(() => {});
  }
}
