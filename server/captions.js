// PeakCut-cloned word-by-word ASS caption renderer (MIT-licensed design adapted for ViraCut).
// Supports Pop (bouncy scale + color), Box (rounded pill behind active word), Fill (progressive color),
// and Minimal/Plain modes with bundled Google Fonts in server/fonts/.

const W = 1080;
const H = 1920;
const CAP_MAX_W = 940;

// Colors in ASS &HBBGGRR order
export const CAPTION_STYLES = {
  hormozi: { font: 'Poppins ExtraBold', size: 112, anim: 'pop', color: 'FFFFFF', active: '00F0FF', outline: 7, shadow: 0, per: 3, upper: true, pop: 112, bg: false, bgc: '000000' },
  bounce: { font: 'Poppins ExtraBold', size: 112, anim: 'pop', color: 'FFFFFF', active: '00F0FF', outline: 7, shadow: 0, per: 3, upper: true, pop: 112, bg: false, bgc: '000000' },
  hype: { font: 'Anton', size: 132, anim: 'pop', color: 'FFFFFF', active: '3C3CFF', outline: 8, shadow: 0, per: 2, upper: true, pop: 114, bg: false, bgc: '000000' },
  mrbeast: { font: 'Anton', size: 132, anim: 'pop', color: 'FFFFFF', active: '00D7FF', outline: 8, shadow: 0, per: 2, upper: true, pop: 114, bg: false, bgc: '000000' },
  box: { font: 'Poppins Black', size: 108, anim: 'box', color: 'FFFFFF', active: '632EFF', outline: 0, shadow: 4, per: 3, upper: true, pop: 100, bg: false, bgc: '000000' },
  fill: { font: 'Titan One', size: 104, anim: 'fill', color: 'FFFFFF', active: '80DE4A', outline: 8, shadow: 0, per: 4, upper: false, pop: 100, bg: false, bgc: '000000' },
  neon: { font: 'Titan One', size: 104, anim: 'fill', color: 'FFFFFF', active: 'FFF500', outline: 8, shadow: 2, per: 3, upper: true, pop: 100, bg: false, bgc: '000000' },
  twowords: { font: 'Luckiest Guy', size: 148, anim: 'pop', color: 'FFFFFF', active: '00E6FF', outline: 9, shadow: 0, per: 1, upper: true, pop: 108, bg: false, bgc: '000000' },
  word: { font: 'Luckiest Guy', size: 148, anim: 'pop', color: 'FFFFFF', active: '00E6FF', outline: 9, shadow: 0, per: 1, upper: true, pop: 108, bg: false, bgc: '000000' },
  clean: { font: 'Poppins ExtraBold', size: 92, anim: 'pop', color: 'FFFFFF', active: '6BD7FF', outline: 5, shadow: 0, per: 4, upper: false, pop: 106, bg: false, bgc: '000000' },
  podcast: { font: 'Poppins ExtraBold', size: 104, anim: 'pop', color: 'FFFFFF', active: '00CCFF', outline: 6, shadow: 0, per: 3, upper: true, pop: 110, bg: false, bgc: '000000' },
  whitecard: { font: 'Poppins Black', size: 88, anim: 'pop', color: '111111', active: 'ED3A7C', outline: 0, shadow: 0, per: 3, upper: false, pop: 106, bg: true, bgc: 'FFFFFF' },
  minimal: { font: 'Poppins ExtraBold', size: 78, anim: 'none', color: 'FFFFFF', active: 'FFFFFF', outline: 0, shadow: 4, per: 5, upper: false, pop: 100, bg: false, bgc: '000000' },
};

function tsAss(sec) {
  const csTotal = Math.max(0, Math.round(Number(sec || 0) * 100));
  const h = Math.floor(csTotal / 360000);
  const m = Math.floor((csTotal % 360000) / 6000);
  const s = Math.floor((csTotal % 6000) / 100);
  const cs = csTotal % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function cleanWord(text) {
  return String(text || '').replace(/[{}\\]/g, '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
}

// Per-font character advance factor so individual words sit cleanly side-by-side without overlapping.
function fontWidthScale(fontName) {
  // Scales calibrated UP for Anton and Luckiest Guy: the old values made
  // the width estimator systematically under-measure all-caps lines
  // (Anton caps advance is ~0.55-0.62 em vs the 0.512 the estimator
  // produced; Luckiest Guy ~0.72 vs 0.614), so a line "fitted" to the cap
  // could render 10-15% wider than intended. Erring wider in the
  // estimator only ever shrinks fitted text slightly — never overflows.
  if (fontName === 'Anton') return 0.88;
  if (fontName === 'Luckiest Guy') return 1.10;
  if (fontName === 'Titan One') return 1.04;
  if (fontName === 'Poppins Black') return 1.02;
  if (fontName === 'Archivo Black') return 1.10;
  if (fontName === 'Bebas Neue') return 0.80;
  return 0.96;
}

function wordWidth(text, size, fontName) {
  let units = 0;
  for (const ch of String(text || '')) {
    if (ch === ' ') units += 0.30;
    else if ('MW'.includes(ch)) units += 0.86;
    else if ('mw'.includes(ch)) units += 0.78;
    else if ('ILiljt1.,!:\'"|'.includes(ch)) units += 0.30;
    else if (ch >= 'A' && ch <= 'Z') units += 0.64;
    else if (ch >= 'a' && ch <= 'z') units += 0.54;
    else if (ch >= '0' && ch <= '9') units += 0.56;
    else units += 0.50;
  }
  return Math.max(size * 0.25, units * size * fontWidthScale(fontName));
}

function roundBoxPath(x0, y0, x1, y1, r) {
  const n = v => Math.round(v);
  return `m ${n(x0 + r)} ${n(y0)} l ${n(x1 - r)} ${n(y0)} b ${n(x1)} ${n(y0)} ${n(x1)} ${n(y0)} ${n(x1)} ${n(y0 + r)} ` +
    `l ${n(x1)} ${n(y1 - r)} b ${n(x1)} ${n(y1)} ${n(x1)} ${n(y1)} ${n(x1 - r)} ${n(y1)} ` +
    `l ${n(x0 + r)} ${n(y1)} b ${n(x0)} ${n(y1)} ${n(x0)} ${n(y1)} ${n(x0)} ${n(y1 - r)} ` +
    `l ${n(x0)} ${n(y0 + r)} b ${n(x0)} ${n(y0)} ${n(x0)} ${n(y0)} ${n(x0 + r)} ${n(y0)}`;
}

// Reconstruct a clean [{ w, s, e }] word timeline from ViraCut's stepped karaoke cues.
function cuesToWords(cues) {
  const words = [];
  for (const cue of (cues || [])) {
    if (!(cue.end > cue.start)) continue;
    const parts = String(cue.text || '').split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    if (cue.activeIndex === -1) {
      // No word timings (segment-level output, e.g. the Groq pipeline):
      // split the phrase into word tokens with timings interpolated by
      // character share, so grouping and width-fitting treat them like
      // ordinary words. The previous behaviour pushed the WHOLE phrase
      // as one token: it became a single group that could only shrink to
      // the 36px floor and still overflow the 1080px frame (~1,490px
      // wide for an 80-character phrase).
      const start = Number(cue.start), end = Number(cue.end);
      const totalChars = parts.reduce((a, p) => a + p.length, 0) || 1;
      let acc = 0;
      for (const part of parts) {
        const w = cleanWord(part);
        const s = start + (end - start) * (acc / totalChars);
        acc += part.length;
        const e = start + (end - start) * (acc / totalChars);
        if (w) words.push({ w, s, e });
      }
      continue;
    }
    const idx = Math.max(0, Math.min(parts.length - 1, Number(cue.activeIndex) || 0));
    const w = cleanWord(parts[idx]);
    if (!w) continue;
    const prev = words[words.length - 1];
    // Merge if same phrase-word stepped slightly, otherwise push new timed word
    if (prev && !prev.phrase && prev.w === w && Math.abs(cue.start - prev.e) < 0.03 && (cue.end - prev.s) < 0.15) {
      prev.e = cue.end;
    } else {
      words.push({ w, s: Number(cue.start), e: Number(cue.end) });
    }
  }
  words.sort((a, b) => a.s - b.s);
  for (let i = 0; i < words.length - 1; i++) {
    words[i].e = Math.max(words[i].s, Math.min(words[i].e, words[i + 1].s));
  }
  return words;
}

// A single token longer than ~24 chars (a merged ASR blob, a URL, a long
// hashtag) can exceed the line-width cap on its own even at the minimum
// font size. Chunk it into <=16-char pieces with subdivided timings so
// the fitter always has something it can legally place.
function chunkLongToken(w) {
  if (!w || w.w.length <= 24) return [w];
  const n = Math.ceil(w.w.length / 16);
  const span = (w.e - w.s) / n;
  const chunks = [];
  for (let i = 0; i < n; i++) {
    chunks.push({ w: w.w.slice(i * 16, (i + 1) * 16), s: w.s + span * i, e: w.s + span * (i + 1), phrase: w.phrase });
  }
  return chunks;
}

function groupWords(words, per) {
  const out = [];
  let cur = [];
  for (const w of (words || []).flatMap(chunkLongToken)) {
    if (w.phrase) {
      if (cur.length) out.push(cur);
      out.push([w]);
      cur = [];
      continue;
    }
    const charSum = cur.reduce((acc, item) => acc + item.w.length, 0) + w.w.length;
    const gap = cur.length ? w.s - cur[cur.length - 1].e : 0;
    const endsSentence = cur.length && /[.?!]$/.test(cur[cur.length - 1].w);
    if (cur.length && (cur.length >= per || charSum > 16 || gap > 0.45 || endsSentence)) {
      out.push(cur);
      cur = [];
    }
    cur.push(w);
  }
  if (cur.length) out.push(cur);
  return out;
}

export function buildLegacyCaptionAss(cues, contextFit = false, styleName = 'hormozi', _hookText = '', _hookColorAss = '&H00FFFFFF&', captionPlacement = 'bottom') {
  const st = CAPTION_STYLES[styleName] || CAPTION_STYLES.hormozi;
  const isTop = captionPlacement === 'top';
  const isMiddleHeading = !isTop && (contextFit || captionPlacement === 'middle');
  const isPodcastHeading = captionPlacement === 'podcast-heading';

  // Position Y on 1080x1920 canvas:
  // - Top third (explicit user choice, honoured on any layout): y=260
  // - 40/60 live split: seam is at y=768 -> place captions at y=812 (just below the 8px divider)
  // - Podcast split: seam is at y=960 -> place captions at y=995
  // - Lower-third: y=1400
  // - Standard VOD/bottom: safe lower third at y=1560
  const capY = isTop ? 260 : isPodcastHeading ? 995 : isMiddleHeading ? 812 : captionPlacement === 'lower-third' ? 1400 : 1560;
  const baseSize = isMiddleHeading ? Math.min(st.size, 88) : isPodcastHeading ? Math.min(st.size, 96) : st.size;
  const outlineThick = isMiddleHeading ? Math.max(st.outline, 7) : st.outline;

  const head = `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,${st.font},${baseSize},&H00${st.color},&H00${st.color},&H00000000,&H70000000,0,0,0,0,100,100,0,0,1,${outlineThick},${st.shadow},5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const words = cuesToWords(cues);
  if (!words.length) return head;

  const groups = groupWords(words, st.per);
  const events = [];

  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const gStart = Math.max(0, g[0].s);
    const nextGroupStart = gi + 1 < groups.length ? groups[gi + 1][0].s : Infinity;
    const gEnd = Math.min(g[g.length - 1].e + (g[0].phrase ? 0 : 0.25), nextGroupStart);
    if (gEnd - gStart < 0.02) continue;

    const texts = g.map(item => {
      const stripped = item.w.replace(/[.,;:]+$/, '') || item.w;
      return (st.upper || isMiddleHeading) ? stripped.toUpperCase() : stripped;
    });

    let size = baseSize;
    const calcGap = sz => sz * 0.28 + (2 * outlineThick + 6) * (sz / baseSize) + (st.anim === 'box' ? sz * 0.18 : 0);
    let gap = calcGap(size);
    let totalW = texts.reduce((acc, t) => acc + wordWidth(t, size, st.font), 0) + gap * (texts.length - 1);
    if (totalW > CAP_MAX_W) {
      size = Math.max(36, Math.floor(size * CAP_MAX_W / totalW));
      gap = calcGap(size);
      totalW = texts.reduce((acc, t) => acc + wordWidth(t, size, st.font), 0) + gap * (texts.length - 1);
    }

    let x = (W - totalW) / 2;
    if (st.bg) {
      const ch = size * 0.72;
      const px = size * 0.28;
      const py = ch * 0.55;
      const box = roundBoxPath(x - px, capY - ch / 2 - py, x + totalW + px, capY + ch / 2 + py, Math.min(size * 0.22, ch));
      events.push(`Dialogue: 0,${tsAss(gStart)},${tsAss(gEnd)},Cap,,0,0,0,,{\\an7\\pos(0,0)\\bord0\\shad0\\c&H${st.bgc}&\\p1}${box}{\\p0}`);
    }

    for (let i = 0; i < g.length; i++) {
      const w = g[i];
      const t = texts[i];
      const wd = wordWidth(t, size, st.font);
      const popMax = st.pop > 100 ? Math.max(104, Math.min(st.pop, 100 + Math.floor(2200 / Math.max(wd, 1)))) : 100;
      const cx = x + wd / 2;
      const pos = `\\an5\\pos(${Math.round(cx)},${Math.round(capY)})\\fs${size}`;
      x += wd + gap;

      const a = Math.max(gStart, w.s);
      const b = i + 1 < g.length ? Math.max(a, g[i + 1].s) : gEnd;
      const anim = st.anim;

      if (anim === 'none' || w.phrase) {
        events.push(`Dialogue: 1,${tsAss(gStart)},${tsAss(gEnd)},Cap,,0,0,0,,{${pos}\\c&H${st.color}&}${t}`);
        continue;
      }
      if (a - gStart >= 0.02) {
        events.push(`Dialogue: 1,${tsAss(gStart)},${tsAss(a)},Cap,,0,0,0,,{${pos}\\c&H${st.color}&}${t}`);
      }
      if (b - a >= 0.02) {
        if (anim === 'pop') {
          events.push(`Dialogue: 2,${tsAss(a)},${tsAss(b)},Cap,,0,0,0,,{${pos}\\c&H${st.active}&\\fscx94\\fscy94\\t(0,90,\\fscx${popMax}\\fscy${popMax})\\t(90,200,\\fscx${popMax - 5}\\fscy${popMax - 5})}${t}`);
        } else if (anim === 'box') {
          const ch = size * 0.72;
          const px = size * 0.16;
          const py = ch * 0.42;
          const box = roundBoxPath(cx - wd / 2 - px, capY - ch / 2 - py, cx + wd / 2 + px, capY + ch / 2 + py, Math.min(size * 0.16, ch));
          events.push(`Dialogue: 0,${tsAss(a)},${tsAss(b)},Cap,,0,0,0,,{\\an7\\pos(0,0)\\bord0\\shad0\\c&H${st.active}&\\p1}${box}{\\p0}`);
          events.push(`Dialogue: 2,${tsAss(a)},${tsAss(b)},Cap,,0,0,0,,{${pos}\\bord0\\shad0\\c&H${st.color}&}${t}`);
        } else {
          events.push(`Dialogue: 2,${tsAss(a)},${tsAss(b)},Cap,,0,0,0,,{${pos}\\c&H${st.active}&}${t}`);
        }
      }
      if (gEnd - b >= 0.02) {
        if (anim === 'pop') {
          events.push(`Dialogue: 1,${tsAss(b)},${tsAss(gEnd)},Cap,,0,0,0,,{${pos}\\c&H${st.color}&\\fscx${popMax - 5}\\fscy${popMax - 5}\\t(0,90,\\fscx100\\fscy100)}${t}`);
        } else {
          events.push(`Dialogue: 1,${tsAss(b)},${tsAss(gEnd)},Cap,,0,0,0,,{${pos}\\c&H${anim === 'fill' ? st.active : st.color}&}${t}`);
        }
      }
    }
  }

  return head + events.join('\n') + '\n';
}

const premiumStyles = {
  viral: { font: 'Poppins ExtraBold', size: 87, active: '64DDFF', upper: true, outline: 5 },
  premium: { font: 'Archivo Black', size: 64, active: 'FFFFFF', upper: false, outline: 3 },
  dynamic: { font: 'Poppins ExtraBold', size: 80, active: 'ECD49E', upper: false, outline: 5 },
  modern: { font: 'Bebas Neue', size: 68, active: 'C8F4FF', upper: false, outline: 4 },
  gaming: { font: 'Anton', size: 96, active: '8EFF70', upper: true, outline: 6 },
  hinglish: { font: 'Poppins ExtraBold', size: 78, active: '8BD8FF', upper: false, outline: 5 },
};
const aliases = {
  hormozi: 'viral', bounce: 'dynamic', hype: 'gaming', mrbeast: 'viral',
  box: 'dynamic', fill: 'modern', neon: 'gaming', twowords: 'dynamic',
  word: 'dynamic', clean: 'modern', podcast: 'modern', whitecard: 'premium', minimal: 'premium',
};

export function captionPresentation(cue, styleName, placement = 'bottom') {
  const key = Object.hasOwn(aliases, styleName) ? aliases[styleName] : styleName;
  const st = Object.hasOwn(premiumStyles, key) ? premiumStyles[key] : premiumStyles.viral;
  const text = cleanWord(cue.text);
  const layout = cleanWord(cue.layoutText) || text;
  const hindi = /[\u0900-\u097f]/u.test(layout);
  const font = hindi ? 'Noto Sans Devanagari' : st.font;
  const words = (st.upper ? layout.toUpperCase() : layout).split(/\s+/).filter(Boolean);
  const visible = cue.activeIndex === -1 || !cue.layoutText ? words.length : text.split(/\s+/).length;
  const widths = words.map(word => wordWidth(word, st.size, font));
  const width = (start, end) => widths.slice(start, end).reduce((sum, n) => sum + n, 0) + Math.max(0, end - start - 1) * st.size * 0.32;
  let split = words.length;
  if (words.length > 1 && width(0, split) > 820) {
    for (let i = 1, best = Infinity; i < words.length; i++) {
      const max = Math.max(width(0, i), width(i, words.length));
      if (max < best) { best = max; split = i; }
    }
  }
  const size = Math.max(1, Math.floor(st.size * Math.min(1, 820 / Math.max(1, width(0, split), width(split, words.length)))));
  const rgb = bgr => '#' + bgr.match(/../g).reverse().join('');
  return {
    words, visible, split, size, font, outline: st.outline, color: '#ffffff',
    highlight: rgb(st.active), active: st.active === 'FFFFFF' ? -1 : Number(cue.activeIndex ?? -1),
    y: placement === 'top' ? 280 : placement === 'podcast-heading' ? 1040 : placement === 'middle' ? 850 : placement === 'lower-third' ? 1380 : 1510,
  };
}

export function buildPeakCutAss(cues, contextFit = false, styleName = 'hormozi', _hookText, _hookColor, placement = 'bottom') {
  const head = buildLegacyCaptionAss([], contextFit, styleName);
  const events = [];
  for (const cue of cues || []) {
    if (!(cue.end > cue.start) || tsAss(cue.start) === tsAss(cue.end)) continue;
    const p = captionPresentation(cue, styleName, placement);
    if (!p.words.length) continue;
    const bgr = p.highlight.slice(1).match(/../g).reverse().join('');
    const text = p.words.map((word, i) => {
      const alpha = i >= p.visible ? '\\alpha&HFF&' : '\\alpha&H00&';
      const color = i === p.active ? `FFFFFF&\\t(0,90,\\c&H${bgr}&)` : 'FFFFFF&';
      return (i === p.split ? '\\N' : i ? ' ' : '') + `{${alpha}\\c&H${color}}${word}`;
    }).join('');
    events.push(`Dialogue: 0,${tsAss(cue.start)},${tsAss(cue.end)},Cap,,0,0,0,,{\\an5\\pos(540,${p.y})\\fn${p.font}\\fs${p.size}\\bord${p.outline}\\shad0}${text}`);
  }
  return head + events.join('\n') + '\n';
}
