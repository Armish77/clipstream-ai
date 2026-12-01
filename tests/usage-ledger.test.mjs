/**
 * Configured-period usage ledger (infra mission P3).
 *
 * Pins the disciplines the owner's rules require:
 *  - reserve-before-work with a hard cap, settle-to-actual, release;
 *  - periods roll ONLY on the configured anchor + window length, never
 *    because the calendar month changed;
 *  - a crash never under-counts (stale reservations settle in full);
 *  - finished periods are archived, not erased;
 *  - caps clamp to the owner-approved maximum.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsageLedger, periodWindow, clampCapBytes } from '../server/usage-ledger.js';

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-ledger-'));
  return path.join(dir, 'ledger.json');
}

test('reserve blocks at the cap; settle replaces the reservation with the actual', () => {
  const file = tmpFile();
  const ledger = createUsageLedger({ file, capBytes: 1000, periodStart: '2026-12-01', periodDays: 30 });
  ledger.reserve('job-a', 600);
  assert.equal(ledger.status().reservedBytes, 600);
  assert.throws(() => ledger.reserve('job-b', 401), (err) => err.code === 'BUDGET_EXHAUSTED');
  ledger.reserve('job-b', 400);
  ledger.settle('job-a', 250);
  const s = ledger.status();
  assert.equal(s.settledBytes, 250);
  assert.equal(s.reservedBytes, 400);
  assert.equal(s.usedBytes, 650);
  assert.equal(s.availableBytes, 350);
  ledger.release('job-b');
  assert.equal(ledger.status().reservedBytes, 0);
  // State survives a restart.
  const again = createUsageLedger({ file, capBytes: 1000, periodStart: '2026-12-01', periodDays: 30 });
  assert.equal(again.status().settledBytes, 250);
});

test('periods roll on the configured anchor, NOT on the calendar month', () => {
  const file = tmpFile();
  let clock = new Date('2026-12-15T12:00:00Z');
  const now = () => clock;
  const ledger = createUsageLedger({ file, capBytes: 1000, periodStart: '2026-11-20', periodDays: 30, now });
  ledger.settle('seed', 700);
  const before = ledger.status();
  assert.equal(before.periodStart, '2026-11-20T00:00:00.000Z');
  // 19 December: the calendar month changed on Dec 1, but the configured
  // 30-day window (Nov 20 -> Dec 20) has NOT elapsed, so nothing resets.
  clock = new Date('2026-12-19T23:59:59Z');
  assert.equal(ledger.status().settledBytes, 700, 'calendar rollover must not reset the ledger');
  assert.equal(ledger.status().periodId, before.periodId);
  // The window elapses on Dec 20 (anchor + 30d): now it rolls — driven by
  // the configured window arithmetic, not the calendar — and the finished
  // period is archived rather than erased.
  clock = new Date('2026-12-20T00:00:01Z');
  const after = ledger.status();
  assert.equal(after.settledBytes, 0);
  assert.equal(after.periodStart, '2026-12-20T00:00:00.000Z');
  assert.equal(after.archivedPeriods >= 1, true);
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(persisted.archive.at(-1).settledBytes, 700);
});

test('a stale reservation from a crashed process settles in full on load', () => {
  const file = tmpFile();
  let clock = new Date('2026-12-01T00:00:00Z');
  const now = () => clock;
  const first = createUsageLedger({ file, capBytes: 1000, periodStart: '2026-12-01', periodDays: 30, now, reservationTtlMs: 60_000 });
  first.reserve('dead-job', 300);
  // Process "crashes": no settle/release. Two minutes later a fresh
  // instance loads the ledger: the reservation must not evaporate.
  clock = new Date('2026-12-01T00:02:01Z');
  const second = createUsageLedger({ file, capBytes: 1000, periodStart: '2026-12-01', periodDays: 30, now, reservationTtlMs: 60_000 });
  assert.equal(second.status().settledBytes, 300);
  assert.equal(second.status().reservedBytes, 0);
  // A still-fresh reservation is honoured as reserved, not settled.
  second.reserve('live-job', 100);
  const third = createUsageLedger({ file, capBytes: 1000, periodStart: '2026-12-01', periodDays: 30, now, reservationTtlMs: 60_000 });
  assert.equal(third.status().reservedBytes, 100);
});

test('without a configured anchor the stored anchor is reused across restarts', () => {
  const file = tmpFile();
  const a = createUsageLedger({ file, capBytes: 100, periodDays: 30 });
  a.settle('x', 10);
  const b = createUsageLedger({ file, capBytes: 100, periodDays: 30 });
  assert.equal(b.status().periodId, a.status().periodId);
  assert.equal(b.status().anchor, a.status().anchor);
});

test('periodWindow arithmetic is anchored and stable', () => {
  const w = periodWindow({ anchor: '2026-11-20', days: 30, now: new Date('2026-12-25T00:00:00Z') });
  assert.equal(w.start, '2026-12-20T00:00:00.000Z');
  assert.equal(w.end, '2027-01-19T00:00:00.000Z');
  assert.equal(w.index, 1);
  const same = periodWindow({ anchor: '2026-11-20', days: 30, now: new Date('2026-12-26T00:00:00Z') });
  assert.equal(same.id, w.id);
});

test('clampCapBytes: env may lower a cap but never raise it above the approved maximum', () => {
  assert.deepEqual(clampCapBytes(undefined, 15_000_000_000, 15_000_000_000), { value: 15_000_000_000, clamped: false });
  assert.deepEqual(clampCapBytes('1000', 15_000_000_000, 15_000_000_000), { value: 1000, clamped: false });
  assert.deepEqual(clampCapBytes('999999999999', 15_000_000_000, 15_000_000_000), { value: 15_000_000_000, clamped: true });
  assert.deepEqual(clampCapBytes('junk', 3_000_000_000, 3_000_000_000), { value: 3_000_000_000, clamped: false });
});
