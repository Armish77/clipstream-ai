// ─── Shared account-wide resource accounting (infra mission P3) ─────────────
// One coherent founder-visible view of every provider allowance the app
// can exhaust, rolled up from the meters that already exist:
//
//   - Render outbound      -> server/bandwidth.js (measured responses +
//                             recorded service egress, monthly budget)
//   - Freestyle transfer   -> the three worker ledgers that share ONE
//                             account allowance: acquisition (worker
//                             ledger, provider-basis bytes), render
//                             (worker ledger, settled transfer), live
//                             (budget ledger, worst-case reservations)
//   - Backblaze B2         -> not configured until the migration lands;
//                             reported as such, never silently zero.
//
// Honesty rules baked into the shape:
//   - Freestyle publishes NO usage counter, so `accountedBytes` is the
//     sum of our own ledgers — a brake, not a meter. The gap between the
//     operating envelope and the documented allowance is kept as
//     unallocated reserve for traffic no ledger can see (control
//     polling, OS, TLS, estimation error).
//   - Live bytes are up-front worst-case reservations, so the live
//     figure overstates true consumption by design.
//   - A worker that cannot be reached reports null with
//     accountingComplete=false; the rollup never fabricates a zero.
//
// Caps below are the owner-approved December upper limits. They are
// configuration, not claims about any provider's renewal day: every
// ledger period is an anchored window (see server/usage-ledger.js).

export const DECEMBER_CAPS = Object.freeze({
  liveBytes: 4_000_000_000,
  liveSeconds: 25_200,
  renderTransferBytes: 3_000_000_000,
  acquisitionBytes: 15_000_000_000,
  // Sum of the worker transfer caps; the operating envelope for the
  // shared Freestyle account. Documented allowance is 50 GB.
  freestyleEnvelopeBytes: 22_000_000_000,
});

export const FREESTYLE_DOCUMENTED = Object.freeze({
  transferBytes: 50_000_000_000,
  vcpuHours: 200,
  memGiBHours: 400,
});

const LADDER = [50, 70, 85, 95];
function ladderLevel(pct) {
  return LADDER.filter((t) => pct >= t).length;
}
function pctOf(used, total) {
  if (!total) return 0;
  return Math.round((used / total) * 10000) / 100;
}

export function buildResourceSummary(input = {}) {
  const {
    renderBandwidth = null,
    acquisitionApp = null,
    acquisitionWorker = null,
    renderWorker = null,
    liveLedger = null,
    liveCaps = { maxSeconds: DECEMBER_CAPS.liveSeconds, maxBytes: DECEMBER_CAPS.liveBytes },
    freestyleAllowanceBytes = FREESTYLE_DOCUMENTED.transferBytes,
    operatingEnvelopeBytes = DECEMBER_CAPS.freestyleEnvelopeBytes,
    now = new Date(),
  } = input;

  const alerts = [];
  const alert = (scope, pct, subject) => {
    const level = ladderLevel(pct);
    if (level > 0) alerts.push({ scope, level, pct, message: `${subject} is at ${pct}% of its budget.` });
  };

  // ── Render (control plane) ──
  let render = null;
  if (renderBandwidth) {
    render = {
      role: 'control plane (JSON API only by design)',
      allowanceBytes: renderBandwidth.budgetBytes,
      usedBytes: renderBandwidth.totalBytes,
      estimatedBytes: renderBandwidth.estimatedBytes,
      savedBytes: renderBandwidth.savedBytes,
      pct: renderBandwidth.pct,
      level: renderBandwidth.level,
      enforcement: renderBandwidth.enforcement,
      period: renderBandwidth.period,
      byClass: renderBandwidth.byClass,
    };
    alert('render', renderBandwidth.pct, 'Render outbound bandwidth');
  }

  // ── Freestyle workers ──
  // Acquisition: prefer the worker's own ledger (provider-basis,
  // reserve/settle). Fall back to the app-side budget, labelled as such.
  let acquisition = null;
  if (acquisitionWorker?.ledger) {
    const l = acquisitionWorker.ledger;
    acquisition = {
      source: 'worker-ledger',
      periodId: l.periodId,
      periodStart: l.periodStart,
      periodEnd: l.periodEnd,
      settledBytes: l.settledBytes,
      reservedBytes: l.reservedBytes,
      usedBytes: l.usedBytes,
      capBytes: l.capBytes,
      pct: pctOf(l.usedBytes, l.capBytes),
    };
  } else if (acquisitionApp) {
    acquisition = {
      source: 'app-budget',
      periodId: acquisitionApp.currentMonthKey,
      settledBytes: acquisitionApp.monthlyBytesUsed,
      reservedBytes: 0,
      usedBytes: acquisitionApp.monthlyBytesUsed,
      capBytes: acquisitionApp.maxMonthlyBytes,
      pct: pctOf(acquisitionApp.monthlyBytesUsed, acquisitionApp.maxMonthlyBytes),
    };
  }
  if (acquisition) alert('freestyle.acquisition', acquisition.pct, 'Acquisition transfer');

  let renderW = null;
  const rwLedger = renderWorker?.ledger;
  if (rwLedger?.totals) {
    renderW = {
      source: 'worker-ledger',
      periodId: rwLedger.period,
      periodStart: rwLedger.periodStart || null,
      periodEnd: rwLedger.periodEnd || null,
      transferBytes: rwLedger.totals.transferBytes || 0,
      cpuSeconds: rwLedger.totals.cpuSeconds || 0,
      memGiBSeconds: rwLedger.totals.memGiBSeconds || 0,
      jobs: rwLedger.totals.jobs || 0,
      usedBytes: rwLedger.totals.transferBytes || 0,
      capBytes: DECEMBER_CAPS.renderTransferBytes,
      pct: pctOf(rwLedger.totals.transferBytes || 0, DECEMBER_CAPS.renderTransferBytes),
    };
    alert('freestyle.render', renderW.pct, 'Render-worker transfer');
  }

  let live = null;
  if (liveLedger) {
    live = {
      source: 'budget-ledger (worst-case reservations)',
      periodId: liveLedger.period,
      seconds: liveLedger.seconds || 0,
      bytes: liveLedger.bytes || 0,
      usedBytes: liveLedger.bytes || 0,
      capBytes: liveCaps.maxBytes,
      capSeconds: liveCaps.maxSeconds,
      pct: pctOf(liveLedger.bytes || 0, liveCaps.maxBytes),
      secondsPct: pctOf(liveLedger.seconds || 0, liveCaps.maxSeconds),
    };
    alert('freestyle.live', live.pct, 'Live-session transfer (reserved)');
  }

  const workerFigures = [acquisition, renderW, live].filter(Boolean);
  const accountingComplete = Boolean(acquisition && renderW && live);
  const accountedBytes = workerFigures.reduce((a, w) => a + (w.usedBytes || 0), 0);
  const envelopePct = pctOf(accountedBytes, operatingEnvelopeBytes);
  const allowancePct = pctOf(accountedBytes, freestyleAllowanceBytes);
  alert('freestyle.envelope', envelopePct, 'Freestyle accounted transfer vs the operating envelope');

  return {
    generatedAt: now.toISOString(),
    caps: { ...DECEMBER_CAPS },
    providers: {
      render,
      freestyle: {
        role: 'workers (acquisition + render + live) on one shared account allowance',
        documentedAllowanceBytes: freestyleAllowanceBytes,
        operatingEnvelopeBytes,
        unallocatedReserveBytes: Math.max(0, freestyleAllowanceBytes - operatingEnvelopeBytes),
        accountedBytes,
        accountingComplete,
        envelopePct,
        allowancePct,
        workers: { acquisition, render: renderW, live },
        notes: [
          'Freestyle exposes no provider-side usage counter; accountedBytes sums our own worker ledgers and cannot see control polling, OS or TLS traffic — the unallocated reserve exists for exactly that blindness.',
          'Live bytes are worst-case reservations taken up front, not measured consumption; true live usage is lower.',
          'Acquisition bytes are provider-basis: a delivered source counts its download and its transfer to the app.',
        ],
      },
      b2: {
        configured: false,
        role: 'media storage + direct delivery (migration pending owner signup)',
        freeStorageBytes: 10_000_000_000,
        freeEgressRule: 'free up to 3x average monthly storage, then $0.01/GB',
        note: 'No B2 account exists yet; nothing is stored or delivered from B2 today.',
      },
    },
    alerts,
  };
}

// deps are synchronous status getters (the worker status getters are
// cached with background refresh by design), each may return null.
export function createResourceAccounting(deps = {}) {
  const safe = (fn) => { try { return fn?.() ?? null; } catch { return null; } };
  return {
    summary() {
      return buildResourceSummary({
        renderBandwidth: safe(deps.getRenderBandwidth),
        acquisitionApp: safe(deps.getAcquisitionApp),
        acquisitionWorker: safe(deps.getAcquisitionWorker),
        renderWorker: safe(deps.getRenderWorker),
        liveLedger: safe(deps.getLiveLedger),
        liveCaps: deps.liveCaps,
        freestyleAllowanceBytes: deps.freestyleAllowanceBytes,
        operatingEnvelopeBytes: deps.operatingEnvelopeBytes,
        now: deps.now ? deps.now() : new Date(),
      });
    },
  };
}
