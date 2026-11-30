// Camera Director (smart-framing prototype, 2026-11-30).
//
// Evolves the single-speaker face-follow into a virtual camera director:
// multi-person tracking with persistent IDs, relevance filtering (background
// people are NOT tracked), a hysteresis state machine over framing modes
// (single / group / wide), and a smoothed, velocity/acceleration-limited
// camera path rendered as ONE zoompan filtergraph.
//
// Input is camera_worker.py output:
//   { width, height, fps, samples: [{ t, faces: [{x,y,w,h,cx,cy,score,lm}], cut, diff }] }
// in source pixels. Pure functions only — no I/O — so the whole pipeline is
// unit-testable on synthetic detection sequences.
//
// HONEST LIMITS (see REPORT.md):
// - "Active speaker" is a PROXY: lip-motion energy derived from YuNet mouth
//   landmarks plus face-size stability. There is no diarization and no audio
//   analysis in this module. When the proxy is ambiguous the larger, more
//   persistent face wins.
// - Scenario E (subjects too far apart for one 9:16 window): the director
//   either takes the honest full-width wide composition (letterboxed, never
//   distorted) or stays on the active speaker and raises `duoSuggested` so
//   the caller MAY offer the opt-in podcast-duo split. It never pretends
//   both subjects fit when the geometry says they do not.

// ---------------------------------------------------------------------------
// Small numeric helpers
// ---------------------------------------------------------------------------

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const even = n => Math.max(2, Math.round(n / 2) * 2);

function median(values) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function medianAbsoluteDeviation(values) {
  const med = median(values);
  return median(values.map(v => Math.abs(v - med)));
}

// Lip-motion proxy input: how far the mouth has dropped open relative to the
// nose, normalised by face height. Speaking and laughing move this value;
// a still listener holds it roughly constant. Null when landmarks are absent
// (Haar fallback) — callers must treat the proxy as unavailable then.
export function mouthOpenRatio(face) {
  const lm = face?.lm;
  if (!Array.isArray(lm) || lm.length < 10 || !(face.h > 0)) return null;
  const noseY = lm[5];
  const mouthMidY = (lm[7] + lm[9]) / 2;
  return (mouthMidY - noseY) / face.h;
}

// ---------------------------------------------------------------------------
// 1) Tracking — persistent IDs via greedy centroid/IoU association
// ---------------------------------------------------------------------------

function iou(a, b) {
  const x0 = Math.max(a.cx - a.w / 2, b.cx - b.w / 2);
  const x1 = Math.min(a.cx + a.w / 2, b.cx + b.w / 2);
  const y0 = Math.max(a.cy - a.h / 2, b.cy - b.h / 2);
  const y1 = Math.min(a.cy + a.h / 2, b.cy + b.h / 2);
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

// Merge track fragments separated by a short detection dropout (a profile
// turn, a motion-blurred second, a masked face the detector briefly lost).
// Conservative gates: gap <= stitchSec, endpoints close relative to face
// size, and comparable face sizes. NOTE: these are FRAMING identities, not
// person identities — in an interview edited as alternating close-ups the
// two speakers can merge into one track, which is framing-neutral (they are
// never co-present in those shots, and single mode follows whoever is on
// screen) but must never be sold as person re-identification.
export function stitchTracks(tracks, options = {}) {
  const stitchSec = options.stitchSec ?? 2.0;
  const list = tracks.slice().sort((a, b) => a.points[0].t - b.points[0].t);
  let merged = true;
  while (merged) {
    merged = false;
    outer:
    for (let i = 0; i < list.length; i++) {
      for (let j = 0; j < list.length; j++) {
        if (i === j) continue;
        const a = list[i], b = list[j];
        const aLast = a.points[a.points.length - 1];
        const bFirst = b.points[0];
        const gap = bFirst.t - aLast.t;
        if (gap <= 0 || gap > stitchSec) continue;
        const medA = median(a.points.map(p => p.w));
        const medB = median(b.points.map(p => p.w));
        const ratio = medB / Math.max(1, medA);
        if (ratio < 0.65 || ratio > 1.55) continue;
        const dist = Math.hypot(bFirst.cx - aLast.cx, bFirst.cy - aLast.cy);
        if (dist > 0.5 * Math.min(medA, medB) + 30) continue;
        a.points = a.points.concat(b.points).sort((x, y) => x.t - y.t);
        a.last = a.points[a.points.length - 1];
        list.splice(j, 1);
        merged = true;
        break outer;
      }
    }
  }
  return list;
}

// Associate detections across samples into tracks. A track coasts through
// gaps up to coastSec (scenario G: brief occlusion must not kill identity);
// the planner interpolates its box across short gaps.
export function trackFaces(samples, options = {}) {
  const coastSec = options.coastSec ?? 1.2;
  const list = (Array.isArray(samples) ? samples : []).slice().sort((a, b) => a.t - b.t);
  const tracks = [];
  let open = [];
  let nextId = 1;
  for (const sample of list) {
    const dets = (sample.faces || []).filter(f => f.w > 0 && f.h > 0);
    const pairs = [];
    for (const track of open) {
      for (let d = 0; d < dets.length; d++) {
        const det = dets[d];
        const dist = Math.hypot(det.cx - track.last.cx, det.cy - track.last.cy);
        const cost = dist / Math.max(track.last.w, det.w, 1);
        if (cost <= 0.9 || iou(track.last, det) >= 0.2) pairs.push({ cost, track, d });
      }
    }
    pairs.sort((a, b) => a.cost - b.cost);
    const usedTracks = new Set();
    const usedDets = new Set();
    for (const { track, d } of pairs) {
      if (usedTracks.has(track) || usedDets.has(d)) continue;
      usedTracks.add(track);
      usedDets.add(d);
      const det = dets[d];
      track.points.push({ t: sample.t, cx: det.cx, cy: det.cy, w: det.w, h: det.h, mouth: mouthOpenRatio(det) });
      track.last = { t: sample.t, cx: det.cx, cy: det.cy, w: det.w, h: det.h };
    }
    for (let d = 0; d < dets.length; d++) {
      if (usedDets.has(d)) continue;
      const det = dets[d];
      const track = {
        id: nextId++,
        points: [{ t: sample.t, cx: det.cx, cy: det.cy, w: det.w, h: det.h, mouth: mouthOpenRatio(det) }],
        last: { t: sample.t, cx: det.cx, cy: det.cy, w: det.w, h: det.h },
      };
      tracks.push(track);
      open.push(track);
    }
    open = open.filter(track => sample.t - track.last.t <= coastSec);
  }
  return stitchTracks(tracks, options);
}

// Interpolated box of a track at time t (linear between observed points,
// held at the edges, coasted across gaps up to coastSec). Null when the
// track is not present at t.
export function trackBoxAt(track, t, coastSec = 1.2) {
  const pts = track.points;
  if (!pts.length || t < pts[0].t - 1e-6 || t > pts[pts.length - 1].t + coastSec) return null;
  if (t <= pts[0].t) return { ...pts[0] };
  for (let i = 1; i < pts.length; i++) {
    if (t <= pts[i].t) {
      const a = pts[i - 1], b = pts[i];
      const span = Math.max(1e-6, b.t - a.t);
      const f = clamp((t - a.t) / span, 0, 1);
      return {
        t,
        cx: a.cx + (b.cx - a.cx) * f,
        cy: a.cy + (b.cy - a.cy) * f,
        w: a.w + (b.w - a.w) * f,
        h: a.h + (b.h - a.h) * f,
        mouth: a.mouth == null || b.mouth == null ? (a.mouth ?? b.mouth) : a.mouth + (b.mouth - a.mouth) * f,
        coasted: span > 0.45, // gap longer than ~1.5 samples = interpolation, not observation
      };
    }
  }
  const last = pts[pts.length - 1];
  return { ...last, t, coasted: true };
}

// Lip-motion activity of a track around time t: mean absolute deviation of
// the mouth-open ratio over the trailing window, from OBSERVED points only.
// Deviation-from-mean is used instead of a per-second derivative because at
// a ~0.3s sampling step, speech-rate mouth motion aliases badly in a
// derivative (measured: the same synthetic signal read 0.44–0.70 depending
// on phase), while the deviation is phase-stable (≈0.64 x amplitude for a
// sinusoid). This is the active-speaker PROXY (no audio, no diarization).
export function trackActivityAt(track, t, windowSec = 1.5) {
  const pts = track.points.filter(p => p.t > t - windowSec && p.t <= t + 1e-6 && p.mouth != null);
  if (pts.length < 3) return 0;
  const mean = pts.reduce((s, p) => s + p.mouth, 0) / pts.length;
  return pts.reduce((s, p) => s + Math.abs(p.mouth - mean), 0) / pts.length;
}

// ---------------------------------------------------------------------------
// 2) Relevance — who deserves to be framed (background people do not)
// ---------------------------------------------------------------------------
// Gates reuse the podcast-duo lesson (position stability + size), extended
// for moving-camera footage: a LARGE track is relevant even when it roams
// (the vlogger holding the camera), while a small track must also be stable
// and persistent (a seated second speaker) — small + roaming + transient is
// a background shopper and is rejected.
export function assessTracks(tracks, samples, options = {}) {
  const totalSamples = Math.max(1, (samples || []).length);
  const maxMedianW = Math.max(1, ...tracks.map(tr => median(tr.points.map(p => p.w))));
  return tracks.map(track => {
    const pts = track.points;
    const medianW = median(pts.map(p => p.w));
    const sizeRatio = medianW / maxMedianW;
    const span = pts.length ? pts[pts.length - 1].t - pts[0].t : 0;
    const inSpan = (samples || []).filter(s => s.t >= pts[0].t - 1e-6 && s.t <= pts[pts.length - 1].t + 1e-6).length;
    const presence = pts.length / Math.max(1, inSpan);
    const madCx = medianAbsoluteDeviation(pts.map(p => p.cx));
    const madCy = medianAbsoluteDeviation(pts.map(p => p.cy));
    const stable = medianW > 0 && madCx <= medianW * 1.0 && madCy <= medianW * 1.0;
    const isLargest = sizeRatio >= 0.999;
    const relevant =
      pts.length >= (options.minHits ?? 4) &&
      span >= (options.minSpanSec ?? 1.0) &&
      presence >= (options.minPresence ?? 0.35) &&
      (isLargest || sizeRatio >= 0.5 || (sizeRatio >= 0.3 && stable));
    return {
      id: track.id, track, points: pts.length, span, presence,
      medianW, sizeRatio, stable, relevant,
      medianCx: median(pts.map(p => p.cx)),
    };
  }).sort((a, b) => a.medianCx - b.medianCx);
}

// ---------------------------------------------------------------------------
// 3) Smoothing — exponential vs constant-velocity Kalman, measured, not vibes
// ---------------------------------------------------------------------------

function clampVelocityAccel(path, { maxVel, maxAccel }) {
  // path: [{t, v, cut}] for one channel. Enforce |v'| <= maxVel then
  // |v''| <= maxAccel with forward passes (causal — matches a live-capable
  // design). A scene cut starts a new run: the path may JUMP at a real edit,
  // it just may not glide or accelerate across one.
  const out = path.map(p => ({ ...p }));
  for (let i = 1; i < out.length; i++) {
    if (out[i].cut) continue;
    const dt = Math.max(0.02, out[i].t - out[i - 1].t);
    const dv = out[i].v - out[i - 1].v;
    const maxDv = maxVel * dt;
    if (Math.abs(dv) > maxDv) out[i].v = out[i - 1].v + Math.sign(dv) * maxDv;
  }
  let prevVel = 0;
  for (let i = 1; i < out.length; i++) {
    if (out[i].cut) { prevVel = 0; continue; }
    const dt = Math.max(0.02, out[i].t - out[i - 1].t);
    let vel = (out[i].v - out[i - 1].v) / dt;
    const maxDv = maxAccel * dt;
    if (Math.abs(vel - prevVel) > maxDv) {
      vel = prevVel + Math.sign(vel - prevVel) * maxDv;
      out[i].v = out[i - 1].v + vel * dt;
    }
    prevVel = vel;
  }
  return out;
}

export function emaSmoothPath(targets, options = {}) {
  const tau = options.tau ?? 0.45;
  const out = [];
  let state = null;
  for (const p of targets) {
    if (state === null || p.cut) {
      state = { cx: p.cx, cy: p.cy, cropW: p.cropW };
    } else {
      const dt = Math.max(0.02, p.t - out[out.length - 1].t);
      const a = 1 - Math.exp(-dt / tau);
      state = {
        cx: state.cx + (p.cx - state.cx) * a,
        cy: state.cy + (p.cy - state.cy) * a,
        cropW: state.cropW + (p.cropW - state.cropW) * (1 - Math.exp(-dt / (options.tauZoom ?? 0.6))),
      };
    }
    out.push({ t: p.t, mode: p.mode, cut: p.cut, activeId: p.activeId, ...state });
  }
  return applyPathLimits(out, options);
}

function kalmanChannel(targets, key, { q, r, cutKey = 'cut' }) {
  // Constant-velocity Kalman filter over one channel.
  const out = new Array(targets.length);
  let x = null, v = 0, p00 = 1, p01 = 0, p11 = 1;
  for (let i = 0; i < targets.length; i++) {
    const p = targets[i];
    const z = p[key];
    if (x === null || p[cutKey]) {
      x = z; v = 0; p00 = r; p01 = 0; p11 = r * 4;
      out[i] = x;
      continue;
    }
    const dt = Math.max(0.02, p.t - targets[i - 1].t);
    // Predict
    x = x + v * dt;
    const np00 = p00 + 2 * dt * p01 + dt * dt * p11 + q * dt ** 4 / 4;
    const np01 = p01 + dt * p11 + q * dt ** 3 / 2;
    const np11 = p11 + q * dt * dt;
    p00 = np00; p01 = np01; p11 = np11;
    // Update
    const s = p00 + r;
    const k0 = p00 / s, k1 = p01 / s;
    const innov = z - x;
    x = x + k0 * innov;
    v = v + k1 * innov;
    const up00 = (1 - k0) * p00, up01 = (1 - k0) * p01, up11 = p11 - k1 * p00;
    p00 = up00; p01 = up01; p11 = up11;
    out[i] = x;
  }
  return out;
}

export function kalmanSmoothPath(targets, options = {}) {
  const scale = options.scale ?? 1000;
  const cxSeries = kalmanChannel(targets, 'cx', { q: options.qCx ?? (scale * 0.55) ** 2, r: (scale * 0.018) ** 2 });
  const cySeries = kalmanChannel(targets, 'cy', { q: options.qCy ?? (scale * 0.4) ** 2, r: (scale * 0.018) ** 2 });
  const wSeries = kalmanChannel(targets, 'cropW', { q: options.qW ?? (scale * 0.35) ** 2, r: (scale * 0.012) ** 2 });
  const out = targets.map((p, i) => ({ t: p.t, mode: p.mode, cut: p.cut, activeId: p.activeId, cx: cxSeries[i], cy: cySeries[i], cropW: wSeries[i] }));
  return applyPathLimits(out, options);
}

function applyPathLimits(path, options = {}) {
  const width = options.width ?? 1280;
  const limits = { maxVel: width * 0.5, maxAccel: width * 2.4 };
  const zoomLimits = { maxVel: width * 0.4, maxAccel: width * 1.6 };
  const cx = clampVelocityAccel(path.map(p => ({ t: p.t, v: p.cx, cut: p.cut })), limits);
  const cy = clampVelocityAccel(path.map(p => ({ t: p.t, v: p.cy, cut: p.cut })), limits);
  const cw = clampVelocityAccel(path.map(p => ({ t: p.t, v: p.cropW, cut: p.cut })), zoomLimits);
  // A scene cut re-anchors the path: smoothing must not glide across a cut.
  return path.map((p, i) => (p.cut
    ? { ...p }
    : { ...p, cx: cx[i].v, cy: cy[i].v, cropW: cw[i].v }));
}

// Path quality metrics shared by the smoother comparison and plan scoring.
// jitter = mean |acceleration| of the crop centre (px/s^2, lower = steadier);
// lag = mean distance between the smoothed path and the committed target.
export function pathMetrics(path, targets) {
  let accelSum = 0, accelN = 0, lagSum = 0;
  for (let i = 1; i < path.length - 1; i++) {
    const dt1 = Math.max(0.02, path[i].t - path[i - 1].t);
    const dt2 = Math.max(0.02, path[i + 1].t - path[i].t);
    const v1 = (path[i].cx - path[i - 1].cx) / dt1;
    const v2 = (path[i + 1].cx - path[i].cx) / dt2;
    if (!path[i].cut && !path[i + 1].cut) { accelSum += Math.abs(v2 - v1) / ((dt1 + dt2) / 2); accelN++; }
  }
  for (let i = 0; i < path.length; i++) lagSum += Math.abs(path[i].cx - targets[i].cx);
  return {
    jitter: accelN ? accelSum / accelN : 0,
    lag: path.length ? lagSum / path.length : 0,
  };
}

export function compareSmoothers(targets, options = {}) {
  const ema = emaSmoothPath(targets, options);
  const kalman = kalmanSmoothPath(targets, options);
  const emaM = pathMetrics(ema, targets);
  const kalmanM = pathMetrics(kalman, targets);
  const width = options.width ?? 1280;
  const score = m => m.jitter / width + 2.0 * (m.lag / width);
  const winner = score(kalmanM) <= score(emaM) ? 'kalman' : 'ema';
  return { ema: { path: ema, ...emaM }, kalman: { path: kalman, ...kalmanM }, winner };
}

// ---------------------------------------------------------------------------
// 4) The director — state machine over framing modes
// ---------------------------------------------------------------------------

export const DIRECTOR_DEFAULTS = {
  groupEnterSec: 0.8,     // 2nd subject must persist this long before zoom-out
  groupExitSec: 4.0,      // ...and be gone this long before zoom-in (scenario C)
  minShotSec: 2.2,        // minimum time between mode changes (scenario F)
  speakerSwitchSec: 1.2,  // challenger must dominate this long to steal focus
  speakerSwitchMargin: 1.35,
  reactionHoldSec: 2.0,   // both-active => keep both framed (scenario D)
  reactionActivity: 0.055, // mouth-deviation proxy threshold for "reacting" (≈ laugh amplitude)
  groupShrinkHoldSec: 2.5, // group/wide crop width: widen instantly, shrink only after the narrower union persists this long (anti-breathing)
  groupMarginFaces: 0.55, // union margin, in face widths per side
  wideMarginFaces: 0.25,
  singleMinZoom: 0.85,    // tightest single-speaker crop, x base 9:16 width
  coastSec: 1.2,
};

function unionOf(boxes, marginFaces) {
  let left = Infinity, right = -Infinity, cySum = 0;
  for (const b of boxes) {
    left = Math.min(left, b.cx - b.w / 2 - marginFaces * b.w);
    right = Math.max(right, b.cx + b.w / 2 + marginFaces * b.w);
    cySum += b.cy;
  }
  return { left, right, needed: right - left, cx: (left + right) / 2, cy: cySum / boxes.length };
}

export function planFraming(analysis, options = {}) {
  const opts = { ...DIRECTOR_DEFAULTS, ...options };
  const { width, height } = analysis || {};
  const samples = (analysis?.samples || []).slice().sort((a, b) => a.t - b.t);
  if (!width || !height || samples.length < 4) {
    return { fallback: true, reason: 'insufficient analysis', keyframes: [] };
  }
  const baseW = even(height * 9 / 16);
  const tracks = trackFaces(samples, { coastSec: opts.coastSec });
  const assessed = assessTracks(tracks, samples, opts);
  const relevant = assessed.filter(a => a.relevant);
  const covered = samples.filter(s => relevant.some(a => trackBoxAt(a.track, s.t, opts.coastSec))).length;
  const coverage = covered / samples.length;
  if (!relevant.length || coverage < 0.3) {
    return {
      fallback: true, reason: 'no confident relevant subject',
      tracks: assessed.map(stripTrack), coverage, keyframes: [],
    };
  }
  const byId = new Map(relevant.map(a => [a.id, a]));

  // --- Raw desired framing per sample -------------------------------------
  const raw = [];
  let duoSuggested = false;
  let lastDesired = null;
  let lastCropWTarget = null;
  let lastRawMode = null;
  for (const sample of samples) {
    const present = [];
    for (const a of relevant) {
      const box = trackBoxAt(a.track, sample.t, opts.coastSec);
      if (box) present.push({ a, box, activity: trackActivityAt(a.track, sample.t) });
    }
    if (!present.length) {
      raw.push(lastDesired
        ? { ...lastDesired, t: sample.t, cut: sample.cut, held: true }
        : { t: sample.t, mode: 'single', cx: width / 2, cy: height / 2, cropW: baseW, cut: sample.cut, activeId: null });
      continue;
    }
    present.sort((x, y) => y.activity - x.activity || y.box.w - x.box.w);
    const active = present[0];
    let desired;
    const bothActive = present.length >= 2 && present[1].activity >= opts.reactionActivity && active.activity >= opts.reactionActivity * 0.7;
    if (present.length >= 2) {
      const boxes = present.slice(0, 3).map(p => p.box);
      const union = unionOf(boxes, opts.groupMarginFaces);
      if (union.needed <= baseW * 1.02) {
        desired = { mode: 'group', cx: union.cx, cy: union.cy, cropW: baseW };
      } else if (union.needed <= width) {
        desired = { mode: 'group', cx: union.cx, cy: union.cy, cropW: Math.min(width, union.needed * 1.1) };
      } else {
        const tight = unionOf(boxes, opts.wideMarginFaces);
        if (tight.needed <= width) {
          desired = { mode: 'wide', cx: tight.cx, cy: tight.cy, cropW: Math.min(width, tight.needed * 1.05) };
        } else {
          // Scenario E, honest branch: both cannot fit one vertical window.
          duoSuggested = true;
          desired = { mode: 'single', cx: active.box.cx, cy: active.box.cy, cropW: singleCropW(active.box, baseW, opts), tooWide: true };
        }
      }
    } else {
      desired = { mode: 'single', cx: active.box.cx, cy: active.box.cy, cropW: singleCropW(active.box, baseW, opts) };
    }
    // Zoom deadband: within one mode, ignore crop-width target wobble below
    // 2.5% of frame width. A two-shot's union "breathes" as heads move; the
    // camera must not breathe with it (measured on the synthetic two-shot:
    // 22.6 zoom reversals/min before this gate).
    if (lastRawMode === desired.mode && lastCropWTarget !== null
        && Math.abs(desired.cropW - lastCropWTarget) < width * 0.035) {
      desired.cropW = lastCropWTarget;
    } else {
      lastCropWTarget = desired.cropW;
      lastRawMode = desired.mode;
    }
    desired.t = sample.t;
    desired.cut = sample.cut;
    desired.activeId = active.a.id;
    desired.presentIds = present.map(p => p.a.id);
    desired.bothActive = bothActive;
    raw.push(desired);
    lastDesired = desired;
  }

  // --- Hysteresis state machine -------------------------------------------
  const committed = [];
  let mode = raw[0].mode;
  let activeId = raw[0].activeId;
  let lastChangeT = -Infinity;
  let groupRawSince = null;   // raw has wanted group since…
  let singleRawSince = null;  // raw has wanted single since…
  let challengerSince = null; // a challenger speaker has dominated since…
  let reactionUntil = -Infinity;
  let heldGroupW = null;      // committed group/wide crop width (anti-breathing hold)
  let shrinkSince = null;     // a narrower group union has persisted since…
  let shrinkWindowMax = 0;    // widest target seen during the shrink hold
  for (const r of raw) {
    if (r.bothActive && (r.mode === 'group' || r.mode === 'wide')) reactionUntil = Math.max(reactionUntil, r.t + opts.reactionHoldSec);
    const inReaction = r.t < reactionUntil;
    if (r.mode === 'group' || r.mode === 'wide') { groupRawSince ??= r.t; } else groupRawSince = null;
    if (r.mode === 'single') { singleRawSince ??= r.t; } else singleRawSince = null;

    let wantMode = mode;
    if (r.cut) {
      wantMode = r.mode; // a real edit re-frames immediately; smoothing snaps too
    } else if (mode === 'single' && (r.mode === 'group' || r.mode === 'wide')) {
      if (groupRawSince !== null && r.t - groupRawSince >= opts.groupEnterSec && r.t - lastChangeT >= opts.minShotSec) wantMode = r.mode;
    } else if (mode !== 'single' && r.mode === 'single') {
      if (!inReaction && singleRawSince !== null && r.t - singleRawSince >= opts.groupExitSec && r.t - lastChangeT >= opts.minShotSec) wantMode = 'single';
    } else if ((mode === 'group' && r.mode === 'wide') || (mode === 'wide' && r.mode === 'group')) {
      if (r.t - lastChangeT >= opts.minShotSec) wantMode = r.mode;
    }
    if (wantMode !== mode) { mode = wantMode; lastChangeT = r.t; }

    // Active-speaker hysteresis inside single mode (scenarios C/F): a
    // challenger must dominate the lip-motion proxy by the margin for the
    // full switch window before focus moves.
    if (mode === 'single' && r.presentIds?.length) {
      if (r.activeId !== activeId) {
        const incumbent = r.presentIds.includes(activeId)
          ? trackActivityAt(byId.get(activeId)?.track, r.t) : 0;
        const challenger = trackActivityAt(byId.get(r.activeId)?.track, r.t);
        if (!r.presentIds.includes(activeId) || challenger >= Math.max(0.02, incumbent * opts.speakerSwitchMargin)) {
          challengerSince ??= r.t;
          if (r.cut || r.t - challengerSince >= opts.speakerSwitchSec) activeId = r.activeId;
        } else challengerSince = null;
      } else challengerSince = null;
    } else if (r.activeId != null) {
      activeId = r.activeId;
    }

    // Committed target for the committed mode: recompute geometry from the
    // raw desired of THIS sample when modes agree; when hysteresis holds a
    // mode the raw no longer wants, hold the last committed geometry for
    // that mode (group) or follow the committed speaker (single).
    let target;
    if (mode === r.mode) {
      target = { cx: r.cx, cy: r.cy, cropW: r.cropW };
    } else if (mode === 'group' || mode === 'wide') {
      // Holding the group frame while hysteresis runs: keep the group
      // crop width, but shift the window the minimum amount needed so any
      // still-present subject stays inside it (people move in their chairs;
      // an empty chair may stay framed, a live face may not be clipped).
      const prev = committed[committed.length - 1];
      if (!prev) {
        target = { cx: r.cx, cy: r.cy, cropW: baseW };
      } else {
        let cx = prev.cx;
        const half = prev.cropW / 2;
        for (const id of r.presentIds || []) {
          const a = byId.get(id);
          const box = a ? trackBoxAt(a.track, r.t, opts.coastSec) : null;
          if (!box) continue;
          const needL = box.cx - box.w * 0.75, needR = box.cx + box.w * 0.75;
          if (needL < cx - half) cx = needL + half;
          if (needR > cx + half) cx = needR - half;
        }
        target = { cx: clamp(cx, half, Math.max(half, width - half)), cy: prev.cy, cropW: prev.cropW };
      }
    } else {
      // Holding single while raw wants group: follow the committed speaker.
      const a = byId.get(activeId);
      const box = a ? trackBoxAt(a.track, r.t, opts.coastSec) : null;
      target = box
        ? { cx: box.cx, cy: box.cy, cropW: singleCropW(box, baseW, opts) }
        : { cx: r.cx, cy: r.cy, cropW: baseW };
      // Entry pre-transition: while the group-entry hysteresis timer runs,
      // a human director is already opening up. Blend up to 75% toward the
      // group target so that when the mode commits, both subjects are
      // (nearly) framed — this is what keeps faces un-clipped mid-zoom.
      // (No symmetric pre-move on exit: exit hysteresis exists to NOT move.)
      if ((r.mode === 'group' || r.mode === 'wide') && groupRawSince !== null) {
        const blend = clamp((r.t - groupRawSince) / opts.groupEnterSec, 0, 1) * 0.75;
        target = {
          cx: target.cx + (r.cx - target.cx) * blend,
          cy: target.cy + (r.cy - target.cy) * blend,
          cropW: target.cropW + (r.cropW - target.cropW) * blend,
        };
      }
    }
    // Group/wide crop-width hysteresis (anti-breathing): in a static
    // two-shot the union target wobbles as heads turn (a turning head's
    // detected box width oscillates ~25%; measured on the genuine DTNS
    // panel: cropW 1074-1162px with 5 direction flips in 90s, and 12.1
    // flips/min on the matching synthetic). A professional camera holds
    // its width: widen the moment the union needs more room, but shrink
    // only after a narrower union has persisted groupShrinkHoldSec, and
    // then only to the widest target seen during that hold — never into
    // a face that bobbed back.
    if (mode === 'group' || mode === 'wide') {
      if (r.cut || heldGroupW === null) {
        heldGroupW = target.cropW; shrinkSince = null;
      } else if (target.cropW >= heldGroupW * 1.02) {
        heldGroupW = target.cropW; shrinkSince = null;
      } else if (target.cropW < heldGroupW * 0.92) {
        if (shrinkSince === null) { shrinkSince = r.t; shrinkWindowMax = target.cropW; }
        else {
          shrinkWindowMax = Math.max(shrinkWindowMax, target.cropW);
          if (r.t - shrinkSince >= opts.groupShrinkHoldSec) { heldGroupW = shrinkWindowMax; shrinkSince = null; }
        }
      } else shrinkSince = null;
      target = { ...target, cropW: heldGroupW };
    } else {
      heldGroupW = null; shrinkSince = null;
    }
    committed.push({ t: r.t, mode, cut: r.cut, activeId, ...target });
  }

  // --- Smoothing (measured choice) ----------------------------------------
  // Despike first: a 3-point median kills single-sample target spikes from
  // detector flicker (a face briefly re-detected at a graphic's edge) that
  // no smoother should chase. Cut points are anchors and stay untouched.
  const despiked = committed.map((p, i) => {
    if (p.cut || i === 0 || i === committed.length - 1) return p;
    const a = committed[i - 1], b = committed[i + 1];
    if (a.cut || b.cut) return p;
    return {
      ...p,
      cx: median([a.cx, p.cx, b.cx]),
      cy: median([a.cy, p.cy, b.cy]),
      cropW: median([a.cropW, p.cropW, b.cropW]),
    };
  });
  const comparison = compareSmoothers(despiked, { width, scale: width, tauZoom: 1.0 });
  const smoothed = comparison[comparison.winner].path;
  // Smoothing may lag or (Kalman) overshoot, but it must never invent a
  // zoom the director did not intend: clamp cropW to the committed range.
  const targetMinW = Math.min(...committed.map(p => p.cropW));
  const targetMaxW = Math.max(...committed.map(p => p.cropW));
  const keyframes = smoothed.map(p => ({
    t: round3(p.t), mode: p.mode, activeId: p.activeId, cut: p.cut,
    cx: round1(p.cx), cy: round1(p.cy), cropW: round1(clamp(p.cropW, targetMinW, targetMaxW)),
  }));

  const metrics = scorePlan({ keyframes, committed, samples, relevant, width, height, baseW, opts });
  return {
    fallback: false,
    width, height, baseW,
    tracks: assessed.map(stripTrack),
    relevantIds: relevant.map(a => a.id),
    coverage,
    duoSuggested,
    smoother: comparison.winner,
    smootherComparison: {
      ema: { jitter: comparison.ema.jitter, lag: comparison.ema.lag },
      kalman: { jitter: comparison.kalman.jitter, lag: comparison.kalman.lag },
    },
    keyframes,
    metrics,
  };
}

function singleCropW(box, baseW, opts) {
  // Gentle tighten on a large, close speaker; never tighter than
  // singleMinZoom x base, never looser than base.
  return clamp(box.w * 4.6, baseW * opts.singleMinZoom, baseW);
}

function stripTrack(a) {
  return {
    id: a.id, points: a.points, span: round1(a.span), presence: round3(a.presence),
    medianW: round1(a.medianW), sizeRatio: round3(a.sizeRatio), stable: a.stable, relevant: a.relevant,
  };
}

const round1 = v => Math.round(v * 10) / 10;
const round3 = v => Math.round(v * 1000) / 1000;

// ---------------------------------------------------------------------------
// 5) Scoring — did the camera actually keep the right people visible?
// ---------------------------------------------------------------------------

export function scorePlan({ keyframes, samples, relevant, width, height, baseW, opts }) {
  let intended = 0, visible = 0, clipped = 0, transitionClipped = 0;
  const clipTimes = [];
  let bystander = 0, bystanderVisible = 0;
  let lastModeChangeT = -Infinity;
  for (let i = 0; i < keyframes.length; i++) {
    const kf = keyframes[i];
    if (i > 0 && kf.mode !== keyframes[i - 1].mode) lastModeChangeT = kf.t;
    // A face partially entering/leaving DURING an intentional mode
    // transition (<=1s after the change) is reported separately from a
    // steady-state clipping failure — conflating them would either hide
    // real defects or penalise physically unavoidable transitions.
    const inTransition = kf.t - lastModeChangeT <= 1.0;
    const winX = clamp(kf.cx - kf.cropW / 2, 0, Math.max(0, width - kf.cropW));
    for (const a of relevant) {
      const box = trackBoxAt(a.track, kf.t, opts.coastSec);
      if (!box) continue;
      const isIntended = kf.mode !== 'single' || kf.activeId === a.id || !kf.activeId;
      const faceL = box.cx - box.w / 2, faceR = box.cx + box.w / 2;
      const fully = faceL >= winX - 1 && faceR <= winX + kf.cropW + 1;
      const partly = faceR > winX && faceL < winX + kf.cropW;
      if (isIntended) {
        intended++;
        if (fully) visible++;
        else if (partly) {
          if (inTransition) transitionClipped++;
          else { clipped++; if (clipTimes.length < 20) clipTimes.push(round3(kf.t)); }
        }
      } else {
        bystander++;
        if (fully) bystanderVisible++;
      }
    }
  }
  let zoomChanges = 0, stateChanges = 0, prevDir = 0;
  for (let i = 1; i < keyframes.length; i++) {
    const d = keyframes[i].cropW - keyframes[i - 1].cropW;
    const dir = Math.abs(d) < 4 ? 0 : Math.sign(d);
    if (dir !== 0 && prevDir !== 0 && dir !== prevDir) zoomChanges++;
    if (dir !== 0) prevDir = dir;
    if (keyframes[i].mode !== keyframes[i - 1].mode) stateChanges++;
  }
  const durationMin = Math.max(1 / 60, (keyframes[keyframes.length - 1].t - keyframes[0].t) / 60);
  const m = pathMetrics(keyframes.map(k => ({ ...k })), keyframes);
  return {
    intendedVisibilityPct: intended ? round1(100 * visible / intended) : 100,
    faceClippingEvents: clipped,
    faceClippingTimes: clipTimes,
    transitionClippingEvents: transitionClipped,
    intendedFaceSamples: intended,
    bystanderVisiblePct: bystander ? round1(100 * bystanderVisible / bystander) : null,
    jitterCx: round1(m.jitter),
    zoomReversalsPerMin: round1(zoomChanges / durationMin),
    stateChanges,
  };
}

// ---------------------------------------------------------------------------
// 6) Filtergraph — one zoompan over a 9:16-padded canvas
// ---------------------------------------------------------------------------
// ffmpeg's crop filter evaluates w/h ONCE at init (verified empirically on
// ffmpeg 8.1.2 — time-varying w expressions fail to configure), so dynamic
// zoom cannot be a single crop. zoompan evaluates z/x/y per output frame:
// the source is padded onto a 9:16 canvas (padY centres the picture), and a
// 9:16 window of variable size glides over it. At the tightest zoom the
// window is the classic full-height 9:16 crop; zoomed fully out it is the
// whole canvas — the honest letterboxed wide shot. Nothing is ever
// stretched: the window is always exactly 9:16.
//
// Keyframe expressions are piecewise-linear in u = on/fps, built as a
// BALANCED if-tree (the flat-nesting lesson from shot-mode expressions).

function simplifyKeyframes(keyframes, epsCx = 3, epsW = 3) {
  if (keyframes.length <= 2) return keyframes.slice();
  const keep = [keyframes[0]];
  for (let i = 1; i < keyframes.length - 1; i++) {
    const prev = keep[keep.length - 1];
    const next = keyframes[keyframes.length - 1];
    const p = keyframes[i];
    const span = Math.max(1e-6, next.t - prev.t);
    const f = (p.t - prev.t) / span;
    const cxLine = prev.cx + (next.cx - prev.cx) * f;
    const wLine = prev.cropW + (next.cropW - prev.cropW) * f;
    if (Math.abs(p.cx - cxLine) > epsCx || Math.abs(p.cropW - wLine) > epsW || p.mode !== prev.mode) keep.push(p);
  }
  keep.push(keyframes[keyframes.length - 1]);
  return keep;
}

function balancedExpr(points, u) {
  // points: [{t, v}] sorted; returns an ffmpeg expression evaluating the
  // piecewise-linear interpolation of v over time, where `u` is the caller's
  // time expression (e.g. "(on/30)"). Balanced if-tree: depth O(log n), so
  // long clips do not hit ffmpeg's expression nesting limits.
  function lerp(a, b) {
    const span = Math.max(0.02, b.t - a.t);
    return `(${a.v.toFixed(2)}+(${(b.v - a.v).toFixed(2)})*(${u}-${a.t.toFixed(2)})/${span.toFixed(2)})`;
  }
  function segment(first, last) {
    if (first === last) return points[first].v.toFixed(2);
    if (last === first + 1) return lerp(points[first], points[last]);
    const mid = Math.floor((first + last) / 2);
    return `if(lt(${u}\\,${points[mid].t.toFixed(3)})\\,${segment(first, mid)}\\,${segment(mid, last)})`;
  }
  return segment(0, points.length - 1);
}

export function buildDirectorGraph({ width, height, keyframes, fps = 30 }) {
  if (!width || !height || !keyframes?.length) return null;
  if (width < height * 0.6) return null; // portrait source: caller's fill path owns it
  // Cheap path: when the plan never actually zooms (constant full-height
  // 9:16 window, single mode throughout — the majority of real clips), the
  // existing per-frame crop-x expression does the same job with a simpler
  // graph (no canvas pad, no zoompan) and exact preview parity with the
  // current pipeline. Measured encode times for all three graph shapes on
  // 30s of 60fps NASA footage on this shared-CPU sandbox were the same
  // order (~80-90s, contention-dominated), so this is a simplicity choice,
  // not a speed claim. zoompan is reserved for plans that genuinely
  // change the window size.
  const baseW = even(height * 9 / 16);
  const ws = keyframes.map(k => k.cropW);
  if (Math.max(...ws) - Math.min(...ws) < width * 0.01 && Math.min(...ws) >= baseW - 4
      && keyframes.every(k => k.mode === 'single')) {
    const pts = simplifyKeyframes(keyframes).map(kf => ({
      t: kf.t, v: clamp(kf.cx - baseW / 2, 0, Math.max(0, width - baseW)),
    }));
    const xExpr = balancedExpr(pts, 't');
    return {
      graph: `crop=w=${baseW}:h=${height}:x='max(0\\,min(iw-${baseW}\\,${xExpr}))':y=0,scale=1080:1920:flags=lanczos,setsar=1`,
      complex: false,
      mode: 'camera director',
      graphKind: 'crop-path',
      keyframesUsed: pts.length,
      previewPath: pts.map(p => ({ t: p.t, percent: round1(clamp(100 * (p.v + baseW / 2) / width, 0, 100)) })),
      previewCenters: [pts[0] ? round1(clamp(100 * (pts[0].v + baseW / 2) / width, 0, 100)) : 50],
    };
  }
  const canvasW = even(width);
  const canvasH = even(canvasW * 16 / 9);
  const padY = even((canvasH - height) / 2);
  const simple = simplifyKeyframes(keyframes);
  const zs = [], xs = [], ys = [];
  for (const kf of simple) {
    const winW = clamp(kf.cropW, 16, canvasW);
    const winH = Math.min(canvasH, winW * 16 / 9);
    const winX = clamp(kf.cx - winW / 2, 0, canvasW - winW);
    const winY = clamp(kf.cy + padY - winH * 0.42, 0, canvasH - winH);
    zs.push({ t: kf.t, v: canvasW / winW });
    xs.push({ t: kf.t, v: winX });
    ys.push({ t: kf.t, v: winY });
  }
  const fpsStr = (Math.round(fps * 1000) / 1000).toString();
  // zoompan counts output frames in `on`; the time variable converts to seconds.
  const u = `(on/${fpsStr})`;
  const zExpr = balancedExpr(zs, u);
  const xExpr = balancedExpr(xs, u);
  const yExpr = balancedExpr(ys, u);
  const graph = `[0:v]pad=${canvasW}:${canvasH}:0:${padY}:black,zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=1:fps=${fpsStr}:s=1080x1920,setsar=1[v0]`;
  return {
    graph,
    complex: true,
    mode: 'camera director',
    graphKind: 'zoompan',
    canvas: { w: canvasW, h: canvasH, padY },
    keyframesUsed: simple.length,
    previewPath: simple.map(kf => ({ t: kf.t, percent: round1(clamp(100 * kf.cx / width, 0, 100)) })),
    previewCenters: [simple[0] ? round1(clamp(100 * simple[0].cx / width, 0, 100)) : 50],
  };
}
