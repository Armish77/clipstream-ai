import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { buildPeakCutAss } from '../server/captions.js';

const root = '/evidence';
const run = (bin, args) => execFileSync(bin, args, { maxBuffer: 24 * 1024 * 1024 });
const fixtures = [
  { id: 'english', mode: 'english', chunks: [['en', 'Today we are going to the park. The weather is beautiful.']] },
  { id: 'hindi', mode: 'hi', chunks: [['hi', 'आज मौसम बहुत अच्छा है। हम आज पार्क में जाएंगे।']] },
  { id: 'hinglish', mode: 'hinglish', chunks: [['hi', 'आज मौसम बहुत अच्छा है।'], ['en', 'Let us play cricket today.'], ['hi', 'मुझे क्रिकेट पसंद है।']] },
];
const words = text => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
function distance(a, b) {
  let previous = b.map((_, i) => i + 1);
  previous.unshift(0);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) {
      next.push(Math.min(previous[j + 1] + 1, next[j] + 1, previous[j] + Number(a[i] !== b[j])));
    }
    previous = next;
  }
  return previous[b.length];
}
const summary = [];
const font = run('fc-match', ['-f', '%{family}', 'Noto Sans Devanagari:charset=0915']).toString();
assert.match(font, /Noto Sans Devanagari/);
for (const { id, mode, chunks } of fixtures) {
  const reference = chunks.map(([, text]) => text).join(' ');
  const inputs = chunks.flatMap(([voice, text], i) => {
    const filename = root + '/' + id + '-' + i + '.wav';
    run('espeak-ng', ['-v', voice, '-s', '145', '-w', filename, text]);
    return ['-i', filename];
  });
  const inputLabels = chunks.map((_, i) => '[' + i + ':a]').join('');
  const audio = root + '/' + id + '.wav';
  run('ffmpeg', ['-v', 'error', ...inputs, '-filter_complex', inputLabels + 'concat=n=' + chunks.length + ':v=0:a=1,adelay=800,apad=pad_dur=0.4', audio]);
  const silence = execFileSync('sh', ['-c', 'ffmpeg -hide_banner -i "$1" -af silencedetect=n=-35dB:d=0.25 -f null - 2>&1', 'sh', audio]).toString();
  const onset = Number(silence.match(/silence_end: ([\d.]+)/)?.[1]);
  const raw = run('env', ['CLIPSTREAM_ASR_BACKEND=local', 'CLIPSTREAM_ASR_MODEL=small', 'CUDA_VISIBLE_DEVICES=', 'python3', 'server/asr_worker.py', audio, mode]);
  const asr = JSON.parse(raw);
  assert.ok(asr.segments.length, id);
  const actual = asr.segments.map(segment => segment.text).join(' ');
  const detected = asr.segments[0].words?.[0]?.start ?? asr.segments[0].start;
  assert.ok(Number.isFinite(onset) && Number.isFinite(detected));
  const ass = root + '/' + id + '.ass';
  writeFileSync(ass, buildPeakCutAss(asr.segments.map(segment => ({...segment, activeIndex: -1})), false, 'modern'));
  const graphic = root + '/' + id + '.png';
  const log = root + '/' + id + '-render.log';
  run('sh', ['-ec', 'ffmpeg -hide_banner -loglevel verbose -f lavfi -i color=black:s=540x960:r=25 -vf "ass=$1:fontsdir=server/fonts" -ss "$2" -frames:v 1 -threads 1 "$3" >"$4" 2>&1', 'sh', ass, String(detected + 0.2), graphic, log]);
  if (id === 'hindi') {
    const renderLog = readFileSync(log, 'utf8');
    assert.match(renderLog, /fontselect:.*NotoSansDevanagari/i);
    assert.doesNotMatch(renderLog, /Glyph 0x[\da-f]+ not found/i);
  }
  const decoded = run('ffmpeg', ['-v', 'error', '-i', graphic, '-vf', 'format=gray', '-f', 'rawvideo', '-']);
  assert.ok(decoded.some(pixel => pixel > 80), id + ' must have drawn caption pixels');
  const edits = distance(words(reference), words(actual));
  const row = { id, model: asr.model, reference, actual, edits, referenceWords: words(reference).length,
    wordErrorRate: edits / words(reference).length, onsetSeconds: onset, firstWordSeconds: detected, onsetErrorSeconds: detected - onset };
  summary.push(row);
  writeFileSync(root + '/metrics.json', JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(row));
}
