// D5: explicit OpenCV detection. cv2 is mandatory in production (pinned in
// the Dockerfile, installed in CI) but absent on some dev machines, where
// the director-auto-gate tests used to hard-fail. The gate must:
//   run  when cv2 imports,
//   skip (explicit reason) when it does not, in an ordinary local run,
//   FAIL when it does not and CLIPVORO_PRODUCTION_VALIDATION=1 (CI and
//   docker-verify set it, so production validation can never skip silently).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  probeOpenCv,
  evaluateOpenCvGate,
  productionValidationEnabled,
  assertOpenCvForProductionValidation,
} from '../server/opencv-detection.js';

const present = { available: true, python: 'python3', version: '4.14.0', error: null };
const absent = { available: false, python: 'python3', version: null, error: "ModuleNotFoundError: No module named 'cv2'" };

test('production validation flag parses only explicit truthy values', () => {
  for (const v of ['1', 'true', 'YES', ' on ']) {
    assert.equal(productionValidationEnabled({ CLIPVORO_PRODUCTION_VALIDATION: v }), true, v);
  }
  for (const v of [undefined, '', '0', 'false', 'no', 'off']) {
    assert.equal(productionValidationEnabled({ CLIPVORO_PRODUCTION_VALIDATION: v }), false, String(v));
  }
});

test('gate: cv2 present runs in both modes', () => {
  assert.equal(evaluateOpenCvGate({ probe: present, env: {} }).action, 'run');
  assert.equal(evaluateOpenCvGate({ probe: present, env: { CLIPVORO_PRODUCTION_VALIDATION: '1' } }).action, 'run');
});

test('gate: cv2 absent skips locally with an explicit reason', () => {
  const gate = evaluateOpenCvGate({ probe: absent, env: {} });
  assert.equal(gate.action, 'skip');
  assert.match(gate.reason, /cv2/);
  assert.match(gate.reason, /CLIPVORO_PRODUCTION_VALIDATION/);
});

test('gate: cv2 absent FAILS production validation (mandatory in prod)', () => {
  const gate = evaluateOpenCvGate({ probe: absent, env: { CLIPVORO_PRODUCTION_VALIDATION: '1' } });
  assert.equal(gate.action, 'fail');
  assert.match(gate.reason, /mandatory in production validation/);
  assert.throws(
    () => assertOpenCvForProductionValidation({
      env: { CLIPVORO_PRODUCTION_VALIDATION: '1', CLIPSTREAM_PYTHON: 'python3' },
      run: () => ({ status: 1, stdout: '', stderr: "ModuleNotFoundError: No module named 'cv2'" }),
    }),
    /mandatory in production validation/,
  );
});

test('probe: parses version on success and captures the import error on failure', () => {
  const ok = probeOpenCv({
    env: { CLIPSTREAM_PYTHON: 'python3' },
    run: (cmd, args) => {
      assert.equal(cmd, 'python3');
      assert.match(args[1], /import cv2/);
      return { status: 0, stdout: '4.14.0\n', stderr: '' };
    },
  });
  assert.deepEqual(ok, { available: true, python: 'python3', version: '4.14.0', error: null });

  const missing = probeOpenCv({
    env: { CLIPSTREAM_PYTHON: '/nonexistent/python' },
    run: () => ({ status: 1, stdout: '', stderr: "Traceback...\nModuleNotFoundError: No module named 'cv2'" }),
  });
  assert.equal(missing.available, false);
  assert.match(missing.error, /No module named 'cv2'/);
});

test('probe: real interpreter result is consistent with the gate for this machine', () => {
  const probe = probeOpenCv();
  assert.equal(typeof probe.available, 'boolean');
  const local = evaluateOpenCvGate({ probe, env: {} });
  const prod = evaluateOpenCvGate({ probe, env: { CLIPVORO_PRODUCTION_VALIDATION: '1' } });
  if (probe.available) {
    assert.equal(local.action, 'run');
    assert.equal(prod.action, 'run');
  } else {
    assert.equal(local.action, 'skip', 'absent cv2 must skip locally, not hard-fail');
    assert.equal(prod.action, 'fail', 'absent cv2 must fail production validation');
  }
});
