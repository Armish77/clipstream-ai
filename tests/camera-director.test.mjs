// Camera Director unit tests — synthetic detection sequences only.
// Genuine-footage acceptance runs live in scripts/director-eval.mjs and
// REPORT.md; these tests pin the tracking / relevance / state-machine /
// smoothing behaviour deterministically.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  trackFaces, trackBoxAt, assessTracks, planFraming, buildDirectorGraph,
  emaSmoothPath, kalmanSmoothPath, compareSmoothers, pathMetrics, mouthOpenRatio,
} from '../server/camera-director.js';

const W = 1280, H = 720, BASE_W = 406; // even(720 * 9/16)

function face(cx, cy, w, h = w, open = 0) {
  const x = cx - w / 2, y = cy - h / 2;
  const lm = [
    x + w * 0.35, y + h * 0.4, x + w * 0.65, y + h * 0.4,
    cx, y + h * 0.55,
    x + w * 0.32, y + h * (0.72 + open), x + w * 0.68, y + h * (0.72 + open),
  ];
  return { x, y, w, h, cx, cy, score: 0.95, lm };
}

function makeSamples(duration, facesAt, { dt = 0.3, cuts = [] } = {}) {
  const out = [];
  for (let t = 0; t <= duration + 1e-9; t += dt) {
    const tt = Math.round(t * 1000) / 1000;
    out.push({ t: tt, faces: facesAt(tt), cut: cuts.some(c => Math.abs(c - tt) < dt / 2), diff: 0 });
  }
  return out;
}

const analysis = samples => ({ width: W, height: H, fps: 30, samples });
const speaking = amp => t => amp * Math.sin(t * 8.8); // mouth oscillation => lip-motion proxy energy
const still = () => 0;

test('mouthOpenRatio reads YuNet landmarks and tolerates their absence', () => {
  const f = face(500, 300, 160, 160, 0.06);
  assert.ok(Math.abs(mouthOpenRatio(f) - (0.17 + 0.06)) < 1e-9);
  assert.equal(mouthOpenRatio({ w: 100, h: 100, lm: null }), null);
  assert.equal(mouthOpenRatio({ w: 100, h: 100 }), null);
});

test('tracking keeps parallel-lane identities and coasts through a brief occlusion', () => {
  const samples = makeSamples(6, t => {
    const a = face(300 + t * 100, 240, 150);           // moves right, top lane
    const b = face(980 - t * 100, 470, 150);           // moves left, bottom lane
    if (t >= 3 && t < 3.9) return [b];                 // A occluded for 0.9s
    return [a, b];
  });
  const tracks = trackFaces(samples);
  assert.equal(tracks.length, 2);
  const topLane = tracks.find(tr => tr.points[0].cy < 300);
  const botLane = tracks.find(tr => tr.points[0].cy > 300);
  assert.ok(topLane.points.at(-1).cx > 800, 'top-lane track kept moving right (no ID swap)');
  assert.ok(botLane.points.at(-1).cx < 500, 'bottom-lane track kept moving left (no ID swap)');
  // Occlusion: same track resumes (no third track spawned), box interpolates.
  const box = trackBoxAt(topLane, 3.45);
  assert.ok(box && box.coasted, 'occluded track coasts with an interpolated box');
});

test('stitching bridges a 1.8s detection dropout into one track', () => {
  const samples = makeSamples(10, t => {
    if (t >= 4 && t < 5.5) return []; // detector loses the (masked/profile) face for ~1.8s of samples
    return [face(600 + 6 * Math.sin(t), 320, 185)];
  });
  const tracks = trackFaces(samples);
  assert.equal(tracks.length, 1);
  assert.ok(tracks[0].points.length >= 25);
});

test('relevance rejects a small roaming background person, keeps the vlogger', () => {
  const samples = makeSamples(8, t => [
    face(640 + 25 * Math.sin(t), 330, 210),            // the speaker: large
    face(120 + t * 95, 300 + 40 * Math.sin(t * 2), 46), // shopper drifting through: small + roaming
  ]);
  const assessed = assessTracks(trackFaces(samples), samples);
  const relevant = assessed.filter(a => a.relevant);
  assert.equal(relevant.length, 1);
  assert.ok(relevant[0].medianW > 200);
});

test('relevance keeps two stable, comparably-sized seated speakers', () => {
  const samples = makeSamples(8, t => [
    face(400 + 4 * Math.sin(t), 330, 180),
    face(880 + 4 * Math.cos(t), 330, 165),
  ]);
  const assessed = assessTracks(trackFaces(samples), samples);
  assert.equal(assessed.filter(a => a.relevant).length, 2);
});

test('scenario A: single speaker — stable single framing, full visibility', () => {
  const samples = makeSamples(10, t => [face(620 + 18 * Math.sin(t * 0.9), 320, 190, 190, speaking(0.05)(t))]);
  const plan = planFraming(analysis(samples));
  assert.equal(plan.fallback, false);
  assert.ok(plan.keyframes.every(k => k.mode === 'single'));
  assert.ok(plan.keyframes.every(k => k.cropW <= BASE_W && k.cropW >= BASE_W * 0.85));
  assert.equal(plan.metrics.intendedVisibilityPct, 100);
  assert.equal(plan.metrics.faceClippingEvents, 0);
});

test('scenario B: second person joins — smooth zoom-out to group framing after entry hysteresis', () => {
  const samples = makeSamples(12, t => {
    const a = face(400, 330, 170, 170, speaking(0.05)(t));
    if (t < 3) return [a];
    return [a, face(880, 330, 160, 160, still())];
  });
  const plan = planFraming(analysis(samples));
  assert.equal(plan.fallback, false);
  const at = t => plan.keyframes.reduce((best, k) => (Math.abs(k.t - t) < Math.abs(best.t - t) ? k : best), plan.keyframes[0]);
  assert.equal(at(3.3).mode, 'single', 'no instant switch when the second face appears');
  assert.equal(at(6).mode, 'group');
  assert.ok(at(6).cropW > 700, `group crop widened (got ${at(6).cropW})`);
  assert.equal(plan.metrics.faceClippingEvents, 0, 'no steady-state face clipping');
  assert.ok(plan.metrics.transitionClippingEvents <= 3,
    `transition clipping kept brief (${plan.metrics.transitionClippingEvents} events)`);
});

test('scenario C: partner leaves — group framing is held for seconds, not dropped instantly', () => {
  const samples = makeSamples(17, t => {
    const a = face(400, 330, 170, 170, speaking(0.05)(t));
    if (t > 9.9) return [a];
    return [a, face(880, 330, 160, 160, speaking(0.04)(t + 2))];
  });
  const plan = planFraming(analysis(samples));
  const at = t => plan.keyframes.reduce((best, k) => (Math.abs(k.t - t) < Math.abs(best.t - t) ? k : best), plan.keyframes[0]);
  assert.equal(at(13).mode, 'group', 'still group 3s after the partner left (hysteresis)');
  assert.equal(at(16.5).mode, 'single', 'eventually returns to single');
});

test('scenario D: shared reaction holds group framing past the normal exit', () => {
  const opts = { groupExitSec: 0.5, reactionHoldSec: 2.5, minShotSec: 0.5 };
  const samples = makeSamples(13, t => {
    const a = face(400, 330, 170, 170, speaking(0.13)(t));
    if (t > 7.9) return [a];
    return [a, face(880, 330, 160, 160, speaking(0.13)(t + 1))]; // both laughing hard
  });
  const plan = planFraming(analysis(samples), opts);
  const at = t => plan.keyframes.reduce((best, k) => (Math.abs(k.t - t) < Math.abs(best.t - t) ? k : best), plan.keyframes[0]);
  assert.equal(at(10.2).mode, 'group', 'reaction hold keeps both framed');
  assert.equal(at(12.9).mode, 'single');
});

test('scenario E: far-apart subjects — honest wide composition when it just fits', () => {
  const samples = makeSamples(8, t => [
    face(120, 330, 130, 130, speaking(0.05)(t)),
    face(1160, 330, 130, 130, still()),
  ]);
  const plan = planFraming(analysis(samples));
  assert.equal(plan.fallback, false);
  assert.ok(plan.keyframes.some(k => k.mode === 'wide'));
  const wide = plan.keyframes.filter(k => k.mode === 'wide').at(-1);
  assert.ok(wide.cropW > 1100, `wide crop spans the frame (got ${wide.cropW})`);
});

test('scenario E: impossibly wide pair — stays on the speaker and flags the duo split honestly', () => {
  const samples = makeSamples(8, t => [
    face(58, 330, 92, 92, speaking(0.05)(t)),
    face(1222, 330, 92, 92, still()),
  ]);
  const plan = planFraming(analysis(samples));
  assert.equal(plan.fallback, false);
  assert.equal(plan.duoSuggested, true);
  assert.ok(plan.keyframes.every(k => k.mode === 'single'));
});

test('scenario F: flickering second face — no mode flapping, no zoom oscillation', () => {
  const samples = makeSamples(12, t => {
    const a = face(420, 330, 180, 180, speaking(0.05)(t));
    const b = face(880, 330, 165, 165, speaking(0.06)(t));
    return (t % 1.2) < 0.6 ? [a, b] : [a];
  });
  const plan = planFraming(analysis(samples));
  assert.equal(plan.fallback, false);
  assert.ok(plan.metrics.stateChanges <= 1, `state changes: ${plan.metrics.stateChanges}`);
  const late = plan.keyframes.filter(k => k.t > 2);
  const cxSpread = Math.max(...late.map(k => k.cx)) - Math.min(...late.map(k => k.cx));
  assert.ok(cxSpread < 90, `camera stays near the main speaker (spread ${cxSpread.toFixed(0)}px)`);
});

test('scenario G: brief face loss — camera path stays continuous', () => {
  const samples = makeSamples(10, t => {
    if (t >= 5 && t < 5.9) return [];
    return [face(600 + (t > 5.9 ? 30 : 0), 320, 185, 185, speaking(0.05)(t))];
  });
  const plan = planFraming(analysis(samples));
  assert.equal(plan.fallback, false);
  assert.equal(plan.relevantIds.length, 1);
  let maxStep = 0;
  for (let i = 1; i < plan.keyframes.length; i++) maxStep = Math.max(maxStep, Math.abs(plan.keyframes[i].cx - plan.keyframes[i - 1].cx));
  assert.ok(maxStep < 80, `largest per-sample camera step ${maxStep.toFixed(0)}px`);
});

test('smoothing: both smoothers tame a step target; the comparison picks a winner', () => {
  const targets = [];
  for (let t = 0; t <= 10; t += 0.3) {
    targets.push({ t: Math.round(t * 10) / 10, mode: 'single', cut: false, cx: t < 5 ? 300 : 900, cy: 360, cropW: BASE_W });
  }
  const raw = pathMetrics(targets, targets);
  const ema = emaSmoothPath(targets, { width: W });
  const kalman = kalmanSmoothPath(targets, { width: W, scale: W });
  assert.ok(pathMetrics(ema, targets).jitter < raw.jitter, 'EMA reduces jitter');
  assert.ok(pathMetrics(kalman, targets).jitter < raw.jitter, 'Kalman reduces jitter');
  assert.ok(Math.abs(ema.at(-1).cx - 900) < 60 && Math.abs(kalman.at(-1).cx - 900) < 60, 'both settle on target');
  const cmp = compareSmoothers(targets, { width: W, scale: W });
  assert.ok(['ema', 'kalman'].includes(cmp.winner));
  assert.ok(Number.isFinite(cmp.ema.jitter) && Number.isFinite(cmp.kalman.jitter));
});

test('smoothing: a scene cut snaps the camera instead of gliding across the edit', () => {
  const targets = [];
  for (let t = 0; t <= 6; t += 0.3) {
    const tt = Math.round(t * 10) / 10;
    targets.push({ t: tt, mode: 'single', cut: tt === 3, cx: tt < 3 ? 300 : 900, cy: 360, cropW: BASE_W });
  }
  for (const smoothed of [emaSmoothPath(targets, { width: W }), kalmanSmoothPath(targets, { width: W, scale: W })]) {
    const atCut = smoothed.find(p => p.t === 3);
    assert.equal(atCut.cx, 900, 'camera is on the new subject at the cut frame');
  }
});

test('fallback: no faces, or only transient specks, yields the honest fallback', () => {
  const empty = planFraming(analysis(makeSamples(6, () => [])));
  assert.equal(empty.fallback, true);
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const specks = planFraming(analysis(makeSamples(6, () => [face(100 + rand() * 1000, 100 + rand() * 500, 38)])));
  assert.equal(specks.fallback, true);
});

test('group mode: gentle head sway in a static panel must not make the zoom breathe', () => {
  // Three seated people (DTNS-like). Centres barely move, but heads TURN:
  // a turning head's detected box width oscillates by ~25% (measured on
  // the genuine DTNS panel: plan cropW wobbled 1074-1162px, 5 direction
  // flips in 90s). The union target inherits that wobble; a professional
  // camera holds its width instead of breathing with it.
  const samples = makeSamples(20, t => [
    face(300 + 5 * Math.sin(t * 1.1), 330, 120 + 16 * Math.sin(t * 0.9), 120, speaking(0.05)(t)),
    face(640 + 5 * Math.sin(t * 0.9 + 2), 330, 115 + 15 * Math.sin(t * 0.7 + 1), 115, still()),
    face(990 + 5 * Math.cos(t * 1.3), 330, 125 + 16 * Math.cos(t * 0.8), 125, still()),
  ]);
  const plan = planFraming(analysis(samples));
  assert.equal(plan.fallback, false);
  assert.ok(plan.keyframes.some(k => k.mode === 'group' || k.mode === 'wide'));
  assert.ok(plan.metrics.zoomReversalsPerMin <= 1.5,
    `zoom reversals ${plan.metrics.zoomReversalsPerMin}/min — the zoom is breathing on a static panel`);
  assert.equal(plan.metrics.faceClippingEvents, 0);
});

test('group mode: a subject who genuinely leans out still widens the frame promptly', () => {
  // The right-hand subject slides 180px outward over 2s and stays there.
  // Widen-fast must beat the shrink-hold: no steady-state clipping allowed.
  const samples = makeSamples(14, t => {
    const slide = t < 4 ? 0 : Math.min(180, (t - 4) * 90);
    return [
      face(420, 330, 150, 150, speaking(0.05)(t)),
      face(830 + slide, 330, 150, 150, still()),
    ];
  });
  const plan = planFraming(analysis(samples));
  assert.equal(plan.fallback, false);
  assert.equal(plan.metrics.faceClippingEvents, 0, 'lean-out must not clip in steady state');
  const late = plan.keyframes.filter(k => k.t > 9).at(-1);
  const early = plan.keyframes.filter(k => k.t < 3).at(-1);
  assert.ok(late.cropW > early.cropW + 100, `frame widened for the lean-out (${early.cropW} -> ${late.cropW})`);
});

test('graph builder: static-zoom plans take the cheap crop path; zooming plans take zoompan', () => {
  const samples = makeSamples(6, t => [face(620, 320, 190, 190, speaking(0.05)(t))]);
  const plan = planFraming(analysis(samples));
  const built = buildDirectorGraph({ width: W, height: H, keyframes: plan.keyframes, fps: 30 });
  assert.ok(built);
  assert.equal(built.graphKind, 'crop-path');
  assert.equal(built.complex, false);
  assert.ok(built.graph.startsWith(`crop=w=${BASE_W}:h=720:x='`));
  // A plan whose window size changes (group zoom-out) must use zoompan.
  const zooming = plan.keyframes.map((k, i) => ({ ...k, mode: i > 10 ? 'group' : k.mode, cropW: i > 10 ? 900 : k.cropW }));
  const builtZoom = buildDirectorGraph({ width: W, height: H, keyframes: zooming, fps: 30 });
  assert.equal(builtZoom.graphKind, 'zoompan');
  assert.equal(builtZoom.complex, true);
  assert.ok(builtZoom.graph.startsWith('[0:v]pad=1280:2276:0:778:black,zoompan='));
  assert.ok(builtZoom.graph.endsWith('[v0]'));
  assert.equal(buildDirectorGraph({ width: 720, height: 1280, keyframes: plan.keyframes, fps: 30 }), null);
  assert.equal(buildDirectorGraph({ width: W, height: H, keyframes: [], fps: 30 }), null);
});
