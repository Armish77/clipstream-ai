import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAuthManager } from '../server/auth.js';

test('adult-ads 18+ attestation does not restrict registration and persists per user', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipvoro-attest-'));
  const auth = createAuthManager(dir);

  const user = await auth.registerUser('free_user@example.com', 'StrongPass123!', 'Free User');
  assert.equal(user.adultAdsAttested, false);
  assert.equal(user.adultAdsAttestedAt, null);

  const attested = await auth.setAdultAdsAttestation(user.id, true);
  assert.equal(attested.adultAdsAttested, true);
  assert.ok(attested.adultAdsAttestedAt);

  const authReloaded = createAuthManager(dir);
  const loggedIn = await authReloaded.loginUser('free_user@example.com', 'StrongPass123!');
  assert.equal(loggedIn.adultAdsAttested, true);

  const revoked = await authReloaded.setAdultAdsAttestation(user.id, false);
  assert.equal(revoked.adultAdsAttested, false);
  assert.equal(revoked.adultAdsAttestedAt, null);
});

test('Adsterra general-audience gate remains false and all 4 placement IDs are preserved', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
  assert.match(html, /const CLIPVORO_AD_INVENTORY_APPROVED_FOR_GENERAL_AUDIENCE = false;/);
  for (const id of [
    '1160e5926c49635600245b9ce982bbaf',
    '73a6b848ee5b6a7de566c244bbc36700',
    'f4379286237334008fed312bc8e9e955',
    '0bffd9815cea3c51cf3bcf5cbecd05a3',
    'adult-ads-attestation-checkbox',
    'submitAdultAdsAttestation',
    'clipvoroServerAdEligible',
  ]) {
    assert.ok(html.includes(id), `Missing expected UI/ad token ${id}`);
  }
  const srv = fs.readFileSync(path.join(process.cwd(), 'server', 'index.js'), 'utf8');
  assert.match(srv, /typeof p\.attested !== 'boolean'/);
});
