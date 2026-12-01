import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createLiveEntitlements, liveTierFor } from '../server/live-entitlements.js';

function make(nowRef) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-ent-'));
  return createLiveEntitlements({ file: path.join(dir, 'usage.json'), now: () => nowRef.t });
}

test('tier mapping follows the existing packs; free gets no live tier', () => {
  assert.equal(liveTierFor({}), null);
  assert.equal(liveTierFor({ isPaid: false, planName: null }), null);
  assert.equal(liveTierFor({ isPaid: true, planName: 'Starter Pack' }).name, 'STARTER');
  assert.equal(liveTierFor({ isPaid: true, planName: 'Starter Pack' }).monthlySec, 1800);
  assert.equal(liveTierFor({ isPaid: true, planName: 'Starter Pack' }).sessionSec, 900);
  // P2 naming: a Creator buyer sees CREATOR, with exactly the same minutes.
  const creator = liveTierFor({ isPaid: true, planName: 'Creator Pack' });
  assert.equal(creator.name, 'CREATOR');
  assert.equal(creator.monthlySec, 1800);
  assert.equal(creator.sessionSec, 900);
  const pro = liveTierFor({ isPaid: true, planName: 'Studio Pro' });
  assert.equal(pro.name, 'STUDIO PRO');
  assert.equal(pro.monthlySec, 7200);
  assert.equal(pro.sessionSec, 1800);
  assert.equal(liveTierFor({ isPaid: true, planName: 'Legacy Pack' }).name, 'PAID');
  assert.equal(liveTierFor({ isPaid: true, planName: 'Legacy Pack' }).monthlySec, 1800);
  assert.equal(liveTierFor({ isAdmin: true }).name, 'FOUNDER');
});

test('reserve blocks overbooking; settle charges actual elapsed only', () => {
  const nowRef = { t: Date.UTC(2026, 10, 15) };
  const ent = make(nowRef);
  const starter = liveTierFor({ isPaid: true, planName: 'Starter' }); // 1800s/mo, 900s/session
  const r1 = ent.reserve('u1', starter);
  assert.equal(r1.ok, true);
  const r2 = ent.reserve('u1', starter);
  assert.equal(r2.ok, true); // 900 + 900 = 1800 exactly
  const r3 = ent.reserve('u1', starter);
  assert.equal(r3.ok, false); // month fully reserved
  ent.settle('u1', r1.reservationId, 120); // actually used 2 minutes
  const after = ent.usage('u1', starter);
  assert.equal(after.usedSec, 120);
  assert.equal(after.reservedSec, 900);
  const r4 = ent.reserve('u1', starter);
  assert.equal(r4.ok, false); // 120 used + 900 reserved + 900 new > 1800
  ent.release('u1', r2.reservationId); // failed/other session released in full
  const r5 = ent.reserve('u1', starter);
  assert.equal(r5.ok, true);
});

test('settle never charges more than the reserved cap', () => {
  const nowRef = { t: Date.UTC(2026, 10, 15) };
  const ent = make(nowRef);
  const starter = liveTierFor({ isPaid: true, planName: 'Starter' });
  const r = ent.reserve('u2', starter);
  ent.settle('u2', r.reservationId, 99999);
  assert.equal(ent.usage('u2', starter).usedSec, 900);
});

test('usage resets on a new month; stale reservations expire', () => {
  const nowRef = { t: Date.UTC(2026, 10, 30) };
  const ent = make(nowRef);
  const starter = liveTierFor({ isPaid: true, planName: 'Starter' });
  const r = ent.reserve('u3', starter);
  ent.settle('u3', r.reservationId, 800);
  assert.equal(ent.usage('u3', starter).usedSec, 800);
  nowRef.t = Date.UTC(2026, 11, 1); // December
  assert.equal(ent.usage('u3', starter).usedSec, 0);
  const r2 = ent.reserve('u3', starter);
  assert.equal(r2.ok, true);
  nowRef.t += (900 + 601) * 1000; // past cap + grace: reservation expires
  const verdict = ent.check('u3', starter);
  assert.equal(verdict.reservedSec, 0);
});
