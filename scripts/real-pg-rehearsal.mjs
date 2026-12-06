#!/usr/bin/env node
// Real-PostgreSQL rehearsal runner (zero cost, no Docker, no system install).
//
//   node scripts/real-pg-rehearsal.mjs
//
// Starts a throwaway PostgreSQL 17 from the npm-bundled binaries in a temp
// directory, runs tests/wallet-real-postgres.test.mjs against it, then stops it
// and deletes the data directory. The project's dependencies are untouched:
// `embedded-postgres` is only needed on the machine running the rehearsal:
//
//   npm i --no-save --prefix .. embedded-postgres@17.12.0-beta.19
//   # or point EMBEDDED_PG_MODULE at an install outside the repository
//
// Nothing connects to production: the server listens on loopback and the port
// is chosen per run.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadEmbeddedPostgres() {
  const candidates = [
    process.env.EMBEDDED_PG_MODULE,
    'embedded-postgres',
    path.join(ROOT, '..', 'node_modules', 'embedded-postgres'),
    path.join(os.tmpdir(), 'cv2-pg', 'node_modules', 'embedded-postgres'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const mod = await import(candidate.startsWith('/') || candidate.includes(':') ? `file://${candidate.replace(/\\/g, '/')}/dist/index.js` : candidate);
      const EmbeddedPostgres = mod.default || mod;
      if (typeof EmbeddedPostgres === 'function') return EmbeddedPostgres;
    } catch { /* try next candidate */ }
  }
  console.error([
    'embedded-postgres is not installed, so the rehearsal cannot start a database.',
    'Install it outside the repository and re-run:',
    '  npm i --prefix /tmp/cv2-pg embedded-postgres@17.12.0-beta.19',
    '  EMBEDDED_PG_MODULE=/tmp/cv2-pg/node_modules/embedded-postgres node scripts/real-pg-rehearsal.mjs',
  ].join('\n'));
  process.exit(2);
}

const EmbeddedPostgres = await loadEmbeddedPostgres();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viracut-pg-'));
const port = 55000 + Math.floor(Math.random() * 800);
const database = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: 'postgres',
  password: 'postgres',
  port,
  persistent: false,
  onLog: () => {},
});

let exitCode = 2;
try {
  await database.initialise();
  await database.start();
  const url = `postgres://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`;
  console.log(`🗄️  Rehearsal PostgreSQL ready on 127.0.0.1:${port}`);
  exitCode = await new Promise(resolve => {
    const child = spawn(process.execPath, ['--test', '--test-concurrency=1', 'tests/wallet-real-postgres.test.mjs'], {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, REAL_PG_DATABASE_URL: url },
    });
    child.on('exit', code => resolve(code ?? 1));
  });
} finally {
  await database.stop().catch(() => {});
  fs.rmSync(dataDir, { recursive: true, force: true });
}
process.exit(exitCode);
