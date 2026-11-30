/**
 * Remote render content cache (infra mission P0c, leak fix 2).
 *
 * Boots the real render worker and drives the real app-side client
 * (server/render-remote.js) in a child process:
 *   - job 1 uploads the source + caption file in full;
 *   - job 2 with the SAME source but a different caption file uploads
 *     only the caption file — the worker materializes the source from
 *     its content cache and the ledger settles bytesIn accordingly;
 *   - the protocol stays backward compatible: a job declared without
 *     hashes still uploads everything, and a wrong hash is rejected.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'cache-test-token-0123456789-abcdef';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

let seq = 19400;
let worker;
let work;
let srcPath;
let srcSize;

async function bootWorker() {
  const port = (seq += 7);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'render-cache-svc-'));
  const child = spawn(process.execPath, [path.join(root, 'scripts', 'render-service.mjs')], {
    env: {
      ...process.env,
      PORT: String(port),
      RENDER_SERVICE_TOKEN: TOKEN,
      RENDER_TMP_DIR: path.join(dir, 'tmp'),
      RENDER_LEDGER_PATH: path.join(dir, 'ledger.json'),
      RENDER_FONTSDIR: path.join(dir, 'fonts'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i += 1) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return { child, dir, base, ledgerPath: path.join(dir, 'ledger.json') };
    } catch { /* not up yet */ }
    await sleep(150);
  }
  child.kill('SIGKILL');
  throw new Error('worker did not become healthy');
}

const auth = { Authorization: `Bearer ${TOKEN}` };

before(async () => {
  worker = await bootWorker();
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'render-cache-job-'));
  srcPath = path.join(work, 'src.mp4');
  await new Promise((resolve, reject) => execFile('ffmpeg', ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=2:r=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', srcPath,
  ], (e) => (e ? reject(e) : resolve())));
  srcSize = fs.statSync(srcPath).size;
  assert.ok(srcSize > 10_000, 'fixture should be a real file');
});

after(() => { worker?.child.kill('SIGKILL'); });

function runClient(assText, outName) {
  const assPath = path.join(work, `subs-${outName}.ass`);
  fs.writeFileSync(assPath, assText);
  const outputPath = path.join(work, `out-${outName}.mp4`);
  const driver = path.join(work, `driver-${outName}.mjs`);
  fs.writeFileSync(driver, `
    process.env.RENDER_PROVIDER = 'remote';
    process.env.RENDER_REMOTE_URL = ${JSON.stringify(worker.base)};
    process.env.RENDER_REMOTE_TOKEN = ${JSON.stringify(TOKEN)};
    const { runRemoteExport } = await import(${JSON.stringify(`file://${path.join(root, 'server', 'render-remote.js')}`)});
    await runRemoteExport({
      ffmpegArgs: ['-y', '-i', ${JSON.stringify(srcPath)}, ${JSON.stringify(outputPath)}],
      assPath: ${JSON.stringify(assPath)},
      fontsDir: ${JSON.stringify(path.join(work, 'fonts'))},
      outputPath: ${JSON.stringify(outputPath)},
    });
    console.log('driver done');
  `);
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [driver], { timeout: 120_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`driver failed: ${stderr || err.message}`));
      else resolve({ stdout, outputPath, assPath });
    });
  });
}

function ledgerEntries() {
  return JSON.parse(fs.readFileSync(worker.ledgerPath, 'utf8')).entries;
}

test('second job with the same source uploads only the changed caption file', async () => {
  const assA = '[Script Info]\nTitle: A\n';
  const assB = '[Script Info]\nTitle: B — different bytes\n';
  const r1 = await runClient(assA, 'one');
  assert.ok(fs.statSync(r1.outputPath).size > 0, 'first render produced output');
  const r2 = await runClient(assB, 'two');
  assert.ok(fs.statSync(r2.outputPath).size > 0, 'second render produced output');

  const entries = ledgerEntries();
  assert.equal(entries.length, 2);
  assert.equal(entries[0].bytesIn, srcSize + Buffer.byteLength(assA), 'job 1 uploads everything');
  assert.equal(entries[0].cachedBytes, 0);
  assert.equal(entries[1].bytesIn, Buffer.byteLength(assB), 'job 2 uploads only the new caption file');
  assert.equal(entries[1].cachedBytes, srcSize, 'the source came from the content cache');

  const health = await (await fetch(`${worker.base}/healthz`)).json();
  assert.ok(health.cache.files >= 2, 'cache holds the source and caption files');
  assert.ok(health.cache.bytes >= srcSize);
});

test('protocol stays backward compatible: no-hash jobs upload everything', async () => {
  const body = Buffer.from('not a real mp4, just bytes for the protocol check');
  const created = await (await fetch(`${worker.base}/jobs`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ name: 'in0.mp4', size: body.length }], args: ['-y', '-i', 'in0.mp4', 'out.mp4'] }),
  })).json();
  assert.ok(created.id);
  assert.deepEqual(created.needUpload, ['in0.mp4'], 'without a hash the worker asks for the upload');
  const put = await fetch(`${worker.base}/jobs/${created.id}/files/in0.mp4`, {
    method: 'PUT', headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body,
  });
  assert.equal(put.status, 200);
  await fetch(`${worker.base}/jobs/${created.id}`, { method: 'DELETE', headers: auth });
});

test('a declared hash that does not match the uploaded bytes is rejected', async () => {
  const body = Buffer.from('some bytes');
  const wrongHash = sha256(Buffer.from('different bytes'));
  const created = await (await fetch(`${worker.base}/jobs`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ name: 'in0.mp4', size: body.length, hash: wrongHash }], args: ['-y', '-i', 'in0.mp4', 'out.mp4'] }),
  })).json();
  assert.ok(created.id);
  assert.deepEqual(created.needUpload, ['in0.mp4'], 'an uncached hash still needs its upload');
  const put = await fetch(`${worker.base}/jobs/${created.id}/files/in0.mp4`, {
    method: 'PUT', headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body,
  });
  assert.equal(put.status, 400);
  assert.match((await put.json()).error, /content hash/);
  await fetch(`${worker.base}/jobs/${created.id}`, { method: 'DELETE', headers: auth });
});
