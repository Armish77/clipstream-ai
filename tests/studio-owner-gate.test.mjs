// Studio owner-gate regression tests (security workstream, 2026-12-01).
// GET /api/schedule, GET /api/workspaces and POST /api/workspaces were
// completely unauthenticated: anonymous callers could read the owner's
// posting schedule (export filenames + planned posts) and rewrite the
// workspace list/tags. Their sibling routes (schedule POST/remove/
// post-now, brand, campaigns) already require founder-or-loopback via
// requireOwnerAccess. These tests pin the same gate on the three routes
// against the real server with RENDER=true (loopback allowance off).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

describe('studio routes require owner access (real server, RENDER=true)', () => {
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
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-gate-'));
    fs.cpSync(path.join(ROOT_DIR, 'server'), path.join(scratch, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'package.json'), path.join(scratch, 'package.json'));
    fs.symlinkSync(path.join(ROOT_DIR, 'node_modules'), path.join(scratch, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(scratch, 'public', 'downloads'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'public', 'exports'), { recursive: true });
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

  test('GET /api/schedule: anonymous 403, regular user 403, founder 200', async () => {
    assert.equal((await req('GET', '/api/schedule')).status, 403);
    assert.equal((await req('GET', '/api/schedule', { cookie: cookies.user })).status, 403);
    const ok = await req('GET', '/api/schedule', { cookie: cookies.founder });
    assert.equal(ok.status, 200);
    await ok.arrayBuffer();
  });

  test('GET /api/workspaces: anonymous 403, regular user 403, founder 200', async () => {
    assert.equal((await req('GET', '/api/workspaces')).status, 403);
    assert.equal((await req('GET', '/api/workspaces', { cookie: cookies.user })).status, 403);
    const ok = await req('GET', '/api/workspaces', { cookie: cookies.founder });
    assert.equal(ok.status, 200);
    await ok.arrayBuffer();
  });

  test('POST /api/workspaces: anonymous and regular user cannot write; founder can', async () => {
    const body = { action: 'add', name: 'Attacker WS' };
    assert.equal((await req('POST', '/api/workspaces', { body })).status, 403);
    assert.equal((await req('POST', '/api/workspaces', { cookie: cookies.user, body })).status, 403);
    const ok = await req('POST', '/api/workspaces', { cookie: cookies.founder, body: { action: 'add', name: 'Founder WS' } });
    assert.equal(ok.status, 200);
    const j = await ok.json();
    assert.ok(j.workspaces.list.some(w => w.name === 'Founder WS'));
    assert.ok(!j.workspaces.list.some(w => w.name === 'Attacker WS'));
  });
});
