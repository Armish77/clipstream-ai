/**
 * Remote HD render worker: boots scripts/render-service.mjs on an ephemeral
 * port with a temp quota ledger and drives it over real HTTP — auth, a real
 * ffmpeg render through the job API, ledger settlement, and a quota refusal.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'test-token-0123456789-abcdefghij';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startWorker(extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'render-svc-'));
  const env = {
    ...process.env,
    PORT: '0',
    RENDER_SERVICE_TOKEN: TOKEN,
    RENDER_TMP_DIR: path.join(dir, 'tmp'),
    RENDER_LEDGER_PATH: path.join(dir, 'ledger.json'),
    RENDER_FONTSDIR: path.join(dir, 'fonts'),
    ...extraEnv,
  };
  const child = spawn(process.execPath, [path.join(root, 'scripts', 'render-service.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  return { child, dir };
}

async function waitPort(child) {
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  for (let i = 0; i < 50; i += 1) {
    const match = /listening on :(\d+)/.exec(out);
    if (match) return Number(match[1]);
    await sleep(100);
  }
  throw new Error('worker did not start');
}

// The service binds a fixed PORT env; use distinct high ports per instance.
let seq = 19300;
async function boot(extraEnv = {}) {
  const port = (seq += 7);
  const { child, dir } = startWorker({ ...extraEnv, PORT: String(port) });
  for (let i = 0; i < 50; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return { child, dir, port, base: `http://127.0.0.1:${port}` };
    } catch { /* not up yet */ }
    await sleep(150);
  }
  child.kill('SIGKILL');
  throw new Error('worker did not become healthy');
}

const auth = { Authorization: `Bearer ${TOKEN}` };

let main;
before(async () => { main = await boot(); });
after(() => { main?.child.kill('SIGKILL'); });

test('health is public, jobs need the token, ledger starts empty', async () => {
  const health = await (await fetch(`${main.base}/healthz`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.caps.cpuSeconds, 72000);
  assert.equal(health.caps.memGiBSeconds, 144000);
  assert.equal(health.caps.transferBytes, 3000000000, 'December cap: 3 GB default (owner-approved maximum)');
  assert.match(health.ledger.period, /^\d{4}-\d{2}-\d{2}\+30d#\d+$/, 'ledger period is an anchored window id, not a calendar month');
  assert.equal(health.ledger.totals.jobs, 0);
  const denied = await fetch(`${main.base}/jobs`, { method: 'POST', body: '{}' });
  assert.equal(denied.status, 401);
});

test('a real render settles into the persistent ledger', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'render-job-'));
  const src = path.join(work, 'src.mp4');
  await new Promise((resolve, reject) => execFile('ffmpeg', ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc=duration=4:size=640x360:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-shortest', src],
    (e) => (e ? reject(e) : resolve())));
  const ass = path.join(work, 'subs.ass');
  fs.writeFileSync(ass, '[Script Info]\nScriptType: v4.00+\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,64,&H00FFFFFF,&H0000FFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,3,0,2,20,20,60,1\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:03.00,Default,,0,0,0,,TEST\n');
  const args = ['-progress', 'pipe:1', '-nostats', '-y', '-ss', '0', '-t', '3', '-i', 'in0.mp4',
    '-vf', "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,ass=filename='subs.ass'",
    '-map', '0:v:0', '-map', '0:a?', '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26',
    '-c:a', 'aac', '-movflags', '+faststart', 'out.mp4'];
  const files = [
    { name: 'in0.mp4', size: fs.statSync(src).size, local: src },
    { name: 'subs.ass', size: fs.statSync(ass).size, local: ass },
  ];
  const created = await fetch(`${main.base}/jobs`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: files.map(({ name, size }) => ({ name, size })), args }),
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  for (const file of files) {
    const put = await fetch(`${main.base}/jobs/${id}/files/${file.name}`, {
      method: 'PUT', headers: auth, body: fs.createReadStream(file.local), duplex: 'half',
    });
    assert.equal(put.status, 200);
  }
  const run = await fetch(`${main.base}/jobs/${id}/run`, { method: 'POST', headers: auth });
  assert.equal(run.status, 202);
  let state;
  for (let i = 0; i < 60; i += 1) {
    state = await (await fetch(`${main.base}/jobs/${id}`, { headers: auth })).json();
    if (state.status === 'done' || state.status === 'error' || state.status === 'timeout') break;
    await sleep(500);
  }
  assert.equal(state.status, 'done');
  const fileRes = await fetch(`${main.base}/jobs/${id}/file`, { headers: auth });
  assert.equal(fileRes.status, 200);
  const out = Buffer.from(await fileRes.arrayBuffer());
  assert.ok(out.length > 10000, 'rendered output has real size');
  const ledger = JSON.parse(fs.readFileSync(path.join(main.dir, 'ledger.json'), 'utf8'));
  assert.equal(ledger.totals.jobs, 1);
  assert.equal(ledger.entries[0].status, 'done');
  assert.equal(ledger.entries[0].bytesOut, out.length);
  assert.ok(ledger.totals.cpuSeconds > 0 && ledger.totals.transferBytes > 0);
});

test('undeclared inputs are rejected and the monthly quota refuses work', async () => {
  const bad = await fetch(`${main.base}/jobs`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ name: 'in0.mp4', size: 10 }], args: ['-y', '-i', 'evil.mp4', 'out.mp4'] }),
  });
  assert.equal(bad.status, 400);

  const capped = await boot({ RENDER_CAP_TRANSFER_BYTES: '1000' });
  try {
    const refused = await fetch(`${capped.base}/jobs`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: [{ name: 'in0.mp4', size: 5000 }], args: ['-y', '-i', 'in0.mp4', 'out.mp4'] }),
    });
    assert.equal(refused.status, 429);
  } finally {
    capped.child.kill('SIGKILL');
  }
});
