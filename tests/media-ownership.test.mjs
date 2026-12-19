/**
 * Per-owner media isolation (audit S-7).
 *
 * The media gate used to accept ANY signed-in session for every file
 * under /downloads and /exports, so user B could download user A's
 * exports by filename and mint signed sharing links for them. These
 * tests cover the fix at three levels:
 *   1. the media-ownership registry's authorization matrix (unit),
 *   2. owner-bound signed URLs (unit, via the auth manager),
 *   3. the real server over HTTP: two seeded users + the founder
 *      exercising the cross-account cases against the static gate, the
 *      signed-URL minter and the Drive share route. The server is
 *      spawned from a scratch copy with RENDER=true so the loopback
 *      allowance is disabled and the registry is the only way in.
 *
 * Sources (public-URL acquisitions) were originally readable by ANY
 * signed-in user as a shared cache. The owner rejected that exception
 * on 2026-12-01: delivery is now per-owner, with an access grant
 * recorded when a user's own processing job resolves the source. The
 * source cases below pin the tightened rules.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, scryptSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAuthManager } from '../server/auth.js';
import { createMediaOwnership } from '../server/media-ownership.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const userA = { id: 'user-a-id', email: 'a@test.dev', isAdmin: false };
const userB = { id: 'user-b-id', email: 'b@test.dev', isAdmin: false };
const founder = { id: 'founder-id', email: 'armishkhochikar@gmail.com', isAdmin: true };

function makeRegistry() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-owners-'));
  const downloadsDir = path.join(dir, 'downloads');
  const exportsDir = path.join(dir, 'exports');
  fs.mkdirSync(downloadsDir, { recursive: true });
  fs.mkdirSync(exportsDir, { recursive: true });
  const reg = createMediaOwnership({ dataDir: dir, downloadsDir, exportsDir });
  return { dir, downloadsDir, exportsDir, reg };
}

describe('media ownership registry', () => {
  it('owner-only kinds: owner and founder pass, other user and anonymous fail', () => {
    const { reg } = makeRegistry();
    for (const kind of ['export', 'podcast-preview', 'live-clip', 'recap', 'upload']) {
      const p = kind === 'upload' ? '/downloads/up.mp4' : `/exports/${kind}.mp4`;
      reg.register(p, { ownerId: userA.id, ownerEmail: userA.email, kind });
      assert.equal(reg.canAccess(p, userA), true, `${kind}: owner`);
      assert.equal(reg.canAccess(p, founder), true, `${kind}: founder`);
      assert.equal(reg.canAccess(p, userB), false, `${kind}: other user`);
      assert.equal(reg.canAccess(p, null), false, `${kind}: anonymous`);
    }
  });

  it("kind 'source': delivery is per-owner — signed-in alone is NOT enough (owner ruling 2026-12-01)", () => {
    const { reg } = makeRegistry();
    reg.register('/downloads/abc123.mp4', { ownerId: userA.id, kind: 'source' });
    assert.equal(reg.canAccess('/downloads/abc123.mp4', userA), true, 'owner');
    assert.equal(reg.canAccess('/downloads/abc123.mp4', founder), true, 'founder');
    assert.equal(reg.canAccess('/downloads/abc123.mp4', userB), false, 'other signed-in user, no grant');
    assert.equal(reg.canAccess('/downloads/abc123.mp4', null), false, 'anonymous');
    assert.equal(reg.hasGrant('/downloads/abc123.mp4', userB), false);
  });

  it('source grants: a grant from the user\'s own job opens delivery for that source only', () => {
    const { reg } = makeRegistry();
    reg.register('/downloads/abc123.mp4', { ownerId: userA.id, kind: 'source' });
    reg.register('/downloads/other.mp4', { ownerId: userA.id, kind: 'source' });
    assert.equal(reg.grantAccess('/downloads/abc123.mp4', userB.id), true, 'first grant recorded');
    assert.equal(reg.canAccess('/downloads/abc123.mp4', userB), true, 'grantee may receive the source');
    assert.equal(reg.hasGrant('/downloads/abc123.mp4', userB), true);
    assert.equal(reg.canAccess('/downloads/other.mp4', userB), false, 'grant does not leak to other sources');
    assert.equal(reg.canAccess('/downloads/abc123.mp4', null), false, 'anonymous still denied');
    // A grant never confers minting: signed links stay owner-minted.
    assert.equal(reg.canMint('/downloads/abc123.mp4', userB), false, 'grantee cannot mint');
    // Idempotent, and no-ops that must not create rights out of thin air:
    assert.equal(reg.grantAccess('/downloads/abc123.mp4', userB.id), false, 'duplicate grant');
    assert.equal(reg.grantAccess('/downloads/abc123.mp4', userA.id), false, 'owner needs no grant');
    assert.equal(reg.grantAccess('/downloads/never-registered.mp4', userB.id), false, 'unknown file');
    assert.equal(reg.grantAccess('/downloads/abc123.mp4', ''), false, 'no user id');
    assert.deepEqual(reg.record('/downloads/abc123.mp4').grants, [userB.id]);
  });

  it('grants survive re-registration attempts and restarts; grants never apply to owner-only kinds', () => {
    const { dir, downloadsDir, exportsDir, reg } = makeRegistry();
    reg.register('/downloads/abc123.mp4', { ownerId: userA.id, kind: 'source' });
    reg.grantAccess('/downloads/abc123.mp4', userB.id);
    // User B's job re-registering the cached source must not steal
    // ownership or drop the grant (first owner wins).
    reg.register('/downloads/abc123.mp4', { ownerId: userB.id, kind: 'source' });
    assert.equal(reg.record('/downloads/abc123.mp4').ownerId, userA.id);
    assert.equal(reg.canAccess('/downloads/abc123.mp4', userB), true);
    // Grants are a source-only concept: they cannot be recorded on, or
    // honoured for, owner-only kinds.
    reg.register('/exports/exp.mp4', { ownerId: userA.id, kind: 'export' });
    assert.equal(reg.grantAccess('/exports/exp.mp4', userB.id), false, 'no grants on owner-only kinds');
    assert.equal(reg.canAccess('/exports/exp.mp4', userB), false);
    // Restart: a fresh instance over the same data dir sees the grant.
    const reg2 = createMediaOwnership({ dataDir: dir, downloadsDir, exportsDir });
    assert.equal(reg2.canAccess('/downloads/abc123.mp4', userB), true, 'grant persisted');
    assert.equal(reg2.canAccess('/downloads/abc123.mp4', userA), true);
  });

  it('grantAccess refuses legacy records (ownership unknown — fail closed)', () => {
    const { reg, downloadsDir } = makeRegistry();
    fs.writeFileSync(path.join(downloadsDir, 'old-src.mp4'), 'x');
    reg.backfill();
    assert.equal(reg.record('/downloads/old-src.mp4').legacy, true);
    assert.equal(reg.grantAccess('/downloads/old-src.mp4', userB.id), false);
    assert.equal(reg.canAccess('/downloads/old-src.mp4', userB), false);
    assert.equal(reg.canAccess('/downloads/old-src.mp4', founder), true);
  });

  it('unknown and legacy files are founder-only', () => {
    const { reg, exportsDir } = makeRegistry();
    assert.equal(reg.canAccess('/exports/never-registered.mp4', userA), false);
    assert.equal(reg.canAccess('/exports/never-registered.mp4', founder), true);
    fs.writeFileSync(path.join(exportsDir, 'old-clip.mp4'), 'x');
    const { added } = reg.backfill();
    assert.equal(added, 1);
    assert.equal(reg.record('/exports/old-clip.mp4').legacy, true);
    assert.equal(reg.canAccess('/exports/old-clip.mp4', userA), false);
    assert.equal(reg.canAccess('/exports/old-clip.mp4', userB), false);
    assert.equal(reg.canAccess('/exports/old-clip.mp4', founder), true);
  });

  it('backfill prunes records whose file is gone and never overwrites real owners', () => {
    const { reg, exportsDir } = makeRegistry();
    reg.register('/exports/kept.mp4', { ownerId: userA.id, kind: 'export' });
    reg.register('/exports/gone.mp4', { ownerId: userA.id, kind: 'export' });
    fs.writeFileSync(path.join(exportsDir, 'kept.mp4'), 'x');
    const { pruned } = reg.backfill();
    assert.equal(pruned, 1);
    assert.equal(reg.record('/exports/gone.mp4'), null);
    assert.equal(reg.record('/exports/kept.mp4').ownerId, userA.id);
    assert.equal(reg.record('/exports/kept.mp4').legacy, false);
  });

  it('first real owner wins; a legacy record is replaced by real registration', () => {
    const { reg, exportsDir } = makeRegistry();
    fs.writeFileSync(path.join(exportsDir, 'shared.mp4'), 'x');
    reg.backfill();
    reg.register('/exports/shared.mp4', { ownerId: userA.id, kind: 'source' });
    assert.equal(reg.record('/exports/shared.mp4').ownerId, userA.id);
    reg.register('/exports/shared.mp4', { ownerId: userB.id, kind: 'source' });
    assert.equal(reg.record('/exports/shared.mp4').ownerId, userA.id);
  });

  it('records persist across instances (restart) via the data dir', () => {
    const { dir, downloadsDir, exportsDir, reg } = makeRegistry();
    reg.register('/exports/persisted.mp4', { ownerId: userA.id, kind: 'export' });
    const reg2 = createMediaOwnership({ dataDir: dir, downloadsDir, exportsDir });
    assert.equal(reg2.canAccess('/exports/persisted.mp4', userA), true);
    assert.equal(reg2.canAccess('/exports/persisted.mp4', userB), false);
  });

  it('minting: owner and founder only for every kind — sources included; legacy is founder-only', () => {
    const { reg, downloadsDir, exportsDir } = makeRegistry();
    reg.register('/exports/mine.mp4', { ownerId: userA.id, kind: 'export' });
    reg.register('/downloads/src.mp4', { ownerId: userA.id, kind: 'source' });
    fs.writeFileSync(path.join(exportsDir, 'mine.mp4'), 'x');
    fs.writeFileSync(path.join(downloadsDir, 'src.mp4'), 'x');
    fs.writeFileSync(path.join(exportsDir, 'legacy.mp4'), 'x');
    reg.backfill();
    assert.equal(reg.canMint('/exports/mine.mp4', userA), true);
    assert.equal(reg.canMint('/exports/mine.mp4', userB), false);
    assert.equal(reg.canMint('/exports/mine.mp4', null), false);
    assert.equal(reg.canMint('/exports/mine.mp4', founder), true);
    assert.equal(reg.canMint('/exports/legacy.mp4', userA), false);
    assert.equal(reg.canMint('/exports/legacy.mp4', founder), true);
    // Sources are owner-minted too (changed 2026-12-01): another signed-in
    // user — even one holding a delivery grant — cannot mint.
    assert.equal(reg.canMint('/downloads/src.mp4', userA), true);
    assert.equal(reg.canMint('/downloads/src.mp4', userB), false);
    reg.grantAccess('/downloads/src.mp4', userB.id);
    assert.equal(reg.canMint('/downloads/src.mp4', userB), false, 'grant does not confer minting');
    assert.equal(reg.canMint('/downloads/src.mp4', founder), true);
  });

  it('linkBind changes on revocation and on ownership registration, invalidating old links', () => {
    const { reg, exportsDir } = makeRegistry();
    fs.writeFileSync(path.join(exportsDir, 'rev.mp4'), 'x');
    reg.backfill();
    const legacyBind = reg.linkBind('/exports/rev.mp4');
    reg.register('/exports/rev.mp4', { ownerId: userA.id, kind: 'export' });
    const ownerBind = reg.linkBind('/exports/rev.mp4');
    assert.notEqual(ownerBind, legacyBind);
    assert.equal(reg.revokeLinks('/exports/rev.mp4'), true);
    assert.notEqual(reg.linkBind('/exports/rev.mp4'), ownerBind);
    assert.equal(reg.linkBind('/exports/rev.mp4'), reg.linkBind('/exports/rev.mp4'));
  });

  it('nested paths and traversal have no registry key (gate treats them as unknown)', () => {
    const { reg } = makeRegistry();
    assert.equal(reg.keyOf('/downloads/live-session/seg-1.ts'), null);
    assert.equal(reg.keyOf('/exports/../users.json'), null);
    assert.equal(reg.keyOf('/exports/clip.mp4'), '/exports/clip.mp4');
  });
});

describe('owner-bound signed media URLs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-bind-'));
  const auth = createAuthManager(dir);
  const P = '/exports/clipvoro-a.mp4';

  it('a bound signature verifies only under the same bind', () => {
    const { exp, sig } = auth.signMediaAccess(P, 60_000, 'user-a-id:0');
    assert.equal(auth.verifyMediaAccess(P, exp, sig, 'user-a-id:0'), true);
    assert.equal(auth.verifyMediaAccess(P, exp, sig, 'user-b-id:0'), false);
    assert.equal(auth.verifyMediaAccess(P, exp, sig, 'user-a-id:1'), false); // revoked generation
    assert.equal(auth.verifyMediaAccess(P, exp, sig), false); // unbound formula must not match
  });

  it('an unbound (legacy-formula) signature does not verify when a bind is expected', () => {
    const { exp, sig } = auth.signMediaAccess(P);
    assert.equal(auth.verifyMediaAccess(P, exp, sig, 'user-a-id:0'), false);
    assert.equal(auth.verifyMediaAccess(P, exp, sig), true); // legacy path unchanged
  });

  it('bound signatures still expire and reject tampering', () => {
    const expired = auth.signMediaAccess(P, -1000, 'user-a-id:0');
    assert.equal(auth.verifyMediaAccess(P, expired.exp, expired.sig, 'user-a-id:0'), false);
    const good = auth.signMediaAccess(P, 60_000, 'user-a-id:0');
    assert.equal(auth.verifyMediaAccess(P, good.exp, good.sig.slice(0, -2) + 'xx', 'user-a-id:0'), false);
  });
});

// ─── HTTP adversarial matrix against the real server ─────────────────────────

const idOf = email => createHash('sha256').update(email).digest('hex').slice(0, 16);
function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}

describe('media isolation over HTTP (real server, RENDER=true)', () => {
  const EMAILS = { a: 'a@test.dev', b: 'b@test.dev', founder: 'armishkhochikar@gmail.com' };
  const PASSWORD = 'test-password-123';
  let scratch;
  let child;
  let port;
  let stderrLog = '';
  const cookies = {};

  async function freePort() {
    const srv = http.createServer();
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const p = srv.address().port;
    await new Promise(r => srv.close(r));
    return p;
  }

  async function login(email) {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    assert.equal(res.status, 200, `login ${email}: ${res.status}`);
    const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie.startsWith('vc_session='), 'session cookie issued');
    await res.arrayBuffer();
    return cookie;
  }

  const get = (p, cookie, headers = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers },
  });

  before(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'media-http-'));
    fs.cpSync(path.join(ROOT_DIR, 'server'), path.join(scratch, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'package.json'), path.join(scratch, 'package.json'));
    fs.symlinkSync(path.join(ROOT_DIR, 'node_modules'), path.join(scratch, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(scratch, 'public', 'downloads'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'public', 'exports'), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'public', 'index.html'), path.join(scratch, 'public', 'index.html'));
    fs.mkdirSync(path.join(scratch, 'data'), { recursive: true });

    const media = {
      '/exports/clipvoro-a-export.mp4': 'export',
      '/exports/clipvoro-1711234567890-abc12def.mp4': 'export',
      '/exports/podcast-preview-a.mp4': 'podcast-preview',
      '/exports/liveclip-a.mp4': 'live-clip',
      '/downloads/upload-a.mp4': 'upload',
      '/downloads/source-a.mp4': 'source',
      '/downloads/source-granted.mp4': 'source',
    };
    const records = {};
    for (const [p, kind] of Object.entries(media)) {
      fs.writeFileSync(path.join(scratch, 'public', p), Buffer.alloc(4096, 0x41));
      records[p] = { ownerId: idOf(EMAILS.a), ownerEmail: EMAILS.a, kind, createdAt: new Date().toISOString(), legacy: false, linkGen: 0, grants: [] };
    }
    // User B holds a delivery grant on this source (their own processing
    // job resolved it) — but no ownership and no minting rights.
    records['/downloads/source-granted.mp4'].grants = [idOf(EMAILS.b)];
    // Pre-registry file: no record on purpose — boot backfill must class
    // it as legacy (founder-only) without deleting or exposing it.
    fs.writeFileSync(path.join(scratch, 'public', 'exports', 'legacy-old.mp4'), Buffer.alloc(1024, 0x42));
    fs.writeFileSync(path.join(scratch, 'data', 'media-owners.json'), JSON.stringify(records, null, 2));

    const users = {};
    for (const email of Object.values(EMAILS)) {
      users[email] = {
        id: idOf(email), email, name: email.split('@')[0],
        passwordHash: passwordHash(PASSWORD), provider: 'email',
        createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString(),
      };
    }
    fs.writeFileSync(path.join(scratch, 'data', 'users.json'), JSON.stringify(users, null, 2));

    port = await freePort();
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: scratch,
      env: {
        ...process.env,
        PORT: String(port),
        ENABLE_SCHEDULER: '0',
        RENDER: 'true', // disables the loopback allowance: registry or nothing
        DATABASE_URL: '',
        RATE_LIMIT: 'off',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stderr.on('data', c => { stderrLog += c.toString(); });

    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}): ${stderrLog}`);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (res.ok) { await res.arrayBuffer(); break; }
      } catch {}
      if (Date.now() > deadline) throw new Error(`server did not come up: ${stderrLog}`);
      await new Promise(r => setTimeout(r, 200));
    }

    cookies.a = await login(EMAILS.a);
    cookies.b = await login(EMAILS.b);
    cookies.founder = await login(EMAILS.founder);
  }, 60_000);

  after(async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(r => { const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} r(); }, 3000); child.once('exit', () => { clearTimeout(t); r(); }); });
    }
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('owner reads own export (200) and ranges (206); founder can read it too', async () => {
    const full = await get('/exports/clipvoro-a-export.mp4', cookies.a);
    assert.equal(full.status, 200);
    assert.equal((await full.arrayBuffer()).byteLength, 4096);
    const ranged = await get('/exports/clipvoro-a-export.mp4', cookies.a, { Range: 'bytes=0-99' });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get('content-range'), 'bytes 0-99/4096');
    await ranged.arrayBuffer();
    const admin = await get('/exports/clipvoro-a-export.mp4', cookies.founder);
    assert.equal(admin.status, 200);
    await admin.arrayBuffer();
  });

  it('another signed-in user gets 403 on export, podcast preview, live clip and upload — GET, Range and HEAD', async () => {
    for (const p of ['/exports/clipvoro-a-export.mp4', '/exports/podcast-preview-a.mp4', '/exports/liveclip-a.mp4', '/downloads/upload-a.mp4']) {
      const res = await get(p, cookies.b);
      assert.equal(res.status, 403, `${p} GET as other user`);
      await res.arrayBuffer();
      const ranged = await get(p, cookies.b, { Range: 'bytes=0-99' });
      assert.equal(ranged.status, 403, `${p} Range as other user`);
      await ranged.arrayBuffer();
      const head = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'HEAD', headers: { Cookie: cookies.b } });
      assert.equal(head.status, 403, `${p} HEAD as other user`);
    }
  });

  it('anonymous visitors get 401 on every private media path', async () => {
    for (const p of ['/exports/clipvoro-a-export.mp4', '/exports/podcast-preview-a.mp4', '/exports/liveclip-a.mp4', '/downloads/upload-a.mp4', '/exports/legacy-old.mp4']) {
      const res = await get(p, null);
      assert.equal(res.status, 401, `${p} anonymous`);
      await res.arrayBuffer();
    }
  });

  it('final library exports are private even for founders and cannot be turned into bearer links', async () => {
    const p='/exports/clipvoro-1711234567890-abc12def.mp4';
    for(const [who,status] of [[null,401],[cookies.b,403],[cookies.founder,403],[cookies.a,200]]){
      const r=await get(p,who);
      assert.equal(r.status,status);
      await r.arrayBuffer();
    }
    assert.equal((await get('/api/media/sign?path='+encodeURIComponent(p),cookies.a)).status,403);
    for (const [cookie,status] of [[cookies.b,403],[cookies.a,200]]) {
      const revoke=await fetch('http://127.0.0.1:'+port+'/api/media/revoke-links',{
        method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify({path:p})
      });
      assert.equal(revoke.status,status);
    }
  });

  it('legacy file: denied to regular users, allowed for the founder', async () => {
    for (const who of ['a', 'b']) {
      const res = await get('/exports/legacy-old.mp4', cookies[who]);
      assert.equal(res.status, 403, `legacy as ${who}`);
      await res.arrayBuffer();
    }
    const res = await get('/exports/legacy-old.mp4', cookies.founder);
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    // The boot migration recorded it as legacy rather than guessing an owner.
    const saved = JSON.parse(fs.readFileSync(path.join(scratch, 'data', 'media-owners.json'), 'utf8'));
    assert.equal(saved['/exports/legacy-old.mp4'].legacy, true);
    assert.equal(saved['/exports/legacy-old.mp4'].ownerId, null);
  });

  it('owner mints a signed link that works anonymously until expiry; non-owner cannot mint', async () => {
    const mint = await get('/api/media/sign?path=' + encodeURIComponent('/exports/clipvoro-a-export.mp4'), cookies.a);
    assert.equal(mint.status, 200);
    const { url } = await mint.json();
    const anon = await get(url, null);
    assert.equal(anon.status, 200);
    await anon.arrayBuffer();

    const otherMint = await get('/api/media/sign?path=' + encodeURIComponent('/exports/clipvoro-a-export.mp4'), cookies.b);
    assert.equal(otherMint.status, 403);
    await otherMint.arrayBuffer();
    const anonMint = await get('/api/media/sign?path=' + encodeURIComponent('/exports/clipvoro-a-export.mp4'), null);
    assert.equal(anonMint.status, 401);
    await anonMint.arrayBuffer();
  });

  it('founder can mint for a legacy file; regular users cannot', async () => {
    const mint = await get('/api/media/sign?path=' + encodeURIComponent('/exports/legacy-old.mp4'), cookies.founder);
    assert.equal(mint.status, 200);
    const { url } = await mint.json();
    const anon = await get(url, null);
    assert.equal(anon.status, 200);
    await anon.arrayBuffer();
    const userMint = await get('/api/media/sign?path=' + encodeURIComponent('/exports/legacy-old.mp4'), cookies.a);
    assert.equal(userMint.status, 403);
    await userMint.arrayBuffer();
  });

  it('tampered and expired signed links are rejected', async () => {
    const mint = await get('/api/media/sign?path=' + encodeURIComponent('/exports/clipvoro-a-export.mp4'), cookies.a);
    const { url } = await mint.json();
    const tampered = url.replace(/sig=([0-9a-zA-Z_-]{2})/, (m, g) => 'sig=' + (g[0] === 'A' ? 'B' : 'A') + g[1]);
    assert.notEqual(tampered, url);
    const t1 = await get(tampered, null);
    assert.equal(t1.status, 401);
    await t1.arrayBuffer();
    const t2 = await get(tampered, cookies.b);
    assert.equal(t2.status, 403);
    await t2.arrayBuffer();

    // Craft an expired link with the server's own secret and the correct
    // owner bind: expiry alone must kill it.
    const secret = fs.readFileSync(path.join(scratch, 'data', 'auth-secret.key'), 'utf8').trim();
    const exp = Date.now() - 1000;
    const bind = `${idOf(EMAILS.a)}:0`;
    const sig = createHmac('sha256', secret).update(`media:/exports/clipvoro-a-export.mp4:${bind}:${exp}`).digest('base64url').slice(0, 32);
    const expired = await get(`/exports/clipvoro-a-export.mp4?exp=${exp}&sig=${sig}`, null);
    assert.equal(expired.status, 401);
    await expired.arrayBuffer();
  });

  it('revoke-links: owner revocation kills outstanding links; non-owner 403, anonymous 401, unknown file 404', async () => {
    const post = (p, cookie, body) => fetch(`http://127.0.0.1:${port}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    });
    const target = '/exports/podcast-preview-a.mp4';
    // Owner mints a link; it works anonymously.
    const mint = await get('/api/media/sign?path=' + encodeURIComponent(target), cookies.a);
    assert.equal(mint.status, 200);
    const { url } = await mint.json();
    const before = await get(url, null);
    assert.equal(before.status, 200);
    await before.arrayBuffer();
    // Anonymous and non-owner revocation attempts are refused.
    const anonRevoke = await post('/api/media/revoke-links', null, { path: target });
    assert.equal(anonRevoke.status, 401);
    await anonRevoke.arrayBuffer();
    const otherRevoke = await post('/api/media/revoke-links', cookies.b, { path: target });
    assert.equal(otherRevoke.status, 403);
    await otherRevoke.arrayBuffer();
    // The refused attempts did NOT revoke: the link still works.
    const stillOk = await get(url, null);
    assert.equal(stillOk.status, 200);
    await stillOk.arrayBuffer();
    // Owner revokes: the outstanding link dies immediately.
    const revoke = await post('/api/media/revoke-links', cookies.a, { path: target });
    assert.equal(revoke.status, 200);
    await revoke.arrayBuffer();
    const after = await get(url, null);
    assert.equal(after.status, 401);
    await after.arrayBuffer();
    // A fresh link minted after revocation works (new generation).
    const mint2 = await get('/api/media/sign?path=' + encodeURIComponent(target), cookies.a);
    assert.equal(mint2.status, 200);
    const { url: url2 } = await mint2.json();
    const fresh = await get(url2, null);
    assert.equal(fresh.status, 200);
    await fresh.arrayBuffer();
    // Unknown file: a regular user is refused 403 before existence is
    // revealed (canMint fails closed on unknown records); the founder,
    // who may mint for anything, reaches the registry and gets 404.
    const unknownAsUser = await post('/api/media/revoke-links', cookies.a, { path: '/exports/never-existed.mp4' });
    assert.equal(unknownAsUser.status, 403);
    await unknownAsUser.arrayBuffer();
    const unknown = await post('/api/media/revoke-links', cookies.founder, { path: '/exports/never-existed.mp4' });
    assert.equal(unknown.status, 404);
    await unknown.arrayBuffer();
    const traversal = await post('/api/media/revoke-links', cookies.a, { path: '/exports/../data/users.json' });
    assert.equal(traversal.status, 400);
    await traversal.arrayBuffer();
  });

  it('a signature minted for one file does not open another file', async () => {
    const mint = await get('/api/media/sign?path=' + encodeURIComponent('/exports/clipvoro-a-export.mp4'), cookies.a);
    const { url } = await mint.json();
    const qs = url.slice(url.indexOf('?'));
    const swapped = await get('/exports/liveclip-a.mp4' + qs, null);
    assert.equal(swapped.status, 401);
    await swapped.arrayBuffer();
  });

  it("source delivery is per-owner: another signed-in user gets 403 (GET/Range/HEAD), anonymous 401", async () => {
    const p = '/downloads/source-a.mp4';
    const asB = await get(p, cookies.b);
    assert.equal(asB.status, 403, 'GET source as other signed-in user');
    await asB.arrayBuffer();
    const rangedB = await get(p, cookies.b, { Range: 'bytes=0-99' });
    assert.equal(rangedB.status, 403, 'Range source as other signed-in user');
    await rangedB.arrayBuffer();
    const headB = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'HEAD', headers: { Cookie: cookies.b } });
    assert.equal(headB.status, 403, 'HEAD source as other signed-in user');
    const anon = await get(p, null);
    assert.equal(anon.status, 401, 'anonymous');
    await anon.arrayBuffer();
    // Owner and founder still read it, with ranges.
    const own = await get(p, cookies.a);
    assert.equal(own.status, 200, 'owner');
    await own.arrayBuffer();
    const ownRanged = await get(p, cookies.a, { Range: 'bytes=0-99' });
    assert.equal(ownRanged.status, 206, 'owner Range');
    assert.equal(ownRanged.headers.get('content-range'), 'bytes 0-99/4096');
    await ownRanged.arrayBuffer();
    const admin = await get(p, cookies.founder);
    assert.equal(admin.status, 200, 'founder');
    await admin.arrayBuffer();
  });

  it('a job grant opens source delivery for the grantee — but never minting', async () => {
    const p = '/downloads/source-granted.mp4';
    const asB = await get(p, cookies.b);
    assert.equal(asB.status, 200, 'grantee GET');
    await asB.arrayBuffer();
    const rangedB = await get(p, cookies.b, { Range: 'bytes=0-99' });
    assert.equal(rangedB.status, 206, 'grantee Range');
    await rangedB.arrayBuffer();
    const anon = await get(p, null);
    assert.equal(anon.status, 401, 'anonymous still denied on a granted source');
    await anon.arrayBuffer();
    const mintB = await get('/api/media/sign?path=' + encodeURIComponent(p), cookies.b);
    assert.equal(mintB.status, 403, 'grantee cannot mint a signed link');
    await mintB.arrayBuffer();
  });

  it('source signed links: only the owner can mint; the link then works anonymously', async () => {
    const p = '/downloads/source-a.mp4';
    const mintB = await get('/api/media/sign?path=' + encodeURIComponent(p), cookies.b);
    assert.equal(mintB.status, 403, 'non-owner mint for a source');
    await mintB.arrayBuffer();
    const mint = await get('/api/media/sign?path=' + encodeURIComponent(p), cookies.a);
    assert.equal(mint.status, 200, 'owner mint');
    const { url } = await mint.json();
    const anon = await get(url, null);
    assert.equal(anon.status, 200, 'owner-minted link delivers anonymously');
    await anon.arrayBuffer();
  });

  it("share-link creation naming another user's source is refused", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookies.b },
      body: JSON.stringify({ filename: 'source-a.mp4' }),
    });
    assert.notEqual(res.status, 200, 'must not produce a share link');
    const body = await res.json();
    assert.ok(!body.url, 'no link issued');
  });

  it('Drive share route: anonymous 401, non-owner 403, owner passes authorization', async () => {
    const post = (cookie) => fetch(`http://127.0.0.1:${port}/api/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify({ filename: 'clipvoro-a-export.mp4' }),
    });
    const anon = await post(null);
    assert.equal(anon.status, 401);
    await anon.arrayBuffer();
    const other = await post(cookies.b);
    assert.equal(other.status, 403);
    await other.arrayBuffer();
    const own = await post(cookies.a);
    // Authorization passed. Drive must remain unavailable even with old grants.
    assert.equal(own.status, 400);
    const body = await own.json();
    assert.match(body.error, /Google Drive sharing is disabled/i);
  });
});
