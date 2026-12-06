import fs from 'fs';
import path from 'path';
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'crypto';

export const ADMIN_EMAIL = 'armishkhochikar@gmail.com';
const COOKIE_NAME = 'vc_session';

export function createAuthManager(dataDir, persister = null) {
  const usersFile = path.join(dataDir, 'users.json');
  const secretFile = path.join(dataDir, 'auth-secret.key');

  let cachedSecret = null;
  const usableKey = value => typeof value === 'string' && value.trim() === value &&
    Buffer.byteLength(value) >= 16 && new Set(value).size > 1 &&
    !/^(?:viracut(?:-[a-z]+)*-secret|change[-_ ]?me|default[-_ ]?secret)$/i.test(value);
  function getSecret() {
    const configured = process.env.AUTH_SECRET || process.env.BILLING_SECRET || process.env.RAZORPAY_KEY_SECRET;
    if (configured) return usableKey(configured) ? configured : null;
    if (cachedSecret) return cachedSecret;
    try {
      const stored = fs.readFileSync(secretFile, 'utf8').trim();
      return usableKey(stored) ? (cachedSecret = stored) : null;
    } catch (error) {
      if (error.code !== 'ENOENT') return null;
    }
    const temporary = secretFile + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
      const generated = randomBytes(32).toString('hex');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(temporary, generated, { mode: 0o600, flag: 'wx', flush: true });
      fs.linkSync(temporary, secretFile);
      // On ephemeral hosting the key file is lost on every restart. Mirror the
      // generated key through the persister so a fresh deploy with a configured
      // database rehydrates the SAME key instead of refusing to sign sessions:
      // returning null here made registration answer 503 on any instance that had
      // not already written the file. AUTH_SECRET still wins when it is set.
      persister?.sync?.('auth-secret.key', generated);
      return (cachedSecret = generated);
    } catch (error) {
      if (error.code === 'EEXIST') {
        try {
          const stored = fs.readFileSync(secretFile, 'utf8').trim();
          return usableKey(stored) ? (cachedSecret = stored) : null;
        } catch {}
      }
      return null;
    } finally { try { fs.rmSync(temporary, { force: true }); } catch {} }
  }

  function signingSecret() {
    const key = getSecret();
    if (!key) throw new Error('Authentication signing is temporarily unavailable.');
    return key;
  }

  // ── Durable account identity (Codex P0-1) ─────────────────────────────────
  // The account store used to answer `{}` for ANY read failure, so a truncated
  // file, a half-written mirror or an unreachable database looked exactly like
  // "no accounts exist": registration succeeded for an existing email, the
  // wallet id derived from that email was re-provisioned, and the real account
  // was locked out. Every path below is now fail-closed, and whenever a
  // database is configured PostgreSQL holds the authoritative account row.
  const ACCOUNT_UNAVAILABLE = 'ACCOUNT_STORE_UNAVAILABLE';
  const accountUnavailable = () => Object.assign(new Error('Account storage is temporarily unavailable.'), {
    code: ACCOUNT_UNAVAILABLE, status: 503,
  });
  let cachedUsers = null;

  function assertStoreReady() {
    if (persister?.isConfigured?.() && !persister?.isEnabled?.()) throw accountUnavailable();
  }

  // Structural validation: anything that is not an email-keyed map of records
  // with a stable id is corruption, not an empty store.
  function parseUsers(raw) {
    if (raw === undefined || raw === null) throw accountUnavailable();
    let parsed = raw;
    if (typeof raw === 'string') {
      try { parsed = JSON.parse(raw); } catch { throw accountUnavailable(); }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw accountUnavailable();
    for (const [email, record] of Object.entries(parsed)) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) throw accountUnavailable();
      if (typeof record.id !== 'string' || !record.id) throw accountUnavailable();
      if (!email || normEmail(record.email) !== email) throw accountUnavailable();
    }
    return parsed;
  }

  function loadUsers() {
    if (cachedUsers) return cachedUsers;
    assertStoreReady();
    let raw;
    try { raw = fs.readFileSync(usersFile, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return (cachedUsers = {}); // genuinely no accounts yet
      throw accountUnavailable();
    }
    cachedUsers = parseUsers(raw);
    return cachedUsers;
  }

  function writeUsersFile(users) {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${usersFile}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(users, null, 2), 'utf8');
    fs.renameSync(tmp, usersFile);
    cachedUsers = users;
  }

  // One mutation path for every account write. With a database configured the
  // write happens inside the `users.json` row lock and a single COMMIT, so two
  // concurrent registrations for one email cannot both succeed, and a failed
  // commit leaves the stored snapshot exactly as it was. Without a database the
  // local file is written atomically and the mirror is still maintained.
  async function mutateUsers(mutator) {
    assertStoreReady();
    if (persister?.accountTransaction) {
      let users = null;
      let value;
      try {
        value = await persister.accountTransaction(async transaction => {
          const snapshot = parseUsers(transaction.snapshot);
          const result = mutator(snapshot);
          users = snapshot;
          transaction.snapshot = snapshot;
          transaction.dirty = true;
          return result;
        });
      } catch (err) {
        // Storage faults are 503s; a domain rejection (duplicate email, bad
        // password) is rethrown untouched and never writes.
        if (err?.status === 503) throw accountUnavailable();
        throw err;
      }
      // The transaction has COMMITTED: PostgreSQL holds the authoritative
      // account row, and the local file is only a mirror of it (init()
      // rehydrates the file from the database at boot). A mirror failure
      // here must not deny a registration that is already durable, nor
      // leave this process validating sessions against the stale snapshot
      // — adopt the committed snapshot as the cache and warn. (The
      // no-database path below keeps the strict behaviour: there the file
      // IS the store, so its write failure fails the mutation.)
      cachedUsers = users;
      try { writeUsersFile(users); }
      catch { console.warn('Account committed to PostgreSQL, but the local users.json mirror could not be written.'); }
      return value;
    }
    const users = JSON.parse(JSON.stringify(loadUsers()));
    const value = mutator(users);
    writeUsersFile(users);
    try { persister?.sync?.('users.json', users); } catch {}
    return value;
  }

  function normEmail(email) {
    return String(email || '').trim().toLowerCase();
  }

  function hashPassword(password, salt = randomBytes(16).toString('hex')) {
    const derived = scryptSync(String(password), salt, 64).toString('hex');
    return `${salt}:${derived}`;
  }

  function verifyPassword(password, stored) {
    const [salt, hex] = String(stored || '').split(':');
    if (!salt || !hex) return false;
    const derived = scryptSync(String(password), salt, 64);
    const expected = Buffer.from(hex, 'hex');
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  }

  function publicUser(u) {
    if (!u) return null;
    const admin = normEmail(u.email) === ADMIN_EMAIL;
    return {
      id: u.id,
      email: u.email,
      name: u.name || u.email.split('@')[0],
      role: admin ? 'admin' : 'user',
      title: admin ? 'Founder & CEO' : 'Creator',
      isAdmin: admin,
      walletId: `u_${u.id}`,
      picture: u.picture || '',
      adultAdsAttested: Boolean(u.adultAdsAttested),
      adultAdsAttestedAt: u.adultAdsAttestedAt || null,
      createdAt: u.createdAt,
      lastLoginAt: u.lastLoginAt,
    };
  }

  async function registerUser(email, password, name = '') {
    const cleanEmail = normEmail(email);
    if (cleanEmail === ADMIN_EMAIL) {
      // The admin identity is Google-sign-in only. If password registration
      // were allowed for this address, anyone could claim admin on a fresh
      // or lost user store before the owner signs in.
      throw new Error('This email signs in with Google. Use Google sign-in instead.');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new Error('Enter a valid email address.');
    }
    if (String(password || '').length < 6) {
      throw new Error('Password must be at least 6 characters.');
    }
    const id = createHash('sha256').update(cleanEmail).digest('hex').slice(0, 16);
    const now = new Date().toISOString();
    const created = await mutateUsers(users => {
      if (users[cleanEmail]) {
        throw new Error('An account with this email already exists. Sign in instead.');
      }
      users[cleanEmail] = {
        id,
        email: cleanEmail,
        name: String(name || '').trim().slice(0, 60) || cleanEmail.split('@')[0],
        passwordHash: hashPassword(password),
        provider: 'email',
        createdAt: now,
        lastLoginAt: now,
      };
      return users[cleanEmail];
    });
    return publicUser(created);
  }

  async function loginUser(email, password) {
    const cleanEmail = normEmail(email);
    const found = await mutateUsers(users => {
      const u = users[cleanEmail];
      if (!u || !u.passwordHash || !verifyPassword(password, u.passwordHash)) {
        throw new Error('Invalid email or password.');
      }
      u.lastLoginAt = new Date().toISOString();
      return u;
    });
    return publicUser(found);
  }

  async function upsertGoogleUser(email, name = '', picture = '') {
    const cleanEmail = normEmail(email);
    if (!cleanEmail) throw new Error('Google account email is missing.');
    const now = new Date().toISOString();
    const id = createHash('sha256').update(cleanEmail).digest('hex').slice(0, 16);
    const record = await mutateUsers(users => {
      if (!users[cleanEmail]) {
        users[cleanEmail] = {
          id,
          email: cleanEmail,
          name: String(name || '').trim().slice(0, 60) || cleanEmail.split('@')[0],
          picture: String(picture || ''),
          provider: 'google',
          createdAt: now,
          lastLoginAt: now,
        };
      } else {
        users[cleanEmail].lastLoginAt = now;
        if (name) users[cleanEmail].name = String(name).trim().slice(0, 60);
        if (picture) users[cleanEmail].picture = String(picture);
      }
      return users[cleanEmail];
    });
    return publicUser(record);
  }

  function signSession(user) {
    const payload = Buffer.from(JSON.stringify({
      email: user.email,
      iat: Date.now(),
      exp: Date.now() + 30 * 24 * 3600 * 1000,
    })).toString('base64url');
    const sig = createHmac('sha256', signingSecret()).update(payload).digest('base64url').slice(0, 32);
    return `${payload}.${sig}`;
  }

  // Scoped, expiring access to private media files (/downloads, /exports):
  // a signed URL is minted only for a user authorized on that file (see
  // /api/media/sign) and stays valid for a bounded time without exposing
  // the session cookie. When a `bind` value is supplied (the media
  // registry's owner + link generation for the file), it is mixed into
  // the HMAC: the link then dies if the file changes owner or its links
  // are revoked, instead of surviving until expiry. Calls without a bind
  // keep the original formula for compatibility with existing tests.
  function signMediaAccess(pathname, ttlMs = 60 * 60 * 1000, bind = null) {
    const exp = Date.now() + ttlMs;
    const payload = bind == null ? `media:${pathname}:${exp}` : `media:${pathname}:${bind}:${exp}`;
    const sig = createHmac('sha256', signingSecret()).update(payload).digest('base64url').slice(0, 32);
    return { exp, sig };
  }

  function verifyMediaAccess(pathname, exp, sig, bind = null) {
    const e = Number(exp || 0);
    if (!e || Date.now() > e || !sig) return false;
    const payload = bind == null ? `media:${pathname}:${e}` : `media:${pathname}:${bind}:${e}`;
    const key = getSecret();
    if (!key) return false;
    const expected = createHmac('sha256', key).update(payload).digest('base64url').slice(0, 32);
    const a = Buffer.from(String(sig));
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  function parseCookies(req) {
    const raw = String(req.headers.cookie || '');
    const out = {};
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k) out[k] = decodeURIComponent(v);
    }
    return out;
  }

  function getSessionUser(req) {
    const token = parseCookies(req)[COOKIE_NAME];
    if (!token || !token.includes('.')) return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const key = getSecret();
    if (!key) return null;
    const expected = createHmac('sha256', key).update(payload).digest('base64url').slice(0, 32);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!data?.email || Date.now() > Number(data.exp || 0)) return null;
      const users = loadUsers();
      const u = users[normEmail(data.email)];
      if (u) {
        // Server-side revocation: a logout (or future force-sign-out) stamps
        // revokedBefore on the user record; every token issued before that
        // instant is dead even if its cookie was copied. Tokens minted
        // before this field existed carry no iat (= 0) and stay valid until
        // the user's first revocation, so deploying this forces no logouts.
        const revokedBefore = Number(u.revokedBefore || 0);
        if (revokedBefore && Number(data.iat || 0) < revokedBefore) return null;
        return publicUser(u);
      }
      // Fail closed: a valid cookie for an address with no durable account record
      // is not a session. The old fallback minted a login from the cookie alone,
      // which resurrected deleted accounts and served them a fresh wallet.
      return null;
    } catch {
      return null;
    }
  }

  function setSessionHeader(res, user, req) {
    const token = signSession(user);
    const isHttps = req?.headers?.['x-forwarded-proto'] === 'https' || process.env.RENDER;
    const secure = isHttps ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`);
  }

  function clearSessionHeader(res) {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  }

  // Revoke every session token issued so far for this user ("log out
  // everywhere"). Persisted on the user record via saveUsers, so it
  // survives restarts through the same disk + Postgres mirror as all
  // other user state. Note: persister.sync is fire-and-forget (the same
  // durability class as every state write in this app).
  async function revokeSessions(email) {
    const cleanEmail = normEmail(email);
    let found = false;
    await mutateUsers(users => {
      const u = users[cleanEmail];
      if (!u) return;
      u.revokedBefore = Date.now();
      found = true;
    });
    return found;
  }

  function listUsers() {
    const users = loadUsers();
    return Object.values(users).map(publicUser).sort((a, b) => String(b.lastLoginAt || '').localeCompare(String(a.lastLoginAt || '')));
  }

  async function setAdultAdsAttestation(userId, attested) {
    let updated = null;
    await mutateUsers((users) => {
      const target = Object.values(users).find((u) => u && u.id === userId);
      if (!target) {
        const err = new Error('User not found.');
        err.statusCode = 404;
        throw err;
      }
      target.adultAdsAttested = Boolean(attested);
      target.adultAdsAttestedAt = target.adultAdsAttested ? new Date().toISOString() : null;
      updated = publicUser(target);
      return users;
    });
    return updated;
  }

  return {
    ADMIN_EMAIL,
    registerUser,
    loginUser,
    upsertGoogleUser,
    getSessionUser,
    signMediaAccess,
    verifyMediaAccess,
    setSessionHeader,
    clearSessionHeader,
    revokeSessions,
    setAdultAdsAttestation,
    listUsers,
  };
}
