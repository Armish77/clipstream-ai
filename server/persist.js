import fs from 'fs';
import path from 'path';
import pg from 'pg';

const { Pool } = pg;

export function createPersister(dataDir) {
  const dbUrl = String(process.env.DATABASE_URL || '').trim();
  let pool = null;
  let ready = false;

  if (dbUrl) {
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
          if (content) fs.writeFileSync(target, content, 'utf8');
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

  function sync(file, value) {
    if (!pool || !ready) return;
    const payload = file.endsWith('.key') ? { secret: String(value || '').trim() } : value;
    pool
      .query(
        'INSERT INTO viracut_state (k, v, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = NOW()',
        [file, JSON.stringify(payload)]
      )
      .catch((err) => console.warn(`Persist sync (${file}):`, err.message));
  }

  async function close() {
    if (pool) await pool.end().catch(() => {});
  }

  return { init, sync, close, isEnabled: () => Boolean(pool && ready) };
}
