// P1b RC security: guest export capabilities, recovery-code nonce
// burning, route-audit fixes, adversarial resource accounting.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGuestCapabilityManager } from '../server/guest-capability.js';
import { createBillingManager } from '../server/billing.js';
import { createUsageLedger } from '../server/usage-ledger.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p1b-'));

describe('guest capability (unit)', () => {
  const caps = createGuestCapabilityManager({ secret: 'unit-secret', ttlMs: 60_000 });
  const base = { walletId: 'vc_guestA', source: '/downloads/seed.mp4', jobId: 'job_abc', start: 10, duration: 15 };
  test('valid token verifies only for its exact binding', () => {
    const t = caps.issue(base);
    assert.ok(caps.verify(t, base));
    assert.equal(caps.verify(t, { ...base, walletId: 'vc_guestB' }), null, 'other wallet');
    assert.equal(caps.verify(t, { ...base, source: '/downloads/other.mp4' }), null, 'other source');
    assert.equal(caps.verify(t, { ...base, start: 11 }), null, 'other window start');
    assert.equal(caps.verify(t, { ...base, duration: 30 }), null, 'other window duration');
    assert.equal(caps.verify(null, base), null, 'missing token');
    assert.equal(caps.verify('GC1.forged.token', base), null, 'forged token');
    const tampered = t.slice(0, -2) + (t.endsWith('aa') ? 'bb' : 'aa');
    assert.equal(caps.verify(tampered, base), null, 'tampered token');
  });
  test('expired token is refused', () => {
    let clock = 1_000_000;
    const exp = createGuestCapabilityManager({ secret: 'unit-secret', ttlMs: 1000, now: () => clock });
    const t = exp.issue(base);
    assert.ok(exp.verify(t, base));
    clock += 2000;
    assert.equal(exp.verify(t, base), null);
  });
});

describe('recovery-code nonce burning (unit)', () => {
  test('recreate-once, replay refused, unused + live codes still work', () => {
    const dir = tmp();
    const billing = createBillingManager(dir);
    const w = billing.getOrCreateWallet('vc_nonceguest');
    const liveCode = w.recoveryCode;
    // Live code against the existing wallet: works, and is NOT burned
    // (it remains the holder's recovery path).
    assert.equal(billing.restoreWallet(liveCode).credits, w.credits);
    assert.equal(billing.restoreWallet(liveCode).credits, w.credits);
    // Spend rotates the nonce: liveCode is now stale.
    process.env.CREDIT_ENFORCEMENT = '1';
    // Simulate wallet loss: remove ONLY the wallet record, keeping the
    // store (and its burned-nonce record) intact.
    const file = path.join(dir, 'wallets.json');
    const store1 = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete store1.wallets.vc_nonceguest;
    fs.writeFileSync(file, JSON.stringify(store1));
    // The stale code recreates the wallet exactly once at its snapshot.
    const restored = billing.restoreWallet(liveCode);
    assert.equal(restored.credits, w.credits);
    const freshCode = restored.recoveryCode;
    assert.notEqual(freshCode, liveCode);
    // Lose the wallet again and replay the SAME code: refused.
    const store2 = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete store2.wallets.vc_nonceguest;
    fs.writeFileSync(file, JSON.stringify(store2));
    assert.throws(() => billing.restoreWallet(liveCode), /already been used/);
    // The fresh code issued by the restore is unused and still works.
    assert.equal(billing.restoreWallet(freshCode).walletId, 'vc_nonceguest');
  });
});

describe('adversarial resource accounting (usage ledger)', () => {
  test('concurrent reservations cannot oversubscribe the cap', () => {
    const file = path.join(tmp(), 'ledger.json');
    const ledger = createUsageLedger({ file, capBytes: 1000, periodStart: '2026-12-01', periodDays: 30 });
    let ok = 0; let refused = 0;
    // 20 competing reservations of 100 against a 1000 cap, issued in one
    // synchronous burst (the ledger is the single writer in-process).
    for (let i = 0; i < 20; i++) {
      try { ledger.reserve(`job-${i}`, 100); ok++; } catch (e) { assert.equal(e.code, 'BUDGET_EXHAUSTED'); refused++; }
    }
    assert.equal(ok, 10); assert.equal(refused, 10);
    const s = ledger.status();
    assert.ok(s.usedBytes <= 1000, `used ${s.usedBytes} must not exceed cap`);
    // Settling some frees exactly the difference between reserved and actual.
    ledger.settle('job-0', 40);
    assert.equal(ledger.status().usedBytes, 940);
    assert.throws(() => ledger.reserve('job-x', 61), /BUDGET_EXHAUSTED|Usage budget/);
    ledger.reserve('job-x', 60);
    assert.equal(ledger.status().usedBytes, 1000);
  });
  test('crash mid-job settles conservatively at the full reservation', () => {
    const file = path.join(tmp(), 'ledger.json');
    let clock = new Date('2026-12-01T00:00:00Z');
    const now = () => clock;
    const first = createUsageLedger({ file, capBytes: 1000, periodStart: '2026-12-01', periodDays: 30, now, reservationTtlMs: 60_000 });
    first.reserve('crash-job', 700);
    clock = new Date('2026-12-01T00:05:00Z'); // process died; reservation stale
    const second = createUsageLedger({ file, capBytes: 1000, periodStart: '2026-12-01', periodDays: 30, now, reservationTtlMs: 60_000 });
    assert.equal(second.status().settledBytes, 700, 'reserved bytes are counted in full, never dropped');
    assert.equal(second.status().reservedBytes, 0);
    assert.throws(() => second.reserve('next', 301), /Usage budget/);
    second.reserve('next', 300);
  });
});

describe('guest capability + route audit over HTTP (real server, two guests)', () => {
  let scratch; let child; let port; let stderrLog = '';
  const req = (method, p, { body } = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
    method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const exportBody = (walletId, extra = {}) => ({
    videoUrl: 'downloads/seed.mp4', startTime: 0, duration: 15,
    timedCaptions: [{ start: 0, end: 2, text: 'hello' }],
    captionStyle: 'hormozi', framingStyle: 'face', walletId, ...extra,
  });
  before(async () => {
    scratch = tmp();
    fs.cpSync(path.join(ROOT, 'server'), path.join(scratch, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(scratch, 'package.json'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(scratch, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(scratch, 'public', 'downloads'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'public', 'exports'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'public', 'index.html'), path.join(scratch, 'public', 'index.html'));
    fs.writeFileSync(path.join(scratch, 'public', 'downloads', 'seed.mp4'), Buffer.alloc(2048, 0x43));
    fs.mkdirSync(path.join(scratch, 'data'), { recursive: true });
    const srv = http.createServer();
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    port = srv.address().port;
    await new Promise(r => srv.close(r));
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: scratch,
      env: { ...process.env, PORT: String(port), ENABLE_SCHEDULER: '0', RENDER: 'true', DATABASE_URL: '', RATE_LIMIT: 'off', CREDIT_ENFORCEMENT: '1' },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    child.stderr.on('data', c => { stderrLog += c.toString(); });
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited: ${stderrLog}`);
      try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) { await r.arrayBuffer(); break; } } catch {}
      if (Date.now() > deadline) throw new Error(`server did not start: ${stderrLog}`);
      await new Promise(r => setTimeout(r, 200));
    }
  });
  after(() => { try { child.kill('SIGKILL'); } catch {} });

  const mintFor = (walletId, extra = {}) => createGuestCapabilityManager({ dataDir: path.join(scratch, 'data') })
    .issue({ walletId, source: '/downloads/seed.mp4', jobId: 'job_guestA', start: 0, duration: 15, ...extra });

  test('guest A with its own job capability exports (202)', async () => {
    const res = await req('POST', '/api/export-high-res', { body: exportBody('vc_guestA', { guestCapability: mintFor('vc_guestA') }) });
    const j = await res.json().catch(() => ({}));
    assert.equal(res.status, 202, `got ${res.status}: ${JSON.stringify(j).slice(0, 200)}`);
    assert.ok(j.jobId);
  });
  test('filename knowledge alone authorizes nothing (403)', async () => {
    const res = await req('POST', '/api/export-high-res', { body: exportBody('vc_guestB') });
    const j = await res.json().catch(() => ({}));
    assert.equal(res.status, 403);
    assert.equal(j.code, 'GUEST_CAPABILITY_REQUIRED');
  });
  test("guest B cannot spend guest A's capability (403)", async () => {
    const res = await req('POST', '/api/export-high-res', { body: exportBody('vc_guestB', { guestCapability: mintFor('vc_guestA') }) });
    assert.equal(res.status, 403);
    await res.arrayBuffer();
  });
  test('capability for a different window is refused (403)', async () => {
    const res = await req('POST', '/api/export-high-res', { body: exportBody('vc_guestA', { guestCapability: mintFor('vc_guestA'), startTime: 30 }) });
    assert.equal(res.status, 403);
    await res.arrayBuffer();
  });
  test('expired and tampered capabilities are refused (403)', async () => {
    let clock = Date.now() - 3 * 60 * 60 * 1000;
    const expired = createGuestCapabilityManager({ dataDir: path.join(scratch, 'data'), now: () => clock })
      .issue({ walletId: 'vc_guestA', source: '/downloads/seed.mp4', jobId: 'job_guestA', start: 0, duration: 15 });
    const r1 = await req('POST', '/api/export-high-res', { body: exportBody('vc_guestA', { guestCapability: expired }) });
    assert.equal(r1.status, 403); await r1.arrayBuffer();
    const good = mintFor('vc_guestA');
    const tampered = good.slice(0, -2) + (good.endsWith('aa') ? 'bb' : 'aa');
    const r2 = await req('POST', '/api/export-high-res', { body: exportBody('vc_guestA', { guestCapability: tampered }) });
    assert.equal(r2.status, 403); await r2.arrayBuffer();
  });
  test('route audit fixes: /api/exports and /api/storage refuse anonymous callers', async () => {
    const e = await req('GET', '/api/exports'); assert.equal(e.status, 403); await e.arrayBuffer();
    const s = await req('GET', '/api/storage'); assert.equal(s.status, 403); await s.arrayBuffer();
  });
});
