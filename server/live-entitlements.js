import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';

// Paid-live entitlements: per-account monthly live-minute allowances with a
// per-session cap, layered ON TOP of the worker's global infrastructure
// bounds (which stay the hard safety limit). Plan mapping follows the
// existing credit packs — prices and pack contents are untouched. Tier
// NAMES match the pack the user actually bought (P2 naming pass: a Creator
// buyer no longer sees a tier called "STARTER", and Studio Pro is no
// longer shortened to "PRO"); the minute/session amounts are exactly what
// they have always been — no purchased entitlement changed:
//   founder/admin        -> FOUNDER     (no account cap; infra bounds govern)
//   Studio Pro pack      -> STUDIO PRO  120 live minutes/month, 30 min/session
//   Creator Pack         -> CREATOR      30 live minutes/month, 15 min/session
//   Starter Pack         -> STARTER      30 live minutes/month, 15 min/session
//   any other paid pack  -> PAID         30 live minutes/month, 15 min/session
//   no purchase          -> null         (free: interactive demo only)
export function liveTierFor({ isAdmin = false, isPaid = false, planName = null } = {}) {
  if (isAdmin) return { name: 'FOUNDER', monthlySec: Number.POSITIVE_INFINITY, sessionSec: 1800 };
  if (!isPaid) return null;
  const plan = String(planName || '').toLowerCase();
  if (plan.includes('studio')) {
    return { name: 'STUDIO PRO', monthlySec: 120 * 60, sessionSec: 1800 };
  }
  if (plan.includes('creator')) {
    return { name: 'CREATOR', monthlySec: 30 * 60, sessionSec: 900 };
  }
  if (plan.includes('starter')) {
    return { name: 'STARTER', monthlySec: 30 * 60, sessionSec: 900 };
  }
  return { name: 'PAID', monthlySec: 30 * 60, sessionSec: 900 };
}

// Persistent per-account usage ledger. A session RESERVES its full cap at
// start (so concurrent starts cannot overbook the month), then SETTLES to
// the actual elapsed seconds when the session ends. A failed start releases
// the reservation in full — failed starts are never charged. Reservations
// older than their cap + a grace window expire on read, so a crashed
// control server cannot lock a user out for the rest of the month.
export function createLiveEntitlements({ file, persister = null, now = () => Date.now() }) {
  const GRACE_MS = 10 * 60 * 1000;
  let store = { users: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.users) store = parsed;
  } catch { /* first run: empty store */ }

  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    persister?.sync(path.basename(file), store);
  }

  function period() {
    return new Date(now()).toISOString().slice(0, 7); // YYYY-MM, UTC
  }

  function account(userId) {
    const p = period();
    let rec = store.users[userId];
    if (!rec || rec.period !== p) {
      rec = { period: p, usedSec: 0, reservations: [] };
      store.users[userId] = rec;
    }
    // Lazily expire stale reservations (cap + grace since they were made).
    const t = now();
    rec.reservations = (rec.reservations || []).filter(r => t - r.at <= r.sec * 1000 + GRACE_MS);
    return rec;
  }

  function reservedSec(rec) {
    return (rec.reservations || []).reduce((sum, r) => sum + r.sec, 0);
  }

  function check(userId, tier) {
    const rec = account(userId);
    const reserved = reservedSec(rec);
    const remainingSec = Math.max(0, tier.monthlySec - rec.usedSec - reserved);
    return {
      ok: remainingSec >= Math.min(tier.sessionSec, 60),
      usedSec: rec.usedSec, reservedSec: reserved, remainingSec,
      monthlySec: tier.monthlySec, sessionSec: tier.sessionSec, tier: tier.name,
    };
  }

  function reserve(userId, tier) {
    const verdict = check(userId, tier);
    // A reservation books the full session cap, so the remaining monthly
    // allowance must cover a whole session — otherwise the books could go
    // negative when the session settles.
    if (verdict.remainingSec < tier.sessionSec) {
      return { ok: false, reason: `Your ${tier.name} plan's live minutes for this month are used up. Live time resets on the 1st.` };
    }
    const rec = account(userId);
    const reservation = { id: randomBytes(8).toString('hex'), sec: tier.sessionSec, at: now(), sessionId: null };
    rec.reservations.push(reservation);
    save();
    return { ok: true, reservationId: reservation.id, sessionSec: tier.sessionSec };
  }

  function attach(userId, reservationId, sessionId) {
    const rec = account(userId);
    const r = (rec.reservations || []).find(x => x.id === reservationId);
    if (r) { r.sessionId = sessionId; save(); }
  }

  function takeReservation(userId, reservationId) {
    const rec = account(userId);
    const idx = (rec.reservations || []).findIndex(x => x.id === reservationId);
    if (idx === -1) return null;
    const [r] = rec.reservations.splice(idx, 1);
    return { rec, reservation: r };
  }

  function settle(userId, reservationId, elapsedSec) {
    const taken = takeReservation(userId, reservationId);
    if (!taken) return false;
    const elapsed = Math.max(0, Math.min(Number(elapsedSec) || 0, taken.reservation.sec));
    taken.rec.usedSec += Math.round(elapsed);
    save();
    return true;
  }

  function release(userId, reservationId) {
    const taken = takeReservation(userId, reservationId);
    if (taken) save();
    return Boolean(taken);
  }

  function usage(userId, tier) {
    const rec = account(userId);
    return {
      tier: tier?.name || null,
      usedSec: rec.usedSec,
      reservedSec: reservedSec(rec),
      monthlySec: tier?.monthlySec ?? 0,
      sessionSec: tier?.sessionSec ?? 0,
      period: rec.period,
    };
  }

  return { check, reserve, attach, settle, release, usage };
}
