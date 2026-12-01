import fs from 'node:fs';
import path from 'node:path';

// ─── Configured-period usage ledger ──────────────────────────────────────────
// A persistent reserve/settle byte ledger for worker-side budgets (the
// acquisition worker is the first consumer; the discipline mirrors the
// render worker's ledger and the live budget):
//
//   - reserve(id, bytes) takes a worst-case reservation BEFORE any byte
//     crosses a provider boundary and refuses (code BUDGET_EXHAUSTED)
//     when the period cap cannot cover it;
//   - settle(id, actualBytes) replaces the reservation with the measured
//     actual once the job ends;
//   - release(id) drops a reservation for a job that provably moved no
//     bytes (e.g. refused during validation, before any download).
//
// Periods NEVER key off the calendar month. A period is a fixed-length
// window (periodDays) anchored at a configured start date (periodStart).
// The window rolls only when the configured window has fully elapsed —
// the operator re-anchors (or lets the anchor arithmetic roll) based on
// VERIFIED provider renewal, and where the provider's renewal day is
// unknown the anchor+length are a conservative self-imposed window, not
// a claim about the provider. Rolling archives the finished period's
// totals; history is never silently erased.
//
// Crash discipline: reservations are persisted with timestamps. On load,
// a reservation older than reservationTtlMs belongs to a job that died
// with the process; it is settled at its full reserved amount (the bytes
// may have crossed; a budget ledger must never under-count after a
// crash) and recorded as an 'expired-reservation' entry.
//
// Persistence: single JSON file, written atomically (tmp + fsync +
// rename, mode 0600), bounded entries/archive so the file cannot grow
// without limit.

const DAY_MS = 86_400_000;
const MAX_ENTRIES = 200;
const MAX_ARCHIVE = 12;

export function budgetExhaustedError(message) {
  const err = new Error(message);
  err.code = 'BUDGET_EXHAUSTED';
  return err;
}

// Resolve a configured cap: env may lower the default but never raise it
// above the owner-approved maximum. Returns { value, clamped }.
export function clampCapBytes(requested, defaultBytes, maxBytes) {
  const fallback = Math.min(defaultBytes, maxBytes);
  const n = Number(requested);
  if (!Number.isFinite(n) || n <= 0) return { value: fallback, clamped: false };
  const v = Math.floor(n);
  if (v > maxBytes) return { value: maxBytes, clamped: true };
  return { value: v, clamped: false };
}

function anchorMsOf(anchor) {
  if (!anchor) return null;
  const ms = Date.parse(String(anchor));
  return Number.isFinite(ms) ? ms : null;
}

// The window containing `now` for an anchored, fixed-length period.
// index counts whole windows elapsed since the anchor; the id is stable
// for a given (anchor, days, index) so a restart re-derives the same id.
export function periodWindow({ anchor, days, now = new Date() }) {
  const spanDays = Math.max(1, Math.floor(Number(days) || 30));
  const anchorMs = anchorMsOf(anchor) ?? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const span = spanDays * DAY_MS;
  let index = Math.floor((now.getTime() - anchorMs) / span);
  if (index < 0) index = 0;
  const startMs = anchorMs + index * span;
  const start = new Date(startMs);
  return {
    id: `${start.toISOString().slice(0, 10)}+${spanDays}d#${index}`,
    index,
    start: start.toISOString(),
    end: new Date(startMs + span).toISOString(),
    anchor: new Date(anchorMs).toISOString(),
    days: spanDays,
  };
}

export function createUsageLedger(options = {}) {
  const file = options.file;
  if (!file) throw new Error('createUsageLedger: a ledger file path is required.');
  const capBytes = Math.max(1, Math.floor(Number(options.capBytes) || 0));
  if (!capBytes) throw new Error('createUsageLedger: capBytes must be positive.');
  const days = Math.max(1, Math.floor(Number(options.periodDays) || 30));
  const ttlMs = Math.max(0, Math.floor(Number(options.reservationTtlMs) || 15 * 60 * 1000));
  const now = options.now || (() => new Date());

  let state = null;

  function freshState(anchorIso) {
    const w = periodWindow({ anchor: anchorIso, days, now: now() });
    return {
      version: 1,
      anchor: w.anchor,
      days,
      periodId: w.id,
      periodStart: w.start,
      periodEnd: w.end,
      settledBytes: 0,
      reservations: {},
      entries: [],
      archive: [],
    };
  }

  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(state, null, 1));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  }

  function reservedSum() {
    return Object.values(state.reservations).reduce((a, r) => a + (r.bytes || 0), 0);
  }

  function pushEntry(entry) {
    state.entries.push({ at: now().toISOString(), ...entry });
    if (state.entries.length > MAX_ENTRIES) state.entries.splice(0, state.entries.length - MAX_ENTRIES);
  }

  // Archive the stored period and open the current configured window.
  // Triggered only by window arithmetic on the configured anchor — never
  // by a calendar-month change.
  function rollIfNeeded() {
    const w = periodWindow({ anchor: state.anchor, days: state.days, now: now() });
    if (w.id === state.periodId) return false;
    state.archive.push({
      periodId: state.periodId,
      periodStart: state.periodStart,
      periodEnd: state.periodEnd,
      settledBytes: state.settledBytes,
      reservedBytes: reservedSum(),
      archivedAt: now().toISOString(),
    });
    if (state.archive.length > MAX_ARCHIVE) state.archive.splice(0, state.archive.length - MAX_ARCHIVE);
    state.periodId = w.id;
    state.periodStart = w.start;
    state.periodEnd = w.end;
    state.settledBytes = 0;
    state.reservations = {};
    pushEntry({ type: 'period-roll', to: w.id });
    save();
    return true;
  }

  function load() {
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { /* first boot or unreadable: start fresh below */ }
    const storedAnchor = parsed && typeof parsed === 'object' ? parsed.anchor : null;
    // An explicitly configured anchor wins; otherwise reuse the stored
    // one so restarts keep the same windows; otherwise anchor today.
    const anchorIso = options.periodStart || storedAnchor || now().toISOString().slice(0, 10);
    if (!parsed || typeof parsed !== 'object' || !Number.isSafeInteger(parsed.settledBytes) || parsed.settledBytes < 0
      || !parsed.reservations || typeof parsed.reservations !== 'object' || !parsed.periodId) {
      state = freshState(anchorIso);
      save();
      return;
    }
    state = {
      version: 1,
      anchor: periodWindow({ anchor: anchorIso, days, now: now() }).anchor,
      days,
      periodId: String(parsed.periodId),
      periodStart: String(parsed.periodStart || ''),
      periodEnd: String(parsed.periodEnd || ''),
      settledBytes: parsed.settledBytes,
      reservations: parsed.reservations,
      entries: Array.isArray(parsed.entries) ? parsed.entries.slice(-MAX_ENTRIES) : [],
      archive: Array.isArray(parsed.archive) ? parsed.archive.slice(-MAX_ARCHIVE) : [],
    };
    // Crash discipline: reservations older than the TTL belong to dead
    // jobs; settle them at the full reserved amount rather than dropping
    // them (never under-count).
    const cutoff = now().getTime() - ttlMs;
    let expired = 0;
    for (const [id, r] of Object.entries(state.reservations)) {
      const at = Date.parse(r?.at || '');
      if (!Number.isSafeInteger(r?.bytes) || r.bytes < 0 || !Number.isFinite(at) || at < cutoff) {
        state.settledBytes += Number.isSafeInteger(r?.bytes) && r.bytes > 0 ? r.bytes : 0;
        delete state.reservations[id];
        expired += 1;
      }
    }
    if (expired) pushEntry({ type: 'expired-reservations', count: expired });
    rollIfNeeded();
    save();
  }

  load();

  function reserve(id, bytes) {
    if (!id || !Number.isSafeInteger(bytes) || bytes <= 0) {
      throw new Error('Invalid usage reservation.');
    }
    rollIfNeeded();
    if (state.reservations[id]) throw new Error(`Duplicate reservation: ${id}`);
    const used = state.settledBytes + reservedSum();
    if (used + bytes > capBytes) {
      throw budgetExhaustedError(
        `Usage budget exhausted for period ${state.periodId} (${used}/${capBytes} bytes used, ${bytes} requested).`,
      );
    }
    state.reservations[id] = { bytes, at: now().toISOString() };
    save();
    return status();
  }

  function settle(id, actualBytes) {
    rollIfNeeded();
    const actual = Math.max(0, Math.floor(Number(actualBytes) || 0));
    const had = Boolean(state.reservations[id]);
    if (had) delete state.reservations[id];
    state.settledBytes += actual;
    pushEntry({ type: 'settle', id, bytes: actual, hadReservation: had });
    save();
    return status();
  }

  function release(id) {
    if (!state.reservations[id]) return status();
    delete state.reservations[id];
    pushEntry({ type: 'release', id });
    save();
    return status();
  }

  function status() {
    rollIfNeeded();
    const reservedBytes = reservedSum();
    const usedBytes = state.settledBytes + reservedBytes;
    return {
      periodId: state.periodId,
      periodStart: state.periodStart,
      periodEnd: state.periodEnd,
      anchor: state.anchor,
      periodDays: state.days,
      capBytes,
      settledBytes: state.settledBytes,
      reservedBytes,
      usedBytes,
      availableBytes: Math.max(0, capBytes - usedBytes),
      pct: Math.round((usedBytes / capBytes) * 10000) / 100,
      archivedPeriods: state.archive.length,
    };
  }

  return { reserve, settle, release, status };
}
