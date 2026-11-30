import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createAuthManager } from '../server/auth.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-access-'));
const auth = createAuthManager(dir);
const P = '/downloads/clip-abc123.mp4';

test('signed media URL verifies for its own path', () => {
  const { exp, sig } = auth.signMediaAccess(P);
  assert.equal(auth.verifyMediaAccess(P, exp, sig), true);
  assert.equal(auth.verifyMediaAccess(P, String(exp), sig), true);
});

test('signature does not transfer to another file', () => {
  const { exp, sig } = auth.signMediaAccess(P);
  assert.equal(auth.verifyMediaAccess('/downloads/other.mp4', exp, sig), false);
  assert.equal(auth.verifyMediaAccess('/exports/clip-abc123.mp4', exp, sig), false);
});

test('expired or tampered signatures are rejected', () => {
  const { exp, sig } = auth.signMediaAccess(P, -1000); // already expired
  assert.equal(auth.verifyMediaAccess(P, exp, sig), false);
  const good = auth.signMediaAccess(P);
  assert.equal(auth.verifyMediaAccess(P, good.exp, good.sig.slice(0, -2) + 'xx'), false);
  assert.equal(auth.verifyMediaAccess(P, '', ''), false);
  assert.equal(auth.verifyMediaAccess(P, null, null), false);
});
