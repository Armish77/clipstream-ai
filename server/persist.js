import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import pg from 'pg';

const { Pool } = pg;

// Durability notes (MM-1201/1202 audit):
// - Local JSON files are the primary store; Neon (viracut_state) is a
//   mirror that rehydrates the disk on boot. Hydration below writes
//   atomically (tmp + rename), so a crash mid-hydrate can no longer
//   leave a torn file that readers would treat as "empty".
// - sync() is fire-and-forget at every call site. Two hazards are fixed
//   here: (1) concurrent syncs of the SAME file could complete out of
//   order in Postgres, letting an older snapshot overwrite a newer one
//   (last-FINISHER-wins) — syncs are now serialized per file; (2) the
//   shutdown path used to close the pool without waiting for in-flight
//   syncs, silently dropping the most recent writes from the mirror —
//   close() now drains pending syncs first.
// - Residual risk, by design: a hard crash (SIGKILL / power loss) can
//   still lose the last in-flight mirror write. Every store writes its
//   local disk copy synchronously BEFORE calling sync(), so the mirror
//   only matters when the disk itself is lost (ephemeral-disk restart),
//   in which case at most the final moments of state can roll back.
// `options.pool` is a test seam: production passes nothing and gets a
// real pg Pool from DATABASE_URL.
export function createPersister(dataDir, options = {}) {
  const dbUrl = String(process.env.DATABASE_URL || '').trim();
  let pool = options.pool || null;
  let ready = false;

  if (!pool && dbUrl) {
    const disableSsl = /sslmode=disable/i.test(dbUrl) || /localhost|127\.0\.0\.1/.test(dbUrl);
    pool = new Pool({
      connectionString: dbUrl,
      ssl: disableSsl ? false : { rejectUnauthorized: false },
      max: 3,
      idleTimeoutMillis: 30000,
    });
    pool.on('error', (err) => console.warn('Postgres pool warning:', err.message));
  }

  async function init(files = []) {
    if (!pool) return false;
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS viracut_state (
          k TEXT PRIMARY KEY,
          v JSONB NOT NULL,
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      const res = await pool.query('SELECT k, v FROM viracut_state');
      const byKey = new Map(res.rows.map((r) => [r.k, r.v]));
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

      for (const file of files) {
        const target = path.join(dataDir, file);
        if (byKey.has(file)) {
          const val = byKey.get(file);
          const content = file.endsWith('.key')
            ? String(val?.secret || '')
            : JSON.stringify(val, null, 2);
          if (content) {
            const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
            fs.writeFileSync(tmp, content, 'utf8');
            fs.renameSync(tmp, target);
          }
        } else if (fs.existsSync(target)) {
          try {
            const raw = fs.readFileSync(target, 'utf8');
            const payload = file.endsWith('.key') ? { secret: raw.trim() } : JSON.parse(raw);
            await pool.query(
              'INSERT INTO viracut_state (k, v) VALUES ($1, $2::jsonb) ON CONFLICT (k) DO NOTHING',
              [file, JSON.stringify(payload)]
            );
          } catch {}
        }
      }
      ready = true;
      console.log('🗄️  Postgres persistence active (viracut_state hydrated)');
      return true;
    } catch (err) {
      console.warn('Postgres persistence unavailable (using local disk):', err.message);
      return false;
    }
  }

  // Per-file promise chains: a later sync of the same file never starts
  // its query until the earlier one has settled, so the mirror can never
  // regress to an older snapshot of that file. Different files still
  // sync in parallel.
  const chains = new Map();
  const pending = new Set();

  function sync(file, value) {
    if (!pool || !ready) return;
    const payload = file.endsWith('.key') ? { secret: String(value || '').trim() } : value;
    const prev = chains.get(file) || Promise.resolve();
    const run = prev
      .then(() =>
        pool.query(
          'INSERT INTO viracut_state (k, v, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = NOW()',
          [file, JSON.stringify(payload)]
        )
      )
      .catch((err) => console.warn(`Persist sync (${file}):`, err.message));
    chains.set(file, run);
    pending.add(run);
    run.finally(() => pending.delete(run));
  }

  async function close() {
    // Drain in-flight mirror writes before ending the pool, so a clean
    // shutdown never drops the most recent state from Neon.
    if (pending.size) await Promise.allSettled([...pending]);
    if (pool) await pool.end().catch(() => {});
  }

  return { init, sync, close, isEnabled: () => Boolean(pool && ready) };
}
