// D1: explicit quality:'high' under LOW_MEMORY=1 peaked at 548 MB RSS in QA,
// above the 512 MB hosted cap, while standard (same 1080x1920@30, CRF 23)
// peaked at 397 MB with SSIM 0.9966 vs high. High must therefore be
// restricted on low-memory hosts, truthfully reported as standard, and the
// UI selector must not keep promising/selecting high there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import {
  resolveExportProfile,
  resolveExportQuality,
  exportQualityCapability,
} from '../server/export-profiles.js';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const server = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('explicit high is downgraded to standard Full HD under LOW_MEMORY=1', () => {
  for (const requested of ['high', 'HIGH', ' high ']) {
    const p = resolveExportProfile(requested, { LOW_MEMORY: '1' });
    assert.equal(p.name, 'standard');
    assert.equal(p.width, 1080);
    assert.equal(p.height, 1920);
    assert.equal(p.fps, 30);
    assert.equal(p.crf, 23);
    assert.equal(p.threads, 2);
  }
});

test('high remains available when LOW_MEMORY is unset (RENDER alone unchanged)', () => {
  assert.equal(resolveExportProfile('high', {}).name, 'high');
  assert.equal(resolveExportProfile('high', { LOW_MEMORY: '0' }).name, 'high');
  // Pre-existing contract (export-quality-field.test.mjs): RENDER without
  // LOW_MEMORY does not restrict an explicit high request.
  assert.equal(resolveExportProfile('high', { RENDER: 'true' }).name, 'high');
  assert.equal(resolveExportProfile('low', { LOW_MEMORY: '1' }).name, 'low');
  assert.equal(resolveExportProfile('standard', { LOW_MEMORY: '1' }).name, 'standard');
});

test('quality decision truthfully reports the downgrade', () => {
  const d = resolveExportQuality('high', { LOW_MEMORY: '1' });
  assert.equal(d.requestedQuality, 'high');
  assert.equal(d.quality, 'standard');
  assert.equal(d.profile.name, 'standard');
  assert.equal(d.qualityDowngraded, true);
  assert.match(d.qualityDowngradeReason, /LOW_MEMORY/);

  const ok = resolveExportQuality('high', {});
  assert.equal(ok.quality, 'high');
  assert.equal(ok.qualityDowngraded, false);
  assert.equal(ok.qualityDowngradeReason, null);

  const auto = resolveExportQuality(undefined, { LOW_MEMORY: '1' });
  assert.equal(auto.quality, 'standard');
  assert.equal(auto.qualityDowngraded, false);
});

test('capability tells the UI high is unavailable under LOW_MEMORY=1', () => {
  assert.deepEqual(exportQualityCapability({ LOW_MEMORY: '1' }), {
    lowMemory: true,
    highAvailable: false,
    defaultQuality: 'standard',
    maxQuality: 'standard',
  });
  assert.deepEqual(exportQualityCapability({}), {
    lowMemory: false,
    highAvailable: true,
    defaultQuality: 'high',
    maxQuality: 'high',
  });
});

test('server exposes capability and reports effective quality on the job', () => {
  assert.ok(server.includes('exportQuality: exportQualityCapability(process.env)'),
    '/api/health must expose the export-quality capability');
  assert.ok(server.includes('quality: exportQualityDecision.quality'),
    'export job/response must carry the effective quality');
  assert.ok(server.includes('qualityDowngraded: exportQualityDecision.qualityDowngraded'),
    'export job/response must flag a downgrade');
  assert.ok(server.includes('qualityProfile: exportProfile.name'),
    'existing qualityProfile field stays and reflects the effective profile');
});

test('frontend disables/labels high and selects standard when restricted', () => {
  assert.ok(html.includes('applyExportQualityCapability(data.exportQuality)'),
    'UI must apply the server capability from /api/health');
  assert.ok(html.includes("highOption.disabled = true"),
    'high option must be disabled when unavailable');
  assert.ok(html.includes('unavailable on this host'),
    'high option label must say it is unavailable');
  assert.ok(html.includes("qualityEl.value = 'standard'"),
    'selector must fall back to standard when high was selected');
});
