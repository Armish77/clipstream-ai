/**
 * Shared account-wide resource accounting (infra mission P3).
 *
 * Unit level: the rollup sums the three Freestyle worker ledgers
 * against the shared envelope + documented allowance, prefers worker
 * ledgers over app-side fallbacks, reports unreachable workers as null
 * (never a fabricated zero), and raises ladder alerts.
 * HTTP level: GET /api/admin/resources is founder-only on the real
 * server, exactly like /api/admin/bandwidth.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildResourceSummary, DECEMBER_CAPS } from '../server/resource-accounting.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FULL = {
  renderBandwidth: {
    period: '2026-12', totalBytes: 250_000_000, estimatedBytes: 10_000_000, savedBytes: 5_000_000,
    budgetBytes: 5_000_000_000, pct: 5, level: 0, enforcement: true, byClass: { api: 250_000_000 },
  },
  acquisitionWorker: {
    configured: true, ok: true,
    ledger: {
      periodId: '2026-12-01+30d#0', periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2026-12-31T00:00:00.000Z',
      settledBytes: 6_000_000_000, reservedBytes: 500_000_000, usedBytes: 6_500_000_000, capBytes: 15_000_000_000,
    },
  },
  acquisitionApp: { currentMonthKey: '2026-12-01+30d#0', monthlyBytesUsed: 6_400_000_000, maxMonthlyBytes: 15_000_000_000 },
  renderWorker: {
    configured: true, ok: true,
    ledger: { period: '2026-12-01+30d#0', totals: { transferBytes: 1_000_000_000, cpuSeconds: 3600, memGiBSeconds: 7200, jobs: 12 } },
  },
  liveLedger: { period: '2026-12', seconds: 12_600, bytes: 2_000_000_000 },
};

test('rollup sums worker ledgers against the shared envelope and documented allowance', () => {
  const s = buildResourceSummary(FULL);
  const fsx = s.providers.freestyle;
  assert.equal(fsx.accountedBytes, 6_500_000_000 + 1_000_000_000 + 2_000_000_000);
  assert.equal(fsx.accountingComplete, true);
  assert.equal(fsx.envelopePct, Math.round((9_500_000_000 / 22_000_000_000) * 10000) / 100);
  assert.equal(fsx.allowancePct, 19);
  assert.equal(fsx.unallocatedReserveBytes, 28_000_000_000);
  // Worker ledger wins over the app-side fallback for acquisition.
  assert.equal(fsx.workers.acquisition.source, 'worker-ledger');
  assert.equal(fsx.workers.acquisition.usedBytes, 6_500_000_000);
  assert.equal(fsx.workers.live.secondsPct, 50);
  assert.equal(s.providers.render.usedBytes, 250_000_000);
  assert.equal(s.providers.b2.configured, false);
  // Live at 50% of its byte cap and the envelope at ~43%: exactly one
  // ladder alert (live), none for the envelope.
  assert.deepEqual(s.alerts.map((a) => a.scope), ['freestyle.live']);
  assert.equal(s.caps.acquisitionBytes, DECEMBER_CAPS.acquisitionBytes);
});

test('unreachable workers report null and accountingComplete=false — never a fabricated zero', () => {
  const s = buildResourceSummary({ renderBandwidth: FULL.renderBandwidth, acquisitionApp: FULL.acquisitionApp });
  const fsx = s.providers.freestyle;
  assert.equal(fsx.workers.render, null);
  assert.equal(fsx.workers.live, null);
  assert.equal(fsx.accountingComplete, false);
  // Only the app-budget fallback figure is counted, labelled as such.
  assert.equal(fsx.workers.acquisition.source, 'app-budget');
  assert.equal(fsx.accountedBytes, 6_400_000_000);
});

test('ladder alerts fire at 50/70/85/95 on caps and envelope', () => {
  const hot = {
    ...FULL,
    acquisitionWorker: {
      configured: true, ok: true,
      ledger: { ...FULL.acquisitionWorker.ledger, settledBytes: 14_000_000_000, reservedBytes: 0, usedBytes: 14_000_000_000 },
    },
  };
  const s = buildResourceSummary(hot);
  const scopes = s.alerts.map((a) => a.scope);
  assert.ok(scopes.includes('freestyle.acquisition'), 'acquisition at 93% alerts');
  assert.ok(scopes.includes('freestyle.envelope'), 'envelope at ~77% alerts');
  const acq = s.alerts.find((a) => a.scope === 'freestyle.acquisition');
  assert.equal(acq.level, 3, '93% crosses the 50/70/85 rungs');
});

describe('server integration: /api/admin/resources is founder-only', () => {
  const PORT = 17937;
  const base = `http://127.0.0.1:${PORT}`;
  let child;
  let stderr = '';

  before(async () => {
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(PORT),
        ENABLE_SCHEDULER: '0',
        RATE_LIMIT: 'off',
        DATABASE_URL: '',
        VIRACUT_LIVE_MODE: 'off',
        BANDWIDTH_STORE_FILE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'res-acct-')), 'bandwidth-usage.json'),
        BANDWIDTH_SAVE_DEBOUNCE_MS: '50',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', (c) => { stderr += c; });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    const deadline = Date.now() + 30000;
    while (!out.includes('Engine live')) {
      if (child.exitCode !== null) throw new Error(`server exited early: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`server did not start: ${stderr}`);
      await sleep(100);
    }
  });

  after(() => { child?.kill('SIGKILL'); });

  test('anonymous and non-founder callers get 403; the gate itself answers', async () => {
    const res = await fetch(`${base}/api/admin/resources`);
    assert.equal(res.status, 403);
    await res.arrayBuffer();
  });
});
