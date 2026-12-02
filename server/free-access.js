/**
 * Transparent Capacity-Aware Free-Access Resource Admission.
 *
 * Separates 6 independent resource pools and never promises a fixed cloud-export
 * count that shared ₹0 capacity cannot sustain. Under 100 MAU on Render's
 * 5 GB/mo outbound cap, all-cloud URL clipping sustains ~2-3 cloud exports/user/mo
 * (~270 total) without direct Freestyle delivery, or up to ~6/user/mo when
 * direct Freestyle delivery + browser-assisted segment rendering are active.
 */

export const FREE_ACCESS_OFFER = Object.freeze({
  discovery: 'unlimited',
  browserRenderLocal: 'unlimited',
  baseCloudExportsPerMonth: 2,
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

  const baseRemaining = Math.max(0, FREE_ACCESS_OFFER.baseCloudExportsPerMonth - userCloudExportsThisMonth);
  const totalCapForUser = FREE_ACCESS_OFFER.baseCloudExportsPerMonth
    + (bonusEligible ? FREE_ACCESS_OFFER.maxBonusCloudExportsWhenHealthy : 0);
  const userRemaining = isPaidUser ? Infinity : Math.max(0, totalCapForUser - userCloudExportsThisMonth);

  return {
    pools: {
      discovery: { allowed: true, limit: 'unlimited' },
      transcription: { allowed: !cloudPaused, bottleneckPct: renderPct },
      browserRender: {
        allowed: true,
        localUploads: 'unlimited',
        urlSegments: !cloudPaused,
        note: 'URL-acquired segments still count against acquisition/delivery transfer.',
      },
      cloudRender: {
        allowed: !cloudPaused && (isPaidUser || userRemaining > 0),
        basePerMonth: FREE_ACCESS_OFFER.baseCloudExportsPerMonth,
        bonusActive: bonusEligible,
        bonusAllowance: bonusEligible ? FREE_ACCESS_OFFER.maxBonusCloudExportsWhenHealthy : 0,
        userRemaining: isPaidUser ? null : userRemaining,
        baseRemaining: isPaidUser ? null : baseRemaining,
        pausedReason: cloudPaused ? `Shared capacity at ${maxBottleneckPct.toFixed(1)}% (>=${FREE_ACCESS_OFFER.cloudFallbackHardStopPct}%)` : null,
      },
      previewBandwidth: { allowed: renderPct < 95, renderPct },
      exportBandwidth: { allowed: renderPct < 95, renderPct },
    },
    bottleneckPct: maxBottleneckPct,
  };
}
