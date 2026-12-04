// Interpreter discovery without developer-specific absolute paths.
//
// The previous code hard-coded C:\clipper\.venv\Scripts\python.exe into two
// call sites. That is a single-workstation path: it silently changes behaviour
// on any host that happens to have it, and it documents nothing for other
// developers or for the container (which uses /usr/bin/python3).
//
// Order of precedence:
//   1. CLIPSTREAM_PYTHON                explicit operator choice (Docker sets it)
//   2. <repo>/.venv                     a checked-out virtualenv, if present
//   3. python3 (POSIX) / python (Windows)
//
// The consumer's python must provide the media dependencies (numpy, opencv)
// used by camera_worker.py / asr_worker.py; the Dockerfile and CI install them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function venvPythonCandidates(root = REPO_ROOT) {
  return [
    path.join(root, '.venv', 'Scripts', 'python.exe'),
    path.join(root, '.venv', 'bin', 'python3'),
    path.join(root, '.venv', 'bin', 'python'),
    path.join(root, 'venv', 'Scripts', 'python.exe'),
    path.join(root, 'venv', 'bin', 'python3'),
  ];
}

export function resolvePythonExecutable(env = process.env, options = {}) {
  const exists = options.exists || (p => { try { return fs.existsSync(p); } catch { return false; } });
  const platform = options.platform || process.platform;
  const root = options.root || REPO_ROOT;

  const configured = String(env?.CLIPSTREAM_PYTHON ?? '').trim();
  if (configured) {
    // An operator-supplied path is authoritative: either an absolute/relative
    // executable path or a bare command resolved through PATH by execFile.
    return { command: configured, source: 'CLIPSTREAM_PYTHON', verified: path.isAbsolute(configured) ? exists(configured) : true };
  }

  for (const candidate of venvPythonCandidates(root)) {
    if (exists(candidate)) return { command: candidate, source: 'repo-venv', verified: true };
  }

  return { command: platform === 'win32' ? 'python' : 'python3', source: 'system', verified: true };
}

export function pythonExecutablePath(env = process.env, options = {}) {
  return resolvePythonExecutable(env, options).command;
}
