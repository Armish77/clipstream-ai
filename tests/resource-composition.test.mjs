/**
 * Graceful-degradation composition (infra mission P3, item 5).
 *
 * The P0c bandwidth ladder and the new period caps are independent
 * brakes on different providers; this pins that they compose into one
 * coherent protect-mode picture:
 *  - Render bandwidth at 85% closes the ladder's 'expensive' gate while
 *    the acquisition ledger independently refuses new reservations;
 *  - the shared rollup surfaces BOTH states at once (nothing masks the
 *    other), so the founder sees one protect-mode view;
 *  - the app-side acquisition budget on an anchored period does not
 *    reset when the calendar month changes, and rolls only when the
 *    configured window elapses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBandwidthMeter } from '../server/bandwidth.js';
import { createUsageLedger } from '../server/usage-ledger.js';
import { buildResourceSummary } from '../server/resource-accounting.js';
import { ResourceBudgetManager } from '../server/acquisition.js';

function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'res-comp-'));
  return path.join(dir, name);
}

test('ladder at 85% + exhausted acquisition ledger compose in one rollup', () => {
  // Render side: 85% of the monthly budget used.
  const meter = createBandwidthMeter({ storeFile: tmpFile('bw.json'), saveDebounceMs: 0, budgetBytes: 1000, enforce: true });
  meter.record({ bytes: 850, cls: 'api' });
  assert.equal(meter.guard('expensive').allowed, false, 'ladder pauses expensive ops at 85%');
  assert.equal(meter.guard('media').allowed, true, 'media still flows until 95%');

  // Freestyle side: the acquisition period ledger is full.
  const ledger = createUsageLedger({ file: tmpFile('acq.json'), capBytes: 1000, periodStart: '2026-12-01', periodDays: 30 });
  ledger.settle('earlier-jobs', 1000);
  assert.throws(() => ledger.reserve('new-job', 1), (err) => err.code === 'BUDGET_EXHAUSTED');

  // The rollup shows both protect-mode states simultaneously.
  const s = buildResourceSummary({
    renderBandwidth: meter.status(),
    acquisitionWorker: { configured: true, ok: true, ledger: ledger.status() },
  });
  assert.equal(s.providers.render.level, 3);
  assert.equal(s.providers.freestyle.workers.acquisition.pct, 100);
  const scopes = s.alerts.map((a) => a.scope);
  assert.ok(scopes.includes('render'), 'rollup surfaces the Render ladder state');
  assert.ok(scopes.includes('freestyle.acquisition'), 'rollup surfaces the acquisition cap state');
});

test('app-side acquisition budget: anchored period ignores the calendar, rolls on the window', () => {
  let clock = Date.parse('2026-12-15T12:00:00Z');
  const budget = new ResourceBudgetManager({
    maxMonthlyBytes: 1000,
    periodStart: '2026-11-20',
    periodDays: 30,
    now: () => clock,
  });
  budget.recordUsage(700);
  const key = budget.getStats().currentMonthKey;
  // Dec 19: calendar month already changed (Dec 1), window has not.
  clock = Date.parse('2026-12-19T12:00:00Z');
  assert.equal(budget.getStats().monthlyBytesUsed, 700);
  assert.equal(budget.getStats().currentMonthKey, key);
  assert.equal(budget.getStats().periodAnchored, true);
  // Dec 20: the configured 30-day window elapses -> fresh period.
  clock = Date.parse('2026-12-20T00:00:01Z');
  assert.equal(budget.getStats().monthlyBytesUsed, 0);
  assert.notEqual(budget.getStats().currentMonthKey, key);
});
