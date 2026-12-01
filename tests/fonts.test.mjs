// Regression pin for the P8 font fix: server/fonts/Anton-Regular.ttf and
// Poppins-ExtraBold.ttf were byte-identical copies of DejaVu Sans Bold, so
// every caption style naming 'Anton' or 'Poppins ExtraBold' silently
// rendered in DejaVu. These tests parse the sfnt name tables (no deps) and
// assert each bundled file actually is the family its filename claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FONTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'fonts');

function readFont(file) {
  const buf = fs.readFileSync(path.join(FONTS_DIR, file));
  const numTables = buf.readUInt16BE(4);
  const tables = {};
  for (let i = 0; i < numTables; i++) {
    const off = 12 + i * 16;
    tables[buf.toString('latin1', off, off + 4)] = { offset: buf.readUInt32BE(off + 8) };
  }
  const nameOff = tables.name.offset;
  const count = buf.readUInt16BE(nameOff + 2);
  const stringOff = buf.readUInt16BE(nameOff + 4);
  const names = {};
  for (let i = 0; i < count; i++) {
    const rec = nameOff + 6 + i * 12;
    const platform = buf.readUInt16BE(rec);
    const nameId = buf.readUInt16BE(rec + 6);
    const len = buf.readUInt16BE(rec + 8);
    const off = buf.readUInt16BE(rec + 10);
    if (nameId !== 1 && nameId !== 4) continue;
    const raw = buf.subarray(nameOff + stringOff + off, nameOff + stringOff + off + len);
    if (platform === 0 || platform === 3) {
      // sfnt strings for Unicode/Windows platforms are UTF-16BE; swap to LE.
      const swapped = Buffer.alloc(raw.length);
      for (let j = 0; j + 1 < raw.length; j += 2) { swapped[j] = raw[j + 1]; swapped[j + 1] = raw[j]; }
      names[nameId] = swapped.toString('utf16le').replace(/\0/g, '');
    } else {
      names[nameId] = raw.toString('latin1');
    }
  }
  const os2 = tables['OS/2'].offset;
  return { names, weight: buf.readUInt16BE(os2 + 4), bytes: buf };
}

test('Anton-Regular.ttf really is Anton', () => {
  const f = readFont('Anton-Regular.ttf');
  assert.equal(f.names[1], 'Anton');
  assert.equal(f.names[4], 'Anton Regular');
  assert.equal(f.weight, 400);
});

test('Poppins-ExtraBold.ttf really is Poppins ExtraBold (weight 800)', () => {
  const f = readFont('Poppins-ExtraBold.ttf');
  assert.equal(f.names[1], 'Poppins ExtraBold');
  assert.equal(f.names[4], 'Poppins ExtraBold');
  assert.equal(f.weight, 800);
});

test('the two caption fonts are not the same file and neither is DejaVu', () => {
  const a = readFont('Anton-Regular.ttf');
  const p = readFont('Poppins-ExtraBold.ttf');
  assert.ok(!a.bytes.equals(p.bytes), 'font files must differ');
  assert.ok(!/DejaVu/i.test(a.names[4] || ''), 'Anton file must not be DejaVu');
  assert.ok(!/DejaVu/i.test(p.names[4] || ''), 'Poppins file must not be DejaVu');
});

// The remaining three caption-style families were never bundled at all:
// 'Poppins Black' (box, whitecard), 'Titan One' (fill, neon) and
// 'Luckiest Guy' (twowords, word) silently fell back to a system font in
// libass AND in the browser preview. They are now bundled from the
// official google/fonts repo (Poppins Black + Titan One: OFL 1.1;
// Luckiest Guy: Apache 2.0 — it lives under apache/ in that repo).
test('Poppins-Black.ttf really is Poppins Black (weight 900)', () => {
  const f = readFont('Poppins-Black.ttf');
  assert.equal(f.names[1], 'Poppins Black');
  assert.equal(f.names[4], 'Poppins Black');
  assert.equal(f.weight, 900);
});

test('TitanOne-Regular.ttf really is Titan One (weight 400)', () => {
  const f = readFont('TitanOne-Regular.ttf');
  assert.equal(f.names[1], 'Titan One');
  assert.equal(f.names[4], 'Titan One');
  assert.equal(f.weight, 400);
});

test('LuckiestGuy-Regular.ttf really is Luckiest Guy (weight 400)', () => {
  const f = readFont('LuckiestGuy-Regular.ttf');
  assert.equal(f.names[1], 'Luckiest Guy');
  assert.equal(f.weight, 400);
});

// P2: the premiumStyles 'premium' and 'modern' entries named the
// placeholder 'DejaVu Sans'. They now name genuine bundled families from
// the official google/fonts repo (both OFL 1.1, licence files shipped):
// 'Archivo Black' (premium) and 'Bebas Neue' (modern).
test('ArchivoBlack-Regular.ttf really is Archivo Black (weight 400)', () => {
  const f = readFont('ArchivoBlack-Regular.ttf');
  assert.equal(f.names[1], 'Archivo Black');
  assert.equal(f.names[4], 'Archivo Black Regular');
  assert.equal(f.weight, 400);
});

test('BebasNeue-Regular.ttf really is Bebas Neue (weight 400)', () => {
  const f = readFont('BebasNeue-Regular.ttf');
  assert.equal(f.names[1], 'Bebas Neue');
  assert.equal(f.names[4], 'Bebas Neue Regular');
  assert.equal(f.weight, 400);
});

test('premiumStyles names only bundled genuine fonts — no DejaVu placeholder', async () => {
  const src = fs.readFileSync(path.join(FONTS_DIR, '..', 'captions.js'), 'utf8');
  assert.ok(!src.includes("font: 'DejaVu Sans'"), 'premiumStyles must not name DejaVu Sans');
  assert.ok(src.includes("premium: { font: 'Archivo Black'"), 'premium style uses Archivo Black');
  assert.ok(src.includes("modern: { font: 'Bebas Neue'"), 'modern style uses Bebas Neue');
  for (const lic of ['OFL-ArchivoBlack.txt', 'OFL-BebasNeue.txt']) {
    const text = fs.readFileSync(path.join(FONTS_DIR, lic), 'utf8');
    assert.ok(text.includes('SIL Open Font License'), `${lic} is the OFL licence`);
  }
});

test('all seven bundled caption fonts are distinct files, none is DejaVu', () => {
  const files = ['Anton-Regular.ttf', 'Poppins-ExtraBold.ttf', 'Poppins-Black.ttf', 'TitanOne-Regular.ttf', 'LuckiestGuy-Regular.ttf', 'ArchivoBlack-Regular.ttf', 'BebasNeue-Regular.ttf'];
  const fonts = files.map(f => readFont(f));
  for (let i = 0; i < fonts.length; i++) {
    assert.ok(!/DejaVu/i.test(fonts[i].names[4] || ''), `${files[i]} must not be DejaVu`);
    for (let j = i + 1; j < fonts.length; j++) {
      assert.ok(!fonts[i].bytes.equals(fonts[j].bytes), `${files[i]} and ${files[j]} must differ`);
    }
  }
});
