/**
 * Pure clip-planning maths: how many clips a source can hold, and how to
 * turn available heat signals into a usable graph.
 *
 * Kept out of server/index.js so it can be unit-tested without booting the
 * HTTP server (index.js starts listening on import).
 */

/**
 * Longest clip the exporter accepts; also the minimum timeline a single clip
 * occupies when nothing may overlap.
 */
export const MAX_CLIP_SECONDS = 60;
export const MIN_CLIP_SECONDS = 15;
/** A clip shorter than this has no room for a hook plus a payoff. */
export const PREFERRED_CLIP_SECONDS = 30;

/**
 * How many clips a source of this length should produce.
 *
 * The rate is roughly one per six minutes, never fewer than three, never
 * more than ten. That floor of three is only honest when the timeline can
 * physically hold three non-overlapping clips: a 77-second source cannot
 * carry three 20-second moments, so asking for three made the picker return
 * one and look broken. The target is therefore capped by the number of
 * non-overlapping slots the duration actually has.
 */
export function targetClipCount(duration) {
  const seconds = Number(duration);
  if (!Number.isFinite(seconds) || seconds <= 0) return 1;
  const byRate = Math.max(3, Math.min(10, Math.round(seconds / 360)));
  const feasibleSlots = Math.max(1, Math.floor(seconds / PREFERRED_CLIP_SECONDS));
  return Math.max(1, Math.min(byRate, feasibleSlots));
}

/**
 * Start-to-start distance two picked windows must respect.
 *
 * A flat 30s guard made every window overlap on short sources (nothing can
 * be 30s apart inside a 77s video), so the second-best moment was thrown
 * away as a "clash". Scale the guard with the window length instead.
 */
export function minimumStartSeparation(clipLengthSec) {
  const len = Number(clipLengthSec);
  if (!Number.isFinite(len) || len <= 0) return 12;
  return Math.min(30, Math.max(12, len * 0.8));
}

/**
 * Weights for the multi-signal heat graph, renormalised over the signals
 * that actually exist for this source.
 *
 * The previous code always applied the full weighting, so a free-tier short
 * source (no loudness series, no chat replay) could only reach
 * 0.30 * 1.0 = 0.30 heat, under the 0.50 peak threshold, and the graph came
 * back empty. Signals that are missing must give their weight to the ones
 * that are present, not silently lower the ceiling.
 */
export function heatWeights({ hasChat = false, hasLoudness = false, hasSpeech = true } = {}) {
  if (hasChat && hasLoudness) return { loud: 0.45, chat: 0.35, speech: 0.20 };
  if (hasChat) return { loud: 0, chat: 0.60, speech: 0.40 };
  if (hasLoudness && hasSpeech) return { loud: 0.70, chat: 0, speech: 0.30 };
  if (hasLoudness) return { loud: 1, chat: 0, speech: 0 };
  if (hasSpeech) return { loud: 0, chat: 0, speech: 1 };
  return { loud: 0, chat: 0, speech: 0 };
}

/**
 * Heat value a bucket must reach to count as a peak.
 *
 * 0.50 for a normal multi-signal source (unchanged behaviour), but scaled
 * down when the achievable maximum is lower, so a sparse graph still marks
 * its strongest buckets instead of returning nothing.
 */
export function heatPeakThreshold(seriesMaxHeat) {
  const max = Number(seriesMaxHeat);
  if (!Number.isFinite(max) || max <= 0) return 0.5;
  return Math.max(0.15, Math.min(0.5, max * 0.6));
}
