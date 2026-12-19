/**
 * Export quality profiles.
 *
 * The old path pushed every clip through the same encoder settings, and on
 * the CPU/Render branch that meant "CRF 21, veryfast, keep the source frame
 * rate". A 60 fps 1080x1920 source then produced ~8.9 Mbps / 25 MB for a
 * 23-second clip: double the frames of a normal reel, for no visible gain,
 * and enough upload + disk churn to matter on a 512 MB instance.
 *
 * A profile is the *whole* delivery decision (resolution, rate control,
 * preset, frame-rate cap, audio), so switching quality cannot silently
 * change one knob and leave the others behind. `benchmark/export-profiles.mjs`
 * measures real size/speed/memory for each one; docs/CLOUD_ARCHITECTURE.md
 * carries the numbers.
 */

export const EXPORT_PROFILES = Object.freeze({
  high: Object.freeze({
    name: 'high',
    label: 'High quality',
    width: 1080,
    height: 1920,
    // veryfast / CRF 21 adopted 2026-11-30 (infra mission P4): two measured
    // rounds through this exact export path (quality-mission/p45 round 1 +
    // infra-mission/p4-export confirmation on this branch head) showed it
    // ~2.1x faster than medium / CRF 20 with SMALLER files (-31% NASA,
    // -11% mall) at SSIM 0.989-0.994 vs a lossless reference (medium/CRF 20:
    // 0.991-0.996) and no visible face/caption degradation. Every other
    // delivery decision in this profile is unchanged from the medium era.
    crf: 21,
    preset: 'veryfast',
    threads: 4,
    x264Params: null,
    fps: 30,
    // NVENC mirrors the CPU ladder: a bitrate ceiling that a CRF-21 x264
    // encode of a talking head roughly lands on, so both paths look alike.
    nvencBitrate: '10M',
    maxrate: '14M',
    bufsize: '20M',
    audioBitrate: '192k',
  }),
  standard: Object.freeze({
    name: 'standard',
    label: 'Standard',
    width: 1080,
    height: 1920,
    crf: 23,
    preset: 'veryfast',
    threads: 2,
    // bframes off + short lookahead is the low-memory/speed posture: it
    // trades a little compression for a much lower peak RSS per encoder.
    x264Params: 'rc-lookahead=10:bframes=0',
    fps: 30,
    nvencBitrate: '8M',
    maxrate: '10M',
    bufsize: '16M',
    audioBitrate: '160k',
  }),
  low: Object.freeze({
    name: 'low',
    label: 'Low resource',
    width: 720,
    height: 1280,
    crf: 25,
    preset: 'veryfast',
    threads: 2,
    x264Params: 'rc-lookahead=10:bframes=0',
    fps: 30,
    nvencBitrate: '4M',
    maxrate: '5M',
    bufsize: '8M',
    audioBitrate: '128k',
  }),
});

export const EXPORT_PROFILE_NAMES = Object.freeze(Object.keys(EXPORT_PROFILES));

/**
 * Which profile a request gets when it does not ask for one.
 * Free/low-memory hosting is CPU-only and memory-bound, so it never gets the
 * medium-preset high profile by default; a developer machine does.
 */
export function defaultExportProfile(env = process.env) {
  return env.RENDER || env.LOW_MEMORY === '1' ? 'standard' : 'high';
}

/** True when the host runs the memory-bounded hosted profile. */
export function isHostedMemoryPosture(env = process.env) {
  return Boolean(env.RENDER || env.LOW_MEMORY === '1');
}

/** Decoder thread cap for hosted exports (quality settings stay unchanged). */
export function hostedDecoderThreadArgs(env = process.env) {
  return isHostedMemoryPosture(env) ? ['-threads', '1'] : [];
}

/** Filter scheduler cap for hosted exports (quality settings stay unchanged). */
export function hostedFilterThreadArgs(env = process.env) {
  return isHostedMemoryPosture(env) ? ['-filter_threads', '1', '-filter_complex_threads', '1'] : [];
}

/**
 * D1: an explicit `high` export under LOW_MEMORY=1 peaked at 548 MB RSS in
 * QA — over the 512 MB hosted cap — while `standard` (same 1080x1920@30,
 * CRF 23) peaked at 397 MB at SSIM 0.9966 vs high. High is therefore
 * restricted on low-memory hosts; Full HD output is preserved via standard.
 * RENDER alone keeps its pre-existing behaviour (explicit high honoured);
 * the hosted deployment sets LOW_MEMORY=1 (render.yaml), so it is covered.
 */
export function isLowMemoryExportHost(env = process.env) {
  return env.LOW_MEMORY === '1';
}

/** Capability the UI reads (via /api/health) to label/select quality honestly. */
export function exportQualityCapability(env = process.env) {
  const lowMemory = isLowMemoryExportHost(env);
  return {
    lowMemory,
    highAvailable: !lowMemory,
    defaultQuality: defaultExportProfile(env),
    maxQuality: lowMemory ? 'standard' : 'high',
  };
}

/**
 * Resolve a requested profile name to a concrete profile object.
 * Unknown/absent names fall back to the environment default (never throws:
 * a bad `quality` field must not break an export). Explicit `high` under
 * LOW_MEMORY=1 is downgraded to `standard` (see above).
 */
export function resolveExportProfile(requested, env = process.env) {
  const key = typeof requested === 'string' ? requested.trim().toLowerCase() : '';
  if (key === 'auto' || !key) return EXPORT_PROFILES[defaultExportProfile(env)];
  if (key === 'high' && isLowMemoryExportHost(env)) return EXPORT_PROFILES.standard;
  return EXPORT_PROFILES[key] || EXPORT_PROFILES[defaultExportProfile(env)];
}

/**
 * Like resolveExportProfile, plus the truthful reporting fields the export
 * job/response carry so a downgrade is never silent.
 */
export function resolveExportQuality(requested, env = process.env) {
  const key = typeof requested === 'string' ? requested.trim().toLowerCase() : '';
  const profile = resolveExportProfile(requested, env);
  const qualityDowngraded = key === 'high' && profile.name !== 'high';
  return {
    profile,
    requestedQuality: key || 'auto',
    quality: profile.name,
    qualityDowngraded,
    qualityDowngradeReason: qualityDowngraded
      ? 'High quality exports are restricted under LOW_MEMORY=1 to stay within the hosted memory limit; exported at standard Full HD 1080x1920@30 instead.'
      : null,
  };
}

/** Bitrate used by non-profile call sites that only take a target bitrate. */
export function nvencBitrateFor(profile) {
  return profile.nvencBitrate;
}

/**
 * Full video-codec argument list for a profile.
 * NVENC keeps its constant-quality-ish CBR posture; libx264 uses CRF. Both
 * cap the frame rate, because a 60 fps source is never worth double the
 * bytes for a talking-head reel.
 */
export function buildVideoEncodeArgs(profile, options = {}) {
  const nvenc = Boolean(options.nvenc);
  const constantBitrate = Boolean(options.constantBitrate);
  if (nvenc) {
    return [
      '-c:v', 'h264_nvenc',
      '-preset', 'p6',
      '-tune', 'hq',
      ...(constantBitrate ? ['-rc', 'cbr'] : []),
      '-b:v', profile.nvencBitrate,
      '-maxrate', profile.maxrate,
      '-bufsize', profile.bufsize,
      '-r', String(profile.fps),
      '-pix_fmt', 'yuv420p',
    ];
  }
  return [
    '-c:v', 'libx264',
    '-crf', String(profile.crf),
    '-preset', profile.preset,
    '-threads', String(profile.threads),
    ...(profile.x264Params ? ['-x264-params', profile.x264Params] : []),
    '-r', String(profile.fps),
    '-pix_fmt', 'yuv420p',
  ];
}

/**
 * `-s WxH` downscales a finished filter graph without touching the graph
 * itself (the framing/caption chains are all authored at 1080x1920). Returns
 * an empty array when the profile keeps the native delivery size.
 */
export function outputSizeArgs(profile, aspectRatio = '9:16') {
  if (profile.width === 1080 && profile.height === 1920) return [];
  const { width, height } = profile;
  if (aspectRatio === '1:1') return ['-s', `${width}x${width}`];
  if (aspectRatio === '16:9') return ['-s', `${height}x${width}`];
  return ['-s', `${width}x${height}`];
}
