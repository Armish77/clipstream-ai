#!/usr/bin/env node
/**
 * Keep the Freestyle acquisition worker alive — the automatic recovery path.
 *
 * A monthly run of this script is all the upkeep the worker needs. It exists
 * because the Free plan sets `autoDeleteSeconds` to 30 days: a VM that has not
 * *run* for a month is deleted. One request a month resets that clock, so the
 * normal case here is "one cheap health check, nothing else".
 *
 * It is safe to run from anywhere (GitHub Actions schedule, cron, by hand) and
 * it is idempotent:
 *
 *   healthy            -> does nothing, exit 0
 *   paused             -> the health request itself wakes it; re-check, exit 0
 *   VM exists, broken  -> starts it once, re-checks; if still broken it stops
 *                         with exit 2 and says what to run by hand. It never
 *                         deletes a VM that still exists.
 *   VM deleted         -> runs deploy.mjs to recreate it with the SAME bearer
 *                         token, so Render keeps working without an edit.
 *
 * Token preservation is the point, so ACQUISITION_SERVICE_TOKEN is required:
 * without it a redeploy would mint a new token and quietly break Render's
 * configuration. Refusing is better than doing that.
 *
 *   FREESTYLE_API_KEY=...            Freestyle account key (creates the VM)
 *   ACQUISITION_SERVICE_TOKEN=...    the worker's bearer token, the one Render holds
 *   ACQUISITION_REMOTE_URL=...       default https://viracut-acq.style.dev
 *
 * Exit codes: 0 healthy (or recovered), 2 needs a human, 1 unexpected error.
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SLUG = process.env.ACQUISITION_VM_SLUG || 'viracut-acquisition';
const BASE = String(process.env.ACQUISITION_REMOTE_URL || 'https://viracut-acq.style.dev').replace(/\/+$/, '');
const IDLE = String(process.env.ACQUISITION_IDLE_SECONDS || '60');
const DOMAIN = new URL(BASE).hostname;

const log = (msg) => console.log(`[ensure] ${msg}`);

async function healthy() {
  try {
    const res = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(90000) });
    if (!res.ok) return { ok: false, why: `HTTP ${res.status}` };
    const body = await res.json();
    return body?.ok === true ? { ok: true } : { ok: false, why: 'healthz not ok' };
  } catch (err) {
    return { ok: false, why: String(err.message).split('\n')[0] };
  }
}

async function main() {
  if (!process.env.FREESTYLE_API_KEY) {
    console.error('[ensure] FREESTYLE_API_KEY is required (Freestyle account key).');
    process.exit(2);
  }
  if (!process.env.ACQUISITION_SERVICE_TOKEN) {
    console.error('[ensure] ACQUISITION_SERVICE_TOKEN is required so a recreated worker keeps the token '
      + 'Render already holds. Refusing to redeploy with a new one.');
    process.exit(2);
  }

  // 1. The common case: alive (and this request also resets the 30-day clock).
  const first = await healthy();
  if (first.ok) {
    log(`healthy at ${BASE} — 30-day inactivity clock reset, nothing to do.`);
    return 0;
  }
  log(`not healthy yet (${first.why}) — checking the VM itself.`);

  const { Freestyle } = await import('freestyle');
  const freestyle = new Freestyle();
  let vm = null;
  try {
    vm = await freestyle.vms.get(SLUG);
  } catch (err) {
    log(`no VM named ${SLUG} (${err.status || err.code || err.message}) — it will be recreated.`);
  }

  // 2. VM exists: a cold start is usually enough. Never delete it here.
  if (vm) {
    log(`VM ${SLUG} exists in state "${vm.state}"; starting it once.`);
    try {
      await freestyle.vms.ref(SLUG).start();
    } catch (err) {
      log(`start failed: ${String(err.message).split('\n')[0]}`);
    }
    for (let i = 0; i < 12; i += 1) {
      await new Promise((r) => setTimeout(r, 5000));
      const retry = await healthy();
      if (retry.ok) {
        log('healthy after start.');
        return 0;
      }
    }
    console.error(`[ensure] VM exists but is still not healthy. Not deleting it. Check with:\n`
      + `  npx --prefix deploy/freestyle freestyle vm ssh ${SLUG}\n`
      + `  journalctl -u viracut-acquisition -n 100`);
    return 2;
  }

  // 3. Deleted by the plan: recreate with the token Render already has.
  log(`recreating ${SLUG} on ${DOMAIN} with the existing bearer token.`);
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(here, 'deploy.mjs'),
      '--domain', DOMAIN, '--slug', SLUG, '--idle', IDLE], {
      stdio: 'inherit',
      env: { ...process.env, ACQUISITION_SERVICE_TOKEN: process.env.ACQUISITION_SERVICE_TOKEN },
    });
    child.on('exit', (c) => resolve(c ?? 1));
    child.on('error', () => resolve(1));
  });
  if (code !== 0) {
    console.error('[ensure] deploy.mjs failed; see its output above.');
    return 1;
  }

  const after = await healthy();
  if (!after.ok) {
    console.error(`[ensure] recreated but still not healthy (${after.why}).`);
    return 2;
  }
  log('recovered and healthy with the unchanged bearer token.');
  return 0;
}

process.exit(await main());
