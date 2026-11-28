#!/usr/bin/env node
/**
 * Acceptance test for a deployed acquisition worker.
 *
 * Run it from anywhere EXCEPT the worker VM — from your PC, or from the Render
 * service — so the bytes genuinely cross the public edge:
 *
 *   ACQUISITION_REMOTE_URL=https://viracut-acq.style.dev \
 *   ACQUISITION_REMOTE_TOKEN=... \
 *   node deploy/freestyle/verify.mjs
 *
 *   # include a YouTube source as well (only for content you are authorised to use)
 *   ACQ_TEST_YOUTUBE=https://www.youtube.com/watch?v=... node deploy/freestyle/verify.mjs
 *
 * Checks, in order:
 *   1. /healthz   — the worker is up and which toolchain it has
 *   2. /identity  — the egress ASN the worker actually downloads from
 *   3. POST /acquire without a token -> 401
 *   4. POST /acquire with a loopback URL -> 400 (SSRF gate still armed)
 *   5. POST /acquire with an authorised source -> 200, complete body, ffprobe-able
 *
 * Exit code 0 only if every check passes.
 */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const BASE = String(process.env.ACQUISITION_REMOTE_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.ACQUISITION_REMOTE_TOKEN || '';
const AUTHORISED = process.env.ACQ_TEST_URL
  || 'https://archive.org/download/jsc2019m000512_T_60_Seconds_with_Jessica_Meir/jsc2019m000512_T-60_Seconds_with_Jessica_Meir_MP4.mp4';
const YOUTUBE = process.env.ACQ_TEST_YOUTUBE || '';

if (!BASE) {
  console.error('ACQUISITION_REMOTE_URL is required, e.g. https://viracut-acq.style.dev');
  process.exit(2);
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function acquire(url, { token = TOKEN, maxBytes } = {}) {
  const startedAt = Date.now();
  const res = await fetch(`${BASE}/acquire`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ url, ...(maxBytes ? { maxBytes } : {}) }),
    signal: AbortSignal.timeout(300_000),
  });
  const type = res.headers.get('content-type') || '';
  if (!res.ok || !type.startsWith('video/')) {
    const text = await res.text().catch(() => '');
    return { res, ok: false, status: res.status, body: text.slice(0, 300), elapsedMs: Date.now() - startedAt };
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const declared = Number(res.headers.get('content-length') || 0);
  return {
    res, ok: true, status: res.status, bytes, declared,
    elapsedMs: Date.now() - startedAt,
    title: decodeURIComponent(res.headers.get('x-source-title') || ''),
    format: res.headers.get('x-source-format') || '',
    duration: res.headers.get('x-source-duration') || '',
  };
}

async function ffprobe(file) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,codec_name,duration',
      '-of', 'json', file,
    ], { timeout: 60_000 });
    return JSON.parse(stdout).streams?.[0] || null;
  } catch (err) {
    return { error: String(err.message).split('\n')[0] };
  }
}

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'viracut-verify-'));

// 1. health
try {
  const res = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(60_000) });
  const body = await res.json();
  record('/healthz', res.ok && body.ok === true, `provider=${body.provider} maxBytes=${body.maxBytes}`);
} catch (err) {
  record('/healthz', false, String(err.message));
}

// 2. egress identity — this is the whole point of the split
try {
  const res = await fetch(`${BASE}/identity`, { signal: AbortSignal.timeout(60_000) });
  const body = await res.json();
  record('/identity', Boolean(body?.egress?.ip), `${body?.egress?.ip || '?'} ${body?.egress?.org || '?'}`);
} catch (err) {
  record('/identity', false, String(err.message));
}

// 3. auth
try {
  const r = await acquire(AUTHORISED, { token: '' });
  record('unauthenticated /acquire is rejected', r.status === 401, `status ${r.status}`);
} catch (err) {
  record('unauthenticated /acquire is rejected', false, String(err.message));
}

// 4. SSRF gate
try {
  const r = await acquire('http://127.0.0.1:8080/healthz');
  record('loopback URL is blocked', r.status === 400, `status ${r.status} ${JSON.stringify(r.body || {}).slice(0, 120)}`);
} catch (err) {
  record('loopback URL is blocked', false, String(err.message));
}

// 5. authorised source, complete delivery
async function fullDelivery(label, url) {
  const r = await acquire(url);
  if (!r.ok) {
    record(label, false, `status ${r.status} ${r.body}`);
    return;
  }
  const file = path.join(tmpDir, `${label.replace(/\W+/g, '_')}.mp4`);
  await fs.writeFile(file, r.bytes);
  const sha = createHash('sha256').update(r.bytes).digest('hex').slice(0, 16);
  const probe = await ffprobe(file);
  const complete = r.bytes.length > 0 && (r.declared === 0 || r.declared === r.bytes.length);
  const playable = Boolean(probe?.width && probe?.height);
  const mb = r.bytes.length / 1048576;
  record(
    label,
    complete && playable,
    `${mb.toFixed(1)} MB, ${r.elapsedMs} ms, ${(mb / (r.elapsedMs / 1000)).toFixed(1)} MB/s, `
    + `${probe?.width}x${probe?.height} ${probe?.codec_name} ${Number(r.duration || probe?.duration || 0).toFixed(1)}s `
    + `fmt=${r.format} sha256:${sha} title="${r.title.slice(0, 40)}"`,
  );
}

await fullDelivery('authorised source (archive.org)', AUTHORISED);
if (YOUTUBE) await fullDelivery('youtube source', YOUTUBE);

await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
