// Explicit OpenCV (cv2) dependency detection (D5).
//
// face_worker.py imports cv2 at module top, so on a machine without
// opencv-python-headless every director-auto-gate end-to-end test hard-failed
// with ModuleNotFoundError instead of skipping like the real-Postgres /
// yt-dlp tests do. OpenCV is nevertheless MANDATORY in production: the
// Dockerfile pins opencv-python-headless and CI installs it. So the rule is:
//
//   - cv2 present                       -> run the real detector tests.
//   - cv2 absent, ordinary local run    -> skip them, with an explicit reason.
//   - cv2 absent, production validation -> FAIL. A production-validation run
//     (CLIPVORO_PRODUCTION_VALIDATION=1, set by CI and the docker-verify
//     workflow) must never go green by silently skipping the face pipeline.
//
// This helper is the single place that probes and decides, so tests and any
// future boot/validation check share one definition of "available".
import { spawnSync } from 'node:child_process';
import { pythonExecutablePath } from './python-runtime.js';

export const PRODUCTION_VALIDATION_ENV = 'CLIPVORO_PRODUCTION_VALIDATION';

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export function productionValidationEnabled(env = process.env) {
  return TRUTHY.has(String(env?.[PRODUCTION_VALIDATION_ENV] ?? '').trim().toLowerCase());
}

// Probe `import cv2` with the same interpreter the server would use for
// face_worker.py (CLIPSTREAM_PYTHON / repo venv / system python3).
// `run` is injectable for unit tests; it must return { status, stdout, stderr }.
export function probeOpenCv({ env = process.env, run = null, timeoutMs = 30000 } = {}) {
  const python = pythonExecutablePath(env);
  const exec = run || ((cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs }));
  let result;
  try {
    result = exec(python, ['-c', 'import cv2; print(cv2.__version__)']);
  } catch (error) {
    return { available: false, python, version: null, error: String(error?.message || error) };
  }
  if (result?.error) {
    return { available: false, python, version: null, error: String(result.error.message || result.error) };
  }
  if (result?.status === 0) {
    return { available: true, python, version: String(result.stdout || '').trim() || null, error: null };
  }
  const detail = String(result?.stderr || result?.stdout || '').trim().split('\n').filter(Boolean).pop()
    || `exit ${result?.status}`;
  return { available: false, python, version: null, error: detail };
}

// Pure gate decision, unit-testable without a Python environment.
export function evaluateOpenCvGate({ probe, env = process.env } = {}) {
  const productionValidation = productionValidationEnabled(env);
  if (probe?.available) {
    return {
      action: 'run',
      productionValidation,
      reason: `OpenCV (cv2 ${probe.version || 'unknown version'}) available via ${probe.python}`,
    };
  }
  const missing = `OpenCV (cv2) not available via ${probe?.python || 'python3'}: ${probe?.error || 'import failed'}`;
  if (productionValidation) {
    return {
      action: 'fail',
      productionValidation,
      reason: `${missing}. OpenCV is mandatory in production validation ` +
        `(${PRODUCTION_VALIDATION_ENV}=1): install the pinned opencv-python-headless ` +
        'from the Dockerfile/CI instead of skipping the face pipeline.',
    };
  }
  return {
    action: 'skip',
    productionValidation,
    reason: `${missing}. Skipping OpenCV-dependent tests locally; ` +
      `set ${PRODUCTION_VALIDATION_ENV}=1 to make this a hard failure (CI/docker-verify do).`,
  };
}

let cachedGate = null;

// Probe once per process and return the gate decision.
export function openCvGate({ env = process.env, run = null } = {}) {
  if (!cachedGate || run) {
    const probe = probeOpenCv({ env, run });
    cachedGate = { probe, ...evaluateOpenCvGate({ probe, env }) };
  }
  return cachedGate;
}

// For production-validation entry points: throw (fail) rather than skip.
export function assertOpenCvForProductionValidation({ env = process.env, run = null } = {}) {
  const gate = openCvGate({ env, run });
  if (gate.action === 'fail') throw new Error(gate.reason);
  return gate;
}
