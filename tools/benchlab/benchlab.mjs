#!/usr/bin/env node
/**
 * BenchLab scorecard harness — Clipvoro V3 (workstream V3-5).
 *
 * Language choice: Node (ESM), because everything it orchestrates already
 * lives in Node in this repo — the test suite (`node --test`), the caption
 * scorers (`scripts2/score2.mjs`, `scripts3/score3.mjs`,
 * `scripts4/composites4.mjs`), the export profiles
 * (`server/export-profiles.js`) and the framing fixtures are all read as
 * JSON/JS. A Python harness would need a second runtime contract for zero
 * gain. No new dependencies: Node builtins + `ffprobe` (already required
 * by the pipeline) only.
 *
 * What it does NOT do: it never re-runs ASR. Caption numbers are ingested
 * from the existing caption-intel artifacts (the decodes are the expensive,
 * non-reproducible-here part; the scorers are cheap and deterministic).
 * "Clips produced" is reported only where an artifact records it; where no
 * end-to-end job artifact exists for a fixture the field is `null` with a
 * `basis` note — never invented.
 *
 * Usage:
 *   node tools/benchlab/benchlab.mjs scorecard --pipeline baseline-rc \
 *     [--engine-results <dir>] [--out <dir>]
 *   node tools/benchlab/benchlab.mjs ingest --pipeline <id> --results <file.json> \
 *     [--out <dir>]
 *
 * Ingestion format for a future engine (e.g. V3-2): a JSON file shaped as
 *   { "pipeline": "<id>", "fixtures": { "mall": {...}, "nasa": {...} },
 *     "captions": {...}, "framing": {...}, "runtimeSeconds": n,
 *     "peakRamBytes": n, "outputBytes": n }
 * Any subset is accepted; missing fields become null in the scorecard.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SCORECARD_SCHEMA = 'clipvoro-benchlab/scorecard@1';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(HERE, '..', '..');
const HOME = process.env.HOME || '/home/hatch';

export const FIXTURES = {
  mall: path.join(HOME, 'workspace/user/media_library/video/2d/2d202f2aeee61e79430d63d24525e498775109a3d78ade532aed7f7bde02e3a2.mp4'),
  nasa: path.join(HOME, 'workspace/render-finish/public/downloads/nasa.mp4'),
};
const CAPTION_INTEL = path.join(HOME, 'workspace/caption-intel');
const FRAMING = path.join(HOME, 'workspace/smart-framing/fixtures');

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

export function probeFixture(file) {
  if (!fs.existsSync(file)) return { path: file, exists: false };
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries',
    'format=duration,size', '-show_entries', 'stream=codec_type,codec_name,width,height',
    '-of', 'json', file], { encoding: 'utf8' });
  const j = JSON.parse(out);
  const v = (j.streams || []).find(s => s.codec_type === 'video') || {};
  return {
    path: file, exists: true,
    bytes: Number(j.format?.size ?? fs.statSync(file).size),
    durationSeconds: j.format?.duration ? Number(Number(j.format.duration).toFixed(2)) : null,
    width: v.width ?? null, height: v.height ?? null, codec: v.codec_name ?? null,
    orientation: v.width && v.height ? (v.height > v.width ? 'portrait' : 'landscape') : null,
  };
}

/** Caption block from existing artifacts only (no ASR recompute). */
export function captionBlock() {
  const comp = readJson(path.join(CAPTION_INTEL, 'outputs4/composites4.json'));
  const scores = readJson(path.join(CAPTION_INTEL, 'outputs/scores.json'));
  const heldout = (key) => {
    const s = comp?.[key]?.score;
    if (!s) return null;
    return {
      rawWerPct: s.raw?.werPct ?? null,
      deletionRate: s.raw?.deletionRate ?? null,
      englishPreservation: s.englishPreservation?.rate ?? null,
      hindiPreservation: s.hindiPreservation?.rate ?? null,
      arabicFlipUtterances: s.arabicFlips ? `${s.arabicFlips.utterances}/${s.arabicFlips.of}` : null,
      utterances: s.utterances ?? null, refWords: s.refWords ?? null,
    };
  };
  const mallW = scores?.pipeline_mall?.windows?.w20 ?? scores?.mall_m1_baseline_transcribe_auto?.windows?.w20 ?? null;
  return {
    basis: 'ingested-artifacts (no ASR recomputed by BenchLab)',
    scorer: 'caption-intel scripts3/score3.mjs via scripts4/composites4.mjs (round-2/3 metric library)',
    heldOutSlr104: {
      set: 'SLR104 held-out 60 utterances / 725 words, large-v3 local decodes',
      productionAuto: heldout('auto'),
      forcedHi: heldout('hi'),
      flipFallbackComposite: heldout('fallback_flip'),
      referenceFigure: '41.7% composite raw WER (REPORT4.md §A.3)',
    },
    mallFixtureSmallModel: mallW ? {
      window: 'first 20 s (w20), small model, production pipeline decode (outputs/pipeline_mall.json)',
      chainRomanNormWerPct: mallW.chainRomanNormWER ? +(mallW.chainRomanNormWER.wer * 100).toFixed(1) : null,
      rawDevanagariWerPct: mallW.rawDevanagariWER ? +(mallW.rawDevanagariWER.wer * 100).toFixed(1) : null,
    } : null,
    hostedGroq: 'UNVERIFIED — no Groq key in workspace (REPORT4 §A); hosted numbers are never claimed',
  };
}

/** Framing block from the stored smart-framing evaluation fixtures. */
export function framingBlock() {
  const pick = (tag) => {
    const e = readJson(path.join(FRAMING, `${tag}-eval.json`));
    if (!e) return null;
    return {
      basis: 'stored evaluation fixture (smart-framing/fixtures/*-eval.json), not re-run by BenchLab',
      samples: e.samples ?? null, shotsBefore: e.shotsBefore ?? null,
      director: e.director?.metrics ? {
        intendedVisibilityPct: e.director.metrics.intendedVisibilityPct,
        faceClippingEvents: e.director.metrics.faceClippingEvents,
        jitterCxPx: e.director.metrics.jitterCx,
      } : null,
      legacyBefore: e.before?.metrics ? {
        intendedVisibilityPct: e.before.metrics.intendedVisibilityPct,
        faceClippingEvents: e.before.metrics.faceClippingEvents,
      } : null,
      analysisMs: e.analysisMs ?? null,
    };
  };
  return { mall: pick('mall'), nasa: pick('nasa'),
    productionGateNote: "'auto' engages Director only for landscape sources with >=2 relevant subjects and coverage >=0.5; portrait (mall) stays legacy — see director-auto-gate tests" };
}

export async function buildScorecard({ pipeline = 'baseline-rc', engineResults = null } = {}) {
  const { EXPORT_PROFILES } = await import(path.join(WORKTREE, 'server/export-profiles.js'));
  const fixtures = {};
  for (const [name, file] of Object.entries(FIXTURES)) {
    const probe = probeFixture(file);
    const pipe = readJson(path.join(CAPTION_INTEL, 'outputs', `pipeline_${name}.json`));
    fixtures[name] = {
      ...probe,
      // No end-to-end clip-job artifact is stored for these fixtures in the
      // worktree, so clipsProduced stays null rather than being guessed.
      clipsProduced: engineResults?.fixtures?.[name]?.clipsProduced ?? null,
      clipsProducedBasis: engineResults?.fixtures?.[name]?.clipsProduced != null
        ? 'ingested engine results' : 'no stored end-to-end job artifact — not measured by BenchLab v1',
      asrDecodeSecondsRecorded: pipe?.decode_seconds ?? null,
      asrModelRecorded: pipe?.model ?? null,
      asrSegmentsRecorded: pipe?.segments?.length ?? null,
    };
  }
  const card = {
    schema: SCORECARD_SCHEMA,
    generatedAt: new Date().toISOString(),
    pipeline,
    branch: 'v3/intelligence-engine',
    branchHead: safeGitHead(),
    environment: 'sandbox VM, 1.5 shared CPUs, ~6 GB RAM — timings are sandbox timings, never production claims',
    fixtures,
    captions: { ...captionBlock(), ...(engineResults?.captions ? { engine: engineResults.captions } : {}) },
    framing: framingBlock(),
    exportProfileHigh: {
      preset: EXPORT_PROFILES.high.preset, crf: EXPORT_PROFILES.high.crf,
      width: EXPORT_PROFILES.high.width, height: EXPORT_PROFILES.high.height, fps: EXPORT_PROFILES.high.fps,
    },
    runtimeSeconds: engineResults?.runtimeSeconds ?? null,
    runtimeBasis: engineResults?.runtimeSeconds != null ? 'ingested engine results'
      : 'per-fixture ASR decode seconds are recorded above from stored artifacts; no fresh end-to-end run in BenchLab v1',
    peakRamBytes: engineResults?.peakRamBytes ?? null,
    peakRamBasis: engineResults?.peakRamBytes != null ? 'ingested engine results' : 'not measured — no end-to-end run in BenchLab v1',
    outputBytes: engineResults?.outputBytes ?? null,
    outputBytesBasis: engineResults?.outputBytes != null ? 'ingested engine results' : 'not measured — no end-to-end run in BenchLab v1',
    engineScorecard: engineResults ? 'ingested (see engine fields)' : 'PENDING — V3-2 engine (redesign-v3/v3/engine/) had produced no results directory at build time; use `benchlab.mjs ingest` when it does',
  };
  return card;
}

function safeGitHead() {
  try { return execFileSync('git', ['-C', WORKTREE, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); }
  catch { return null; }
}

export function scorecardMarkdown(card) {
  const f = card.fixtures;
  const h = card.captions.heldOutSlr104;
  const lines = [
    `# Scorecard — ${card.pipeline}`, '',
    `- Schema: \`${card.schema}\` · Generated: ${card.generatedAt}`,
    `- Branch: ${card.branch} @ ${card.branchHead}`,
    `- Environment: ${card.environment}`, '',
    '## Fixtures', '',
    '| Fixture | Size | Duration | Dimensions | ASR decode (stored) | Segments | Clips produced |',
    '|---|---|---|---|---|---|---|',
    ...['mall', 'nasa'].map(n => `| ${n} | ${f[n].bytes ?? '—'} B | ${f[n].durationSeconds ?? '—'} s | ${f[n].width ?? '—'}×${f[n].height ?? '—'} (${f[n].orientation ?? '—'}) | ${f[n].asrDecodeSecondsRecorded ?? '—'} s (${f[n].asrModelRecorded ?? '—'}) | ${f[n].asrSegmentsRecorded ?? '—'} | ${f[n].clipsProduced ?? 'null — ' + f[n].clipsProducedBasis} |`),
    '', '## Captions (ingested artifacts — no ASR recomputed)', '',
    `- Held-out SLR104 production-auto raw WER: **${h.productionAuto?.rawWerPct}%**`,
    `- Held-out forced-hi raw WER: **${h.forcedHi?.rawWerPct}%**`,
    `- Held-out flip-fallback composite raw WER: **${h.flipFallbackComposite?.rawWerPct}%** (reference: ${h.referenceFigure ?? card.captions.referenceFigure ?? '41.7%'})`,
    `- Mall fixture (small model, chain Roman normalised WER, w20): **${card.captions.mallFixtureSmallModel?.chainRomanNormWerPct}%**`,
    `- Hosted Groq: ${card.captions.hostedGroq}`, '',
    '## Framing (stored evaluation fixtures)', '',
    `- NASA director: visibility ${card.framing.nasa?.director?.intendedVisibilityPct}% (legacy ${card.framing.nasa?.legacyBefore?.intendedVisibilityPct}%), face-clip events ${card.framing.nasa?.director?.faceClippingEvents} (legacy ${card.framing.nasa?.legacyBefore?.faceClippingEvents})`,
    `- Mall director (not engaged in production for portrait): visibility ${card.framing.mall?.director?.intendedVisibilityPct}%, legacy ${card.framing.mall?.legacyBefore?.intendedVisibilityPct}% / ${card.framing.mall?.legacyBefore?.faceClippingEvents} face-clip events`,
    '', '## Runtime / memory / output bytes', '',
    `- Runtime: ${card.runtimeSeconds ?? 'null'} (${card.runtimeBasis})`,
    `- Peak RAM: ${card.peakRamBytes ?? 'null'} (${card.peakRamBasis})`,
    `- Output bytes: ${card.outputBytes ?? 'null'} (${card.outputBytesBasis})`,
    `- Export profile ` + '`high`' + `: ${card.exportProfileHigh.preset} / CRF ${card.exportProfileHigh.crf}, ${card.exportProfileHigh.width}×${card.exportProfileHigh.height}@${card.exportProfileHigh.fps}`,
    '', `Engine scorecard: ${card.engineScorecard}`, '',
  ];
  return lines.join('\n');
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (k, d = null) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : d; };
  const outDir = arg('--out', path.join(HOME, 'workspace/intelligence-v3/dashboard'));
  fs.mkdirSync(outDir, { recursive: true });
  if (cmd === 'scorecard' || cmd === 'ingest') {
    let engineResults = null;
    const resFile = arg('--engine-results') || arg('--results');
    if (resFile) engineResults = readJson(path.resolve(resFile));
    else {
      const v3dir = path.join(WORKTREE, 'v3/engine');
      if (fs.existsSync(v3dir)) {
        const cand = fs.readdirSync(v3dir).filter(x => x.endsWith('.json'));
        if (cand.length) engineResults = readJson(path.join(v3dir, cand[0]));
      }
    }
    const pipeline = arg('--pipeline', engineResults?.pipeline || 'baseline-rc');
    const card = await buildScorecard({ pipeline, engineResults });
    const stamp = new Date().toISOString().slice(0, 10);
    const base = `scorecard-${pipeline}-${stamp}`;
    fs.writeFileSync(path.join(outDir, `${base}.json`), JSON.stringify(card, null, 2));
    fs.writeFileSync(path.join(outDir, `${base}.md`), scorecardMarkdown(card));
    console.log(`wrote ${base}.json + ${base}.md to ${outDir}`);
    console.log(`held-out composite WER=${card.captions.heldOutSlr104.flipFallbackComposite?.rawWerPct}% auto=${card.captions.heldOutSlr104.productionAuto?.rawWerPct}%`);
  } else {
    console.error('usage: benchlab.mjs scorecard [--pipeline id] [--engine-results file] [--out dir] | ingest --pipeline id --results file');
    process.exit(2);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
