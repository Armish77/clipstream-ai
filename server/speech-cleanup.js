/**
 * Speech cleanup (D2): professional filler-word removal + silence
 * compression as a NON-DESTRUCTIVE edit-decision list (EDL) over word
 * timestamps.
 *
 * Nothing here touches media or the original transcript. The builder takes
 * ASR segments ({start,end,text,words:[{text,start,end}]}) — or a flat word
 * list, or the export path's stepped karaoke cues — and returns a plan:
 *
 *   { enabled, version, config, window, removals, keeps,
 *     originalDuration, cleanedDuration, savedSec,
 *     stats: { fillersRemoved: [{text,start,end,rule}], silenceCompressed:
 *              [{start,end,removedSec,residueSec,emotional}],
 *              fillerSec, silenceSec },
 *     captions: <segments/cues remapped onto the cleaned timeline> }
 *
 * Rendering is the caller's job: the export path feeds `removals` into the
 * same single-pass select/aselect expression the silence cutter already
 * uses (see buildRemovedExpr). Undo = export without the option; preview =
 * build the plan (POST /api/speech-cleanup/plan) and inspect it — no media
 * is rendered and nothing is charged.
 *
 * CONSERVATIVE BY DESIGN. A word is removed only when a rule can point at
 * *why* it carries no meaning in this exact context. Ambiguous words are
 * KEPT and (for the interesting classes) recorded in `stats.keptAmbiguous`
 * so a human can audit the judgement calls:
 *   - "like" as a verb / comparative / preposition: kept. Only comma-
 *     bounded, utterance-initial "Like," and doubled "like like" go.
 *   - "you know" before that/how/what/… (a real complement): kept.
 *   - matlab as a noun ("iska matlab hai" = "its meaning is"): kept. Only
 *     utterance-initial / comma-bounded discourse-marker matlab goes.
 *   - woh/wo (Hindi demonstrative pronoun): kept, EXCEPT utterance-initial
 *     woh followed by a >=0.5s hesitation pause before the real sentence.
 *   - actually / basically / literally / toh / na / yaar / arre: always
 *     kept — they carry stance, emphasis or address.
 *   - hmm: kept (it can signal real thinking/disagreement on camera).
 *
 * SILENCE. A word gap is compressed, never deleted: `pauseResidueSec`
 * (default 0.35s) of every pause survives, and a sentence-final pause of
 * >= `emotionalPauseSec` (default 2s — a beat after a punchline/reveal)
 * keeps `emotionalResidueSec` (default 0.8s). Removal intervals are
 * clamped so they can never intersect a kept word: filler intervals are
 * shrunk to the space between neighbouring kept words, silence intervals
 * live strictly inside word gaps. When VAD/silencedetect intervals are
 * supplied, a gap is only compressed if a detected silence covers at
 * least `vadOverlapRatio` of it (word gaps alone are used otherwise —
 * ASR word ends can overrun into quiet speech the VAD would have caught).
 */

export const SPEECH_CLEANUP_DEFAULTS = Object.freeze({
  removeFillers: true,
  removeSilence: true,
  // Silence compression
  minSilenceSec: 0.7,        // gaps shorter than this are natural rhythm
  pauseResidueSec: 0.35,     // every compressed pause keeps this much
  emotionalPauseSec: 2.0,    // sentence-final gap >= this is a dramatic beat
  emotionalResidueSec: 0.8,  // …and keeps this much instead
  edgeResidueSec: 0.2,       // leading/trailing silence keeps this much
  wordPadSec: 0.03,          // safety pad so a cut never grazes a word
  vadOverlapRatio: 0.6,      // with VAD evidence, required silence coverage
  // Filler hesitation woh: utterance-initial + pause after it at least this
  hesitationPauseSec: 0.5,
});

const r3 = n => Math.round(n * 1000) / 1000;

export function resolveCleanupConfig(input) {
  const cfg = { ...SPEECH_CLEANUP_DEFAULTS };
  if (input && typeof input === 'object') {
    for (const k of Object.keys(SPEECH_CLEANUP_DEFAULTS)) {
      if (typeof SPEECH_CLEANUP_DEFAULTS[k] === 'boolean') {
        if (typeof input[k] === 'boolean') cfg[k] = input[k];
      } else if (Number.isFinite(Number(input[k])) && Number(input[k]) >= 0) {
        cfg[k] = Number(input[k]);
      }
    }
  }
  // Residues may never exceed the threshold that triggers them.
  cfg.pauseResidueSec = Math.min(cfg.pauseResidueSec, cfg.minSilenceSec);
  cfg.emotionalResidueSec = Math.min(cfg.emotionalResidueSec, cfg.emotionalPauseSec);
  return cfg;
}

/** Lower-cased, punctuation-stripped token used for classification. */
export function normalizeToken(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}'-]+/gu, '').replace(/^[-']+|[-']+$/g, '');
}

const HESITATIONS = new Set(['um', 'uh', 'uhh', 'umm', 'er', 'erm', 'uhm', 'umh', 'eh', 'ehh', 'ah', 'ahm']);
const isHesitationVowel = t => /^[aeu]{2,}$/.test(t) || /^(aa|ee|aaa|eee|aaaa|eeee)+$/.test(t);
// Words that can follow "you know" when it is a real verb phrase.
const KNOW_COMPLEMENTS = new Set(['that', 'how', 'what', 'when', 'where', 'why', 'who', 'if', 'the', 'a', 'an', 'it', 'this']);
// "matlab" is a content noun when a possessive precedes or a copula follows.
const MATLAB_POSSESSIVE = new Set(['iska', 'uska', 'isaka', 'usaka', 'kya', 'yeh', 'mera', 'tera', 'iskaa', 'इसका', 'उसका', 'क्या', 'यह', 'मेरा', 'तेरा']);
const MATLAB_COPULA = new Set(['hai', 'hain', 'tha', 'thi', 'hoga', 'hota', 'he', 'है', 'हैं', 'था', 'होगा']);
const MATLAB_TOKENS = new Set(['matlab', 'मतलब']);
const WOH_TOKENS = new Set(['woh', 'wo', 'वह', 'वो', 'वोह']);
const SENTENCE_END = /[.!?।…]$/;

/**
 * Classify one word in context.
 * words: [{text,start,end}] normalized view; i: index.
 * Returns { filler: boolean, rule: string|null, ambiguous?: string }.
 * Pure function — the unit tests pin every rule and every keep-case.
 */
export function classifyWord(words, i, cfg = SPEECH_CLEANUP_DEFAULTS) {
  const w = words[i];
  const t = w.norm;
  const prev = words[i - 1] || null;
  const next = words[i + 1] || null;
  const segStart = Boolean(w.segmentStart);
  const endsWithComma = /,$/.test(String(w.text || '').trim());
  const prevEndsWithComma = prev ? /,$/.test(String(prev.text || '').trim()) : false;

  if (!t) return { filler: false, rule: null };
  if (HESITATIONS.has(t) || isHesitationVowel(t)) return { filler: true, rule: 'hesitation' };
  // Doubled hesitation/ discourse token: "like like", "um um" — drop the first.
  if (next && next.norm === t && (t === 'like' || HESITATIONS.has(t))) return { filler: true, rule: 'doubled-token' };

  if (t === 'like') {
    if (segStart && endsWithComma) return { filler: true, rule: 'like-utterance-initial' };
    if (prevEndsWithComma && endsWithComma) return { filler: true, rule: 'like-comma-bounded' };
    return { filler: false, rule: null, ambiguous: 'like kept: verb/comparative/preposition cannot be ruled out' };
  }

  if (t === 'you' && next && next.norm === 'know') {
    const after = words[i + 2] || null;
    if (after && KNOW_COMPLEMENTS.has(after.norm)) return { filler: false, rule: null, ambiguous: 'you know kept: complement follows (real verb phrase)' };
    if (segStart || prevEndsWithComma || !after) return { filler: true, rule: 'you-know-discourse', span: 2 };
    return { filler: false, rule: null, ambiguous: 'you know kept: mid-sentence, cannot rule out verb phrase' };
  }
  if (t === 'know' && prev && prev.norm === 'you') return { filler: false, rule: null }; // handled by the bigram

  if (t === 'i' && next && next.norm === 'mean') {
    if (segStart || prevEndsWithComma) return { filler: true, rule: 'i-mean-discourse', span: 2 };
    return { filler: false, rule: null, ambiguous: 'i mean kept: mid-sentence' };
  }
  if (t === 'mean' && prev && prev.norm === 'i') return { filler: false, rule: null };

  if (MATLAB_TOKENS.has(t)) {
    if (prev && MATLAB_POSSESSIVE.has(prev.norm)) return { filler: false, rule: null, ambiguous: 'matlab kept: possessive + matlab = "its meaning"' };
    if (next && MATLAB_COPULA.has(next.norm)) return { filler: false, rule: null, ambiguous: 'matlab kept: matlab + copula = "the meaning is"' };
    if (segStart || (prevEndsWithComma && endsWithComma)) return { filler: true, rule: 'matlab-discourse' };
    return { filler: false, rule: null, ambiguous: 'matlab kept: mid-sentence, could be the noun' };
  }

  if (WOH_TOKENS.has(t)) {
    const gapAfter = next ? next.start - w.end : 0;
    if (segStart && gapAfter >= cfg.hesitationPauseSec) return { filler: true, rule: 'woh-hesitation' };
    return { filler: false, rule: null, ambiguous: 'woh kept: demonstrative pronoun carries reference' };
  }

  return { filler: false, rule: null };
}

/** Flatten ASR segments into a sorted word list with segment-start flags. */
export function flattenWords(segments) {
  const words = [];
  for (const seg of segments || []) {
    const segWords = Array.isArray(seg?.words) ? seg.words : [];
    const usable = segWords.filter(w => Number.isFinite(Number(w?.start)) && Number.isFinite(Number(w?.end)) && Number(w.end) > Number(w.start) && String(w.text || w.word || '').trim());
    usable.forEach((w, j) => words.push({
      text: String(w.text || w.word || '').trim(),
      start: Number(w.start), end: Number(w.end),
      norm: normalizeToken(w.text || w.word || ''),
      segmentStart: j === 0,
    }));
    if (!usable.length && seg && Number.isFinite(Number(seg.start)) && Number(seg.end) > Number(seg.start)) {
      // Segment-only transcript (e.g. Groq translation path): synthesize
      // word timings by character share so cleanup still has boundaries
      // to respect. Classification still applies; silence uses the gaps.
      const parts = String(seg.text || '').split(/\s+/).filter(Boolean);
      const total = parts.reduce((a, p) => a + p.length, 0) || 1;
      let acc = 0;
      parts.forEach((p, j) => {
        const s = Number(seg.start) + (Number(seg.end) - Number(seg.start)) * (acc / total);
        acc += p.length;
        const e = Number(seg.start) + (Number(seg.end) - Number(seg.start)) * (acc / total);
        if (e > s) words.push({ text: p, start: s, end: e, norm: normalizeToken(p), segmentStart: j === 0, synthesized: true });
      });
    }
  }
  words.sort((a, b) => a.start - b.start);
  return words;
}

/**
 * Reconstruct a word timeline from the export path's stepped karaoke cues
 * (each cue's text is cumulative within its layout group; the active word
 * is the token at activeIndex). Phrase cues (activeIndex -1) are split by
 * character share, mirroring captions.js cuesToWords.
 */
export function wordsFromKaraokeCues(cues) {
  const words = [];
  for (const cue of cues || []) {
    if (!(cue.end > cue.start)) continue;
    const parts = String(cue.text || '').split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    if (cue.activeIndex === -1 || cue.activeIndex === undefined) {
      const total = parts.reduce((a, p) => a + p.length, 0) || 1;
      let acc = 0;
      parts.forEach((p, j) => {
        const s = cue.start + (cue.end - cue.start) * (acc / total);
        acc += p.length;
        const e = cue.start + (cue.end - cue.start) * (acc / total);
        if (e > s) words.push({ text: p, start: s, end: e, norm: normalizeToken(p), segmentStart: j === 0, synthesized: true });
      });
      continue;
    }
    const idx = Math.max(0, Math.min(parts.length - 1, Number(cue.activeIndex) || 0));
    const w = parts[idx];
    const prev = words[words.length - 1];
    if (prev && prev.text === w && Math.abs(cue.start - prev.end) < 0.03 && (cue.end - prev.start) < 0.15) { prev.end = cue.end; continue; }
    words.push({ text: w, start: Number(cue.start), end: Number(cue.end), norm: normalizeToken(w), segmentStart: idx === 0 });
  }
  words.sort((a, b) => a.start - b.start);
  for (let i = 0; i < words.length - 1; i++) words[i].end = Math.max(words[i].start, Math.min(words[i].end, words[i + 1].start));
  return words.filter(w => w.end > w.start);
}

/** Parse ffmpeg silencedetect stderr into [{start,end}] intervals. */
export function parseSilenceDetect(stderr, duration = Infinity) {
  const out = [];
  let open = null;
  for (const line of String(stderr || '').split('\n')) {
    const s = /silence_start: (-?[\d.]+)/.exec(line);
    const e = /silence_end: ([\d.]+)/.exec(line);
    if (s) open = Math.max(0, parseFloat(s[1]));
    if (e && open !== null) { out.push({ start: open, end: parseFloat(e[1]) }); open = null; }
  }
  if (open !== null && Number.isFinite(duration)) out.push({ start: open, end: duration });
  return out;
}

function vadCovers(vadSilences, start, end, ratio) {
  if (!vadSilences) return true; // no VAD evidence supplied: word gaps rule
  let covered = 0;
  for (const v of vadSilences) covered += Math.max(0, Math.min(end, v.end) - Math.max(start, v.start));
  return covered / Math.max(1e-9, end - start) >= ratio;
}

/** Intersections of [start,end] with VAD silence intervals, merged. */
function vadIntersections(vadSilences, start, end) {
  const parts = [];
  for (const v of vadSilences || []) {
    const s = Math.max(start, v.start), e = Math.min(end, v.end);
    if (e > s) parts.push({ start: s, end: e });
  }
  parts.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const p of parts) {
    const last = merged[merged.length - 1];
    if (last && p.start <= last.end + 0.05) last.end = Math.max(last.end, p.end);
    else merged.push({ ...p });
  }
  return merged;
}

/**
 * Build the cleanup plan.
 * input: { segments?, words?, cues?, windowStart=0, windowEnd (or duration),
 *          config?, vadSilences? , enabled=true }
 * Times in the plan are WINDOW-RELATIVE when windowStart > 0 (segments are
 * expected in source time; the window selects the clip region, matching how
 * exports cut [startTime, startTime+duration]).
 */
export function buildCleanupPlan(input = {}) {
  const cfg = resolveCleanupConfig(input.config);
  const enabled = input.enabled !== false && (input.config?.enabled !== false);
  const windowStart = Number(input.windowStart) || 0;
  const windowEnd = Number(input.windowEnd ?? input.duration);
  const allWords = (input.words ? input.words.map(w => ({ ...w, norm: w.norm ?? normalizeToken(w.text || w.word || '') })) : input.cues ? wordsFromKaraokeCues(input.cues) : flattenWords(input.segments))
    .filter(w => Number.isFinite(w.start) && w.end > w.start)
    .sort((a, b) => a.start - b.start);
  const end = Number.isFinite(windowEnd) ? windowEnd : (allWords.length ? allWords[allWords.length - 1].end : 0);
  const words = allWords.filter(w => w.end > windowStart && w.start < end);
  const originalDuration = Math.max(0, end - windowStart);
  const base = {
    version: 1, kind: 'speech-cleanup-plan', config: cfg,
    window: { start: r3(windowStart), end: r3(end) },
    originalDuration: r3(originalDuration),
  };
  if (!enabled) {
    return { ...base, enabled: false, removals: [], keeps: originalDuration > 0 ? [{ start: 0, end: r3(originalDuration) }] : [], cleanedDuration: r3(originalDuration), savedSec: 0, removedSec: 0,
      stats: { fillersRemoved: [], silenceCompressed: [], keptAmbiguous: [], fillerSec: 0, silenceSec: 0 }, captions: null };
  }

  const removals = [];
  const fillersRemoved = [];
  const keptAmbiguous = [];
  const removedWordIdx = new Set();

  // ── Fillers ──────────────────────────────────────────────────────────
  if (cfg.removeFillers) {
    for (let i = 0; i < words.length; i++) {
      if (removedWordIdx.has(i)) continue;
      const verdict = classifyWord(words, i, cfg);
      if (verdict.ambiguous) keptAmbiguous.push({ text: words[i].text, start: r3(words[i].start - windowStart), note: verdict.ambiguous });
      if (!verdict.filler) continue;
      const span = verdict.span || 1;
      for (let j = i; j < Math.min(words.length, i + span); j++) {
        removedWordIdx.add(j);
        // Clamp the cut to the space between the neighbouring KEPT words
        // so it can never graze a word that survives.
        let prevKept = null; for (let k = j - 1; k >= 0; k--) if (!removedWordIdx.has(k)) { prevKept = words[k]; break; }
        let nextKept = null; for (let k = j + 1; k < words.length; k++) if (!removedWordIdx.has(k)) { nextKept = words[k]; break; }
        const lo = Math.max(words[j].start, prevKept ? prevKept.end : windowStart);
        const hi = Math.min(words[j].end, nextKept ? nextKept.start : end);
        if (hi - lo > 0.01) removals.push({ start: r3(lo - windowStart), end: r3(hi - windowStart), kind: 'filler', rule: verdict.rule, text: words[j].text });
        fillersRemoved.push({ text: words[j].text, start: r3(words[j].start - windowStart), end: r3(words[j].end - windowStart), rule: verdict.rule });
      }
    }
  }

  // ── Silence ──────────────────────────────────────────────────────────
  const silenceCompressed = [];
  if (cfg.removeSilence) {
    const kept = words.filter((_, i) => !removedWordIdx.has(i));
    const gaps = [];
    if (kept.length) {
      gaps.push({ from: windowStart, to: kept[0].start, edge: 'leading', prev: null, next: kept[0] });
      for (let i = 0; i < kept.length - 1; i++) gaps.push({ from: kept[i].end, to: kept[i + 1].start, edge: null, prev: kept[i], next: kept[i + 1] });
      gaps.push({ from: kept[kept.length - 1].end, to: end, edge: 'trailing', prev: kept[kept.length - 1], next: null });
    }
    for (const gap of gaps) {
      const len = gap.to - gap.from;
      if (len < cfg.minSilenceSec) continue;
      const emotional = Boolean(gap.prev && SENTENCE_END.test(String(gap.prev.text || '').trim()) && len >= cfg.emotionalPauseSec);
      const residue = gap.edge ? cfg.edgeResidueSec : emotional ? cfg.emotionalResidueSec : cfg.pauseResidueSec;
      // With VAD evidence, only the parts of the gap that are ACTUALLY
      // silent may be cut — a long word gap can contain music, laughter
      // or room tone between silencedetect intervals (the NASA outro:
      // 2.3s of music sat inside an 8.45s trailing gap at 65% coverage,
      // and a ratio gate alone would have deleted it). Without VAD
      // evidence the whole word gap is the evidence.
      const subs = input.vadSilences ? vadIntersections(input.vadSilences, gap.from, gap.to) : [{ start: gap.from, end: gap.to }];
      for (const sub of subs) {
        const subLen = sub.end - sub.start;
        if (subLen < cfg.minSilenceSec) continue;
        if (input.vadSilences && !vadCovers(input.vadSilences, sub.start, sub.end, cfg.vadOverlapRatio)) continue;
        // Removal lives strictly inside the silent part: keep `residue`
        // at its head; the pad before the next word (when this sub ends
        // at the gap's end) guarantees no mid-word cut even if a word's
        // ASR start is a few ms early.
        const touchesNext = Math.abs(sub.end - gap.to) < 1e-9 && Boolean(gap.next);
        const cutStart = sub.start + Math.min(residue, subLen / 2);
        const cutEnd = touchesNext ? sub.end - cfg.wordPadSec : sub.end;
        if (cutEnd - cutStart < 0.05) continue;
        removals.push({ start: r3(cutStart - windowStart), end: r3(cutEnd - windowStart), kind: 'silence', rule: emotional && !gap.edge ? 'emotional-pause-compress' : gap.edge ? `${gap.edge}-silence-compress` : 'pause-compress' });
        silenceCompressed.push({ start: r3(sub.start - windowStart), end: r3(sub.end - windowStart), removedSec: r3(cutEnd - cutStart), residueSec: r3((cutStart - sub.start) + (touchesNext ? cfg.wordPadSec : 0)), emotional: emotional && !gap.edge });
      }
    }
  }

  // Merge overlapping/adjacent removals (a filler inside a compressed gap).
  removals.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of removals) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + 0.05) { last.end = Math.max(last.end, r.end); if (last.kind !== r.kind) last.kind = 'mixed'; }
    else merged.push({ ...r });
  }
  const removedSec = merged.reduce((a, r) => a + (r.end - r.start), 0);
  const keeps = [];
  let cursor = 0;
  for (const r of merged) { if (r.start > cursor) keeps.push({ start: r3(cursor), end: r3(r.start) }); cursor = Math.max(cursor, r.end); }
  if (cursor < originalDuration) keeps.push({ start: r3(cursor), end: r3(originalDuration) });

  const plan = {
    ...base, enabled: true, removals: merged, keeps,
    cleanedDuration: r3(originalDuration - removedSec), savedSec: r3(removedSec), removedSec: r3(removedSec),
    stats: {
      fillersRemoved,
      silenceCompressed,
      keptAmbiguous,
      fillerSec: r3(fillersRemoved.reduce((a, f) => a + (f.end - f.start), 0)),
      silenceSec: r3(silenceCompressed.reduce((a, s) => a + s.removedSec, 0)),
    },
    captions: null,
  };
  plan.captions = remapSegments(input.segments || [], plan, windowStart);
  return plan;
}

/** Map a window-relative time onto the cleaned timeline. */
export function mapCleanTime(plan, t) {
  let acc = 0;
  for (const k of plan.keeps) {
    if (t <= k.start) break;
    if (t < k.end) return acc + (t - k.start);
    acc += k.end - k.start;
  }
  return acc;
}

/** Remap segment-shaped captions: drop removed words, rebuild text, retime. */
export function remapSegments(segments, plan, windowStart = 0) {
  if (!plan.enabled || !Array.isArray(segments)) return null;
  const removedWord = (w) => plan.removals.some(r => r.kind !== 'silence' && (w.start - windowStart) >= r.start - 1e-6 && (w.end - windowStart) <= r.end + 0.05);
  const out = [];
  for (const seg of segments) {
    const segWords = Array.isArray(seg.words) ? seg.words : [];
    const keptWords = segWords.filter(w => !removedWord(w));
    if (segWords.length && !keptWords.length) continue;
    const ns = mapCleanTime(plan, Number(seg.start) - windowStart);
    const ne = mapCleanTime(plan, Number(seg.end) - windowStart);
    if (!(ne > ns + 0.04)) continue;
    out.push({
      start: r3(ns), end: r3(ne),
      text: segWords.length ? keptWords.map(w => String(w.text || w.word || '').trim()).filter(Boolean).join(' ') : seg.text,
      ...(segWords.length ? { words: keptWords.map(w => ({ ...w, start: r3(mapCleanTime(plan, Number(w.start) - windowStart)), end: r3(mapCleanTime(plan, Number(w.end) - windowStart)) })) } : {}),
    });
  }
  return out;
}

/** Generic retime for any {start,end} cue list (karaoke cues included). */
export function remapCueTimings(cues, plan) {
  if (!plan.enabled) return cues;
  const out = [];
  for (const cue of cues || []) {
    const ns = mapCleanTime(plan, Number(cue.start) || 0);
    const ne = mapCleanTime(plan, Number(cue.end) || 0);
    if (ne > ns + 0.04) out.push({ ...cue, start: r3(ns), end: r3(ne) });
  }
  return out;
}

/**
 * Safety audit: no removal interval may intersect the interior of a KEPT
 * word (filler words are intentionally inside their own removal). Returns
 * a list of violations — empty means the plan never cuts mid-word.
 */
export function validatePlanSafety(plan, words) {
  const violations = [];
  const fillerSpans = new Set((plan.stats?.fillersRemoved || []).map(f => `${f.start}:${f.end}`));
  for (const w of words || []) {
    const ws = w.start - (plan.window?.start || 0), we = w.end - (plan.window?.start || 0);
    if (fillerSpans.has(`${r3(ws)}:${r3(we)}`)) continue;
    for (const r of plan.removals) {
      const overlap = Math.min(we, r.end) - Math.max(ws, r.start);
      if (overlap > 0.005) violations.push({ word: w.text, wordStart: r3(ws), wordEnd: r3(we), removal: r });
    }
  }
  return violations;
}

/** ffmpeg select/aselect expression fragment for a plan's removals. */
export function buildRemovedExpr(plan) {
  if (!plan?.enabled || !plan.removals?.length) return '0';
  return plan.removals.map(r => `between(t,${r.start.toFixed(3)},${r.end.toFixed(3)})`).join('+');
}
