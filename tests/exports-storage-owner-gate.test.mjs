// Exports/storage owner-gate regression tests (OD-113 standalone
// production patch, 2026-12-01). Ported from the V2 branch P1b route
// audit (tests/p1b-security.test.mjs, "route audit fixes" case): GET
// /api/exports listed every export filename to anonymous callers — and
// filename knowledge was itself an authorization input for guest
// exports — while GET /api/storage exposed storage stats/settings
// anonymously even though both POST siblings were already founder-
// gated. Both routes now take the same requireOwnerAccess gate as
// their siblings. These tests pin the gate against the real server
// with RENDER=true (loopback allowance off) and verify the founder
// behaviour is unchanged: founder reads still return 200 with the
// same payload shapes (exports: { files: [{ name, size, mtime }] };
// storage: { stats, settings }).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

describe('exports/storage routes require owner access (real server, RENDER=true)', () => {
  const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const PASSWORD = 'test-password-123';
  const FOUNDER = 'armishkhochikar@gmail.com';
  const USER = 'regular@studio.dev';
  const idOf = email => createHash('sha256').update(email).digest('hex').slice(0, 16);
  const pwHash = pw => { const s = randomBytes(16).toString('hex'); return `${s}:${scryptSync(pw, s, 64).toString('hex')}`; };
  let child; let port; let stderrLog = '';
  const cookies = {};

  async function freePort() {
    const srv = http.createServer();
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const p = srv.address().port;
    await new Promise(r => srv.close(r));
    return p;
  }
  const req = (method, p, { cookie, body } = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  async function login(email) {
    const res = await req('POST', '/api/auth/login', { body: { email, password: PASSWORD } });
    assert.equal(res.status, 200, `login ${email}: ${res.status}`);
    const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    await res.arrayBuffer();
    return cookie;
  }

  before(async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'exports-storage-gate-'));
    fs.cpSync(path.join(ROOT_DIR, 'server'), path.join(scratch, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'package.json'), path.join(scratch, 'package.json'));
    fs.symlinkSync(path.join(ROOT_DIR, 'node_modules'), path.join(scratch, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(scratch, 'public', 'downloads'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'public', 'exports'), { recursive: true });
    // One known export file so the founder listing has a checkable entry.
    fs.writeFileSync(path.join(scratch, 'public', 'exports', 'founder-probe.mp4'), Buffer.alloc(1234));
    fs.copyFileSync(path.join(ROOT_DIR, 'public', 'index.html'), path.join(scratch, 'public', 'index.html'));
    fs.mkdirSync(path.join(scratch, 'data'), { recursive: true });
    const users = {};
    for (const email of [FOUNDER, USER]) {
      users[email] = { id: idOf(email), email, name: email.split('@')[0], passwordHash: pwHash(PASSWORD), provider: 'email', createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() };
    }
    fs.writeFileSync(path.join(scratch, 'data', 'users.json'), JSON.stringify(users, null, 2));
    port = await freePort();
    const env = { ...process.env, PORT: String(port), ENABLE_SCHEDULER: '0', RENDER: 'true', DATABASE_URL: '', RATE_LIMIT: 'off' };
    delete env.AUTH_SECRET;
    child = spawn(process.execPath, ['server/index.js'], { cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stderr.on('data', c => { stderrLog += c.toString(); });
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited (${child.exitCode}): ${stderrLog}`);
      try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) { await r.arrayBuffer(); break; } } catch {}
      if (Date.now() > deadline) throw new Error(`server did not come up: ${stderrLog}`);
      await new Promise(r => setTimeout(r, 200));
    }
    cookies.founder = await login(FOUNDER);
    cookies.user = await login(USER);
  });

  after(() => { try { child.kill('SIGKILL'); } catch {} });

  test('GET /api/exports: anonymous 403, regular user 403, founder 200 with unchanged payload', async () => {
    assert.equal((await req('GET', '/api/exports')).status, 403);
    assert.equal((await req('GET', '/api/exports', { cookie: cookies.user })).status, 403);
    const ok = await req('GET', '/api/exports', { cookie: cookies.founder });
    assert.equal(ok.status, 200);
    const j = await ok.json();
    assert.ok(Array.isArray(j.files), 'founder payload still carries a files array');
    const probe = j.files.find(f => f.name === 'founder-probe.mp4');
    assert.ok(probe, 'founder listing still includes the seeded export');
    assert.equal(probe.size, 1234);
    assert.equal(typeof probe.mtime, 'number');
  });

  test('GET /api/storage: anonymous 403, regular user 403, founder 200 with unchanged payload', async () => {
    assert.equal((await req('GET', '/api/storage')).status, 403);
    assert.equal((await req('GET', '/api/storage', { cookie: cookies.user })).status, 403);
    const ok = await req('GET', '/api/storage', { cookie: cookies.founder });
    assert.equal(ok.status, 200);
    const j = await ok.json();
    assert.ok(j.stats && typeof j.stats === 'object', 'founder payload still carries stats');
    assert.ok(j.settings && typeof j.settings === 'object', 'founder payload still carries settings');
  });
});
