/**
 * Smart Free-Access Resource Admission (Hybrid Zero-Cost Architecture).
 *
 * Separates 6 independent resource pools so local browser-side rendering and
 * clip discovery never consume cloud render/export allowances, and bonus cloud
 * exports are only granted when real remaining capacity is healthy (< 70%).
 */

export const FREE_ACCESS_OFFER = Object.freeze({
  discovery: 'unlimited',
  browserRender: 'unlimited',
  guaranteedCloudExportsPerMonth: 6,
  maxBonusCloudExportsWhenHealthy: 4,
  bonusHealthThresholdPct: 70,
  cloudFallbackHardStopPct: 85,
});

export function evaluateFreeAccess({
  renderPct = 0,
  freestyleAcqPct = 0,
  freestyleRenderPct = 0,
  userCloudExportsThisMonth = 0,
  isPaidUser = false,
} = {}) {
  const maxBottleneckPct = Math.max(
    Number(renderPct) || 0,
    Number(freestyleAcqPct) || 0,
    Number(freestyleRenderPct) || 0,
  );
  const cloudPaused = maxBottleneckPct >= FREE_ACCESS_OFFER.cloudFallbackHardStopPct;
  const bonusEligible = maxBottleneckPct < FREE_ACCESS_OFFER.bonusHealthThresholdPct;

  const guaranteedRemaining = Math.max(0, FREE_ACCESS_OFFER.guaranteedCloudExportsPerMonth - userCloudExportsThisMonth);
  const totalCapForUser = FREE_ACCESS_OFFER.guaranteedCloudExportsPerMonth
    + (bonusEligible ? FREE_ACCESS_OFFER.maxBonusCloudExportsWhenHealthy : 0);
  const userRemaining = isPaidUser ? Infinity : Math.max(0, totalCapForUser - userCloudExportsThisMonth);

  return {
    pools: {
      discovery: { allowed: true, limit: 'unlimited' },
      transcription: { allowed: !cloudPaused, bottleneckPct: renderPct },
      browserRender: { allowed: true, limit: 'unlimited', serverVideoBytes: 0 },
      cloudRender: {
        allowed: !cloudPaused && (isPaidUser || userRemaining > 0),
        guaranteedPerMonth: FREE_ACCESS_OFFER.guaranteedCloudExportsPerMonth,
        bonusActive: bonusEligible,
        bonusAllowance: bonusEligible ? FREE_ACCESS_OFFER.maxBonusCloudExportsWhenHealthy : 0,
        userRemaining: isPaidUser ? null : userRemaining,
        guaranteedRemaining: isPaidUser ? null : guaranteedRemaining,
        pausedReason: cloudPaused ? `Shared capacity at ${maxBottleneckPct.toFixed(1)}% (>=${FREE_ACCESS_OFFER.cloudFallbackHardStopPct}%)` : null,
      },
      previewBandwidth: { allowed: renderPct < 95, renderPct },
      exportBandwidth: { allowed: renderPct < 95, renderPct },
    },
    bottleneckPct: maxBottleneckPct,
  };
}
