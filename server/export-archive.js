import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { recordEgress } from './bandwidth.js';
import { neonMedia } from './neon-media.js';

const MiB = 1024 * 1024;
const partSize = MiB;
export const exportName = /^clipvoro-\d+-[a-f0-9]{8}\.mp4$/;
// Media never enters the JSONB state mirror or its eager startup SELECT.
// These are *additional* ceilings, not a measurement of provider headroom.
const caps = { file:48*MiB, user:64*MiB, total:128*MiB, db:256*MiB, writes:256*MiB, reads:512*MiB };
const lock = 'SELECT pg_advisory_xact_lock(81274, 301)';
const prune = `
  DELETE FROM clipvoro_export_history WHERE object_key IS NULL AND completed_at IS NULL AND created_at < now()-interval '1 hour';
  DELETE FROM clipvoro_export_parts p USING clipvoro_export_history h
    WHERE p.name=h.name AND h.restore_until<=now();
  DELETE FROM clipvoro_backup_usage WHERE sent_at<now()-interval '30 days';
  DELETE FROM clipvoro_restore_usage WHERE requested_at<now()-interval '30 days';`;

export function createExportArchive(pool, { enabled = process.env.CLIPVORO_PG_EXPORT_CACHE === '1', limits = {}, objects = neonMedia() } = {}) {
  if (objects && !pool) throw Error('Neon media requires a persistent export ledger');
  if (!pool) return null;
  const max = Object.fromEntries(Object.entries(caps).map(([k,n])=>[k, Math.max(0,Math.min(n,limits[k] ?? n))]));
  let ready, restoring = false;
  function init() {
    return ready ??= pool.query(`
      CREATE TABLE IF NOT EXISTS clipvoro_export_history (
        name text PRIMARY KEY, owner_id text NOT NULL, size_bytes bigint NOT NULL CHECK(size_bytes>0),
        created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
        sha256 text, restore_until timestamptz, object_key uuid);
      ALTER TABLE clipvoro_export_history ADD COLUMN IF NOT EXISTS object_key uuid;
      CREATE INDEX IF NOT EXISTS clipvoro_exports_by_owner ON clipvoro_export_history (owner_id,completed_at DESC);
      CREATE TABLE IF NOT EXISTS clipvoro_export_parts (
        name text REFERENCES clipvoro_export_history(name) ON DELETE CASCADE, seq integer,
        bytes bytea NOT NULL, PRIMARY KEY(name,seq));
      CREATE TABLE IF NOT EXISTS clipvoro_restore_usage (
        requested_at timestamptz DEFAULT now(), size_bytes bigint NOT NULL);
      CREATE TABLE IF NOT EXISTS clipvoro_backup_usage (
        sent_at timestamptz DEFAULT now(), size_bytes bigint NOT NULL);
      REVOKE ALL ON clipvoro_export_history, clipvoro_export_parts, clipvoro_restore_usage, clipvoro_backup_usage FROM PUBLIC;
    `).catch(e=>{ready=null;throw e;});
  }
  async function exclusive(fn) {
    await init();
    const client = await pool.connect();
    let discard=false;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='5s'");
      await client.query(lock);
      const data = await fn(client);
      await client.query('COMMIT');
      return data;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { discard=true; }
      throw e;
    } finally { client.release(discard); }
  }
  // Stage large writes outside the wallet lock. An uncommitted ticket is
  // invisible to list and restore and expires if the process is interrupted.
  async function prepare(file, owner, allowBackup = true) {
    const name = path.basename(file);
    if (!owner || !exportName.test(name)) throw Error('Invalid export identity');
    const stat = await fs.lstat(file);
    const size = stat.size;
    if (!stat.isFile() || !size) throw Error('Missing rendered file');
    const ticket = await exclusive(async client=>{
      let backup = false, sha256 = null;
      if ((enabled || objects) && allowBackup && size<=max.file) {
        await client.query(prune);
        const {rows:[usage]}=await client.query(`
          SELECT pg_database_size(current_database()) AS db,
            coalesce(sum(size_bytes),0) AS total,
            coalesce(sum(size_bytes) FILTER (WHERE owner_id=$1),0) AS owned,
            coalesce((SELECT sum(size_bytes) FROM clipvoro_backup_usage),0) AS writes
          FROM clipvoro_export_history WHERE restore_until>now() OR object_key IS NOT NULL`, [owner]);
        backup = Number(usage.db)+(objects ? 0 : size)<=max.db && Number(usage.total)+size<=max.total &&
          Number(usage.owned)+size<=max.user && Number(usage.writes)+size<=max.writes;
      }
      await client.query('INSERT INTO clipvoro_export_history(name,owner_id,size_bytes) VALUES ($1,$2,$3)',[name,owner,size]);
      if (backup) {
        // A subsequent rejected settlement must not erase consumed bandwidth.
        await client.query('INSERT INTO clipvoro_backup_usage(size_bytes) VALUES ($1)',[size]);
        recordEgress({cls:'other',userId:owner,bytes:size+4096*Math.ceil(size/partSize),estimated:true});
        // Commit the reservation before contacting storage. A crash leaves
        // a discoverable, unlisted object for the scheduled sweeper.
        if (objects) {
          const key=randomUUID();
          await client.query('UPDATE clipvoro_export_history SET object_key=$2 WHERE name=$1',[name,key]);
          return {name,owner,size,key};
        }
        const hash = createHash('sha256');
        const handle = await fs.open(file,'r');
        try {
          const buf = Buffer.allocUnsafe(partSize);
          let bytes=0, seq=0;
          while(bytes<size) {
            const {bytesRead}=await handle.read(buf,0,Math.min(size-bytes,partSize),bytes);
            if (!bytesRead) throw Error('Short export');
            const part=buf.subarray(0,bytesRead);
            hash.update(part);
            await client.query('INSERT INTO clipvoro_export_parts(name,seq,bytes) VALUES ($1,$2,$3)',[name,seq++,part]);
            bytes+=bytesRead;
          }
        } finally { await handle.close(); }
        sha256 = hash.digest('hex');
        await client.query("UPDATE clipvoro_export_history SET sha256=$2,restore_until=now()+interval '24 hours' WHERE name=$1",[name,sha256]);
      }
      return {name,owner,size,sha256};
    });
    if (ticket.key) {
      try {
        ticket.sha256=await objects.upload(ticket.key,file,size);
        const result=await pool.query(`UPDATE clipvoro_export_history SET sha256=$2, restore_until=now()+interval '24 hours'
          WHERE name=$1 AND object_key=$3 AND completed_at IS NULL`,[name,ticket.sha256,ticket.key]);
        if (result.rowCount!==1) throw Error('Missing backup reservation');
      } catch (err) {
        await cancel(ticket).catch(()=>{});
        throw err;
      }
    }
    return ticket;
  }
  // With transactional wallets this UPDATE and the debit share a COMMIT.
  async function settle(ticket, query = pool.query.bind(pool)) {
    const {rows:[row]}=await query(`UPDATE clipvoro_export_history SET completed_at=clock_timestamp()
      WHERE name=$1 AND owner_id=$2 AND completed_at IS NULL AND (object_key IS NULL OR sha256 IS NOT NULL)
      RETURNING completed_at,restore_until`,
      [ticket.name,ticket.owner]);
    if (!row) throw Error('Invalid completion ticket');
    return {finishedAt:row.completed_at.getTime(),restoreUntil:row.restore_until?.getTime()||null};
  }
  async function history(owner) {
    if (!owner) return [];
    await init();
    const {rows}=await pool.query(`SELECT name,size_bytes,completed_at,object_key,restore_until FROM clipvoro_export_history
      WHERE owner_id=$1 AND completed_at IS NOT NULL ORDER BY completed_at DESC LIMIT 50`,[owner]);
    return rows.map(r=>({name:r.name,size:Number(r.size_bytes),finishedAt:r.completed_at.getTime(),
      restoreUntil:r.object_key && !objects ? null : r.restore_until?.getTime()||null}));
  }
  async function restore(name,owner,dir) {
    if (!owner || !exportName.test(name)) return null;
    if (restoring) throw Error('Recovery busy');
    restoring=true;
    let tmp;
    try {
      const row=await exclusive(async client=>{
        const {rows:[item]}=await client.query(`SELECT size_bytes,sha256,completed_at,object_key FROM clipvoro_export_history
          WHERE name=$1 AND owner_id=$2 AND completed_at IS NOT NULL AND restore_until>now()`,[name,owner]);
        if (!item || (item.object_key && !objects)) return null;
        const {rows:[usage]}=await client.query("SELECT coalesce(sum(size_bytes),0) AS used FROM clipvoro_restore_usage WHERE requested_at>=now()-interval '30 days'");
        // PostgreSQL's text wire format hex-encodes bytea. Include protocol headroom.
        const transfer=(item.object_key ? 1 : 2)*Number(item.size_bytes)+4096*Math.ceil(item.size_bytes/partSize);
        if (+item.size_bytes>max.file || +usage.used + transfer>max.reads) throw Error('Recovery quota');
        // Reserve egress before fetching any bytes, including unsuccessful attempts.
        await client.query('INSERT INTO clipvoro_restore_usage(size_bytes) VALUES ($1)',[transfer]);
        return item;
      });
      if (!row) return null;
      tmp=path.join(dir,'.restore-'+randomUUID());
      const file=await fs.open(tmp,'wx',0o600);
      const hash=createHash('sha256');
      try {
        let count=0,seq=0;
        if (row.object_key) {
          const stream=await objects.download(row.object_key,Number(row.size_bytes));
          for await (const bytes of stream) {
            count+=bytes.length;
            if (count>Number(row.size_bytes)) throw Error('Oversized export');
            hash.update(bytes);
            await file.writeFile(bytes);
          }
        } else while(count<Number(row.size_bytes)){
          const {rows:[part]}=await pool.query('SELECT bytes FROM clipvoro_export_parts WHERE name=$1 AND seq=$2',[name,seq++]);
          if (!part?.bytes?.length || part.bytes.length>partSize) throw Error('Invalid backup part');
          count+=part.bytes.length;
          hash.update(part.bytes);
          await file.writeFile(part.bytes);
        }
        if (count!==Number(row.size_bytes) || hash.digest('hex')!==row.sha256) throw Error('Export integrity check failed');
        await file.sync();
      } finally { await file.close(); }
      // Publish without replacing any existing path.
      await fs.link(tmp,path.join(dir,name));
      return {finishedAt:row.completed_at.getTime(),size:Number(row.size_bytes)};
    } finally {
      if(tmp) await fs.unlink(tmp).catch(()=>{});
      restoring=false;
    }
  }
  async function cancel(ticket) {
    if (!ticket.key) return pool.query('DELETE FROM clipvoro_export_history WHERE name=$1 AND owner_id=$2 AND completed_at IS NULL',[ticket.name,ticket.owner]);
    const result=await pool.query(`UPDATE clipvoro_export_history SET sha256=NULL,restore_until=now()
      WHERE name=$1 AND owner_id=$2 AND object_key=$3 AND completed_at IS NULL`,[ticket.name,ticket.owner,ticket.key]);
    if (result.rowCount) await cleanup();
  }
  async function cleanup(){
    await exclusive(client=>client.query(prune));
    if (!objects) return;
    const {rows}=await pool.query(`SELECT object_key FROM clipvoro_export_history WHERE object_key IS NOT NULL
      AND (restore_until<=now() OR (completed_at IS NULL AND created_at<now()-interval '1 hour'))
      ORDER BY created_at LIMIT 32`);
    for (const {object_key:key} of rows) {
      await objects.remove(key);
      await pool.query('UPDATE clipvoro_export_history SET object_key=NULL,restore_until=NULL WHERE object_key=$1',[key]);
    }
  }
  return { prepare, settle, history, restore, cleanup, cancel };
}
