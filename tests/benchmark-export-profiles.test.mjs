// D4 regression: `npm run bench:export` pointed at benchmark/export-profiles.mjs
// while benchmark/ was absent (MODULE_NOT_FOUND). Pin that the script exists,
// parses, answers --help, and that its pure helpers behave. The full
// benchmark run (real encodes) is deliberately NOT part of the suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '..');
const script = path.join(repo, 'benchmark', 'export-profiles.mjs');

test('bench:export target exists and package.json points at it', () => {
  assert.ok(fs.existsSync(script), 'benchmark/export-profiles.mjs must exist');
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['bench:export'], 'node benchmark/export-profiles.mjs');
});

test('benchmark script parses (node --check) and --help works without booting a server', async () => {
  await run(process.execPath, ['--check', script], { timeout: 30000 });
  const { stdout } = await run(process.execPath, [script, '--help'], { timeout: 30000 });
  assert.match(stdout, /export-profile benchmark/);
  for (const profile of ['standard', 'high', 'low']) assert.match(stdout, new RegExp(profile));
  assert.match(stdout, /--smoke/);
});

test('parseArgs defaults to all profiles and rejects invalid input clearly', async () => {
  const { parseArgs, BENCH_PROFILES, stubCaptions } = await import('../benchmark/export-profiles.mjs');
  assert.deepEqual(parseArgs([]).profiles, [...BENCH_PROFILES]);
  assert.deepEqual(parseArgs(['--profiles', 'low,standard']).profiles, ['low', 'standard']);
  assert.throws(() => parseArgs(['--profiles', 'ultra']), /Unknown profile/);
  assert.throws(() => parseArgs(['--duration', '5']), /15–60/);
  assert.throws(() => parseArgs(['--nope']), /Unknown argument/);
  const captions = stubCaptions(15);
  assert.ok(captions.length > 10, 'stub captions cover the clip');
  assert.ok(captions.every(c => c.end > c.start && c.end <= 15 && c.text), 'caption timings are sane');
});
