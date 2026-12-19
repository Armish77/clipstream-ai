import fs from 'fs';
import path from 'path';
import { exportName } from './export-archive.js';
import { randomBytes } from 'crypto';

// ─── Per-owner media registry ────────────────────────────────────────────────
// The media gate used to check only "is someone signed in" before serving
// files under /downloads and /exports, so any signed-in user could fetch
// another user's export by filename (audit item S-7). This registry records
// who owns each media file at creation time and is the single source the
// gate, the signed-URL minter and the Drive share route consult.
//
// Records live in data/media-owners.json and are mirrored through the same
// persister as users/wallets, so ownership survives restarts and deploys.
//
// Access rules (enforced in canAccess / canMint):
//   - kind 'export' | 'podcast-preview' | 'clip-preview' | 'live-clip' |
//     'recap' | 'upload': the owning user only, plus the founder (admin).
//   - kind 'source': a file acquired from a public URL and cached by video
//     ID. Storage deduplication and delivery authorization are SEPARATE
//     layers (owner ruling, 2026-12-01): the bytes are stored once and the
//     pipeline may read them server-side for any user's job, but delivery
//     to a browser is per-user — the acquiring owner, the founder, or a
//     user holding an access grant for that source. A grant is recorded
//     automatically when a user's own processing job resolves the source
//     (see grantAccess and fetchRealVideoAndCaptions), so a second user
//     who processes the same public URL gets working previews/exports
//     without gaining delivery rights to sources they never processed.
//     Grants confer delivery only — never minting (signed links stay
//     owner-minted) and never access to any other file. Anonymous never.
//   - legacy / unknown ownership (files that predate the registry, temp
//     artefacts, anything created without an identified owner): founder
//     only. Ownership is never guessed — an unclaimed file fails closed.
// The loopback allowance for the owner's own PC is applied by the caller
// (it is disabled outright on hosted deployments; see isLoopbackRequest).
//
// Signed sharing links stay possible, but a link's HMAC is bound to the
// file's current owner + link generation (see linkBind), so transferring
// ownership or revoking links (revokeLinks) invalidates every outstanding
// link for that file.

const PATH_RE = /^\/(downloads|exports)\/([^/\\]+)$/;
export const OWNER_ONLY_KINDS = new Set(['export', 'podcast-preview', 'clip-preview', 'live-clip', 'recap', 'upload']);

export function createMediaOwnership({ dataDir, persister = null, downloadsDir, exportsDir }) {
  const storeFile = path.join(dataDir, 'media-owners.json');
  let records = {};
  let loadedMtimeMs = -1;

  function loadFromDisk() {
    try {
      const stat = fs.statSync(storeFile);
      if (stat.mtimeMs === loadedMtimeMs) return;
      const parsed = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        records = parsed;
        loadedMtimeMs = stat.mtimeMs;
      }
    } catch {
      // No registry yet (first boot) or unreadable: start empty. Files on
      // disk are picked up as legacy by backfill(), so nothing becomes
      // more public than the founder-only default.
    }
  }

  function save() {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${storeFile}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(records, null, 2), 'utf8');
    fs.renameSync(tmp, storeFile);
    try { loadedMtimeMs = fs.statSync(storeFile).mtimeMs; } catch {}
    persister?.sync('media-owners.json', records);
  }

  // Only flat files directly under /downloads or /exports are registrable.
  // Anything else (nested paths such as live segment buffers) has no key
  // and therefore no record: the gate treats it as unknown ownership.
  function keyOf(relPath) {
    const m = PATH_RE.exec(String(relPath || ''));
    if (!m || m[2] === '.' || m[2] === '..') return null;
    return `/${m[1]}/${m[2]}`;
  }

  function record(relPath) {
    loadFromDisk();
    const key = keyOf(relPath);
    return key ? records[key] || null : null;
  }

  // Called by every flow that creates a media file. First real owner wins:
  // re-registering an already-owned file (e.g. the shared source cache
  // being re-processed by another user) never silently changes hands. A
  // legacy record IS replaced — a pre-registry file that a flow recreates
  // gains its true owner.
  function register(relPath, { ownerId = null, ownerEmail = '', kind = 'media' } = {}) {
    loadFromDisk();
    const key = keyOf(relPath);
    if (!key) return null;
    const existing = records[key];
    if (existing && !existing.legacy) return existing;
    const rec = {
      ownerId: ownerId || null,
      ownerEmail: String(ownerEmail || ''),
      kind: String(kind || 'media'),
      createdAt: new Date().toISOString(),
      legacy: false,
      linkGen: existing?.linkGen || 0,
      grants: [],
    };
    records[key] = rec;
    save();
    return rec;
  }

  function isFounder(user) {
    return Boolean(user?.isAdmin);
  }

  // Registration happens before FFmpeg writes anything. Only publish the
  // item to its owner's library after rendering and credit settlement.
  function finishExport(relPath, ownerId, receipt = {}) {
    const item = record(relPath);
    if (!ownerId || !item || item.kind !== 'export' || item.ownerId !== ownerId || item.legacy) return;
    item.finishedAt = receipt.finishedAt ?? Date.now();
    item.size = receipt.size;
    delete item.missing;
    save();
  }

  function restored(name, ownerId, receipt) {
    if (!ownerId || !exportName.test(name)) throw Error('Invalid export identity');
    const key = '/exports/' + name;
    const item = record(key);
    if (item && (item.ownerId !== ownerId || item.kind !== 'export' || item.legacy)) throw Error('Conflicting owner');
    if (!item) register(key, {ownerId,kind:'export'});
    finishExport(key,ownerId,receipt);
  }

  async function history(ownerId) {
    if (!ownerId) return [];
    loadFromDisk();
    const rows = new Map();
    for (const [key, rec] of Object.entries(records)) {
      const name = key.slice('/exports/'.length);
      if (key.startsWith('/exports/') && exportName.test(name) && rec?.ownerId === ownerId &&
          rec.kind === 'export' && !rec.legacy && Number.isFinite(rec.finishedAt)) {
        rows.set(name,{name,size:rec.size,finishedAt:rec.finishedAt});
      }
    }
    for (const row of await persister?.exportArchive?.history(ownerId) || []) rows.set(row.name,row);
    return [...rows.values()].filter(row=>exportName.test(row.name))
      .sort((a,b)=>b.finishedAt-a.finishedAt).slice(0,50).map(row=>{
        const rec=records['/exports/'+row.name];
        const stat=fs.lstatSync(path.join(exportsDir,row.name),{throwIfNoEntry:false});
        const matches=rec?.ownerId===ownerId && rec.kind==='export' && !rec.legacy;
        const local=matches && !rec.missing && stat?.isFile() && stat.size>0 && (!row.size || row.size===stat.size);
        const restorable=(!rec || matches) && !stat && row.restoreUntil>Date.now();
        return {...row,size:row.size || (local ? stat.size : null),available:Boolean(local || restorable)};
      });
  }

  function finishedExports(ownerId) {
    if (!ownerId || !exportsDir) return [];
    loadFromDisk();
    return Object.entries(records)
      .filter(([key, rec]) => rec?.ownerId === ownerId && rec.kind === 'export' && !rec.missing &&
        !rec.legacy && Number.isFinite(rec.finishedAt) && /^\/exports\/clipvoro-\d+-[a-f0-9]{8}\.mp4$/.test(key))
      .sort((a,b) => b[1].finishedAt - a[1].finishedAt)
      .slice(0, 50)
      .flatMap(([key, rec]) => {
        const name = path.basename(key);
        const stat = fs.lstatSync(path.join(exportsDir, name), { throwIfNoEntry:false });
        return stat?.isFile() && stat.size ? [{ name, size:stat.size, finishedAt:rec.finishedAt }] : [];
      });
  }

  // Access grants recorded on a record (kind 'source' only — see header).
  // Older records on disk may not carry the field yet; treat it as empty.
  function grantsOf(rec) {
    return Array.isArray(rec?.grants) ? rec.grants : [];
  }

  // Record that a user's own processing job legitimately resolved this
  // source, giving that user delivery rights to it (not minting rights,
  // and not rights to anything else). Called from the acquisition return
  // point, which every process job — fresh download or cache hit — passes
  // through. No-ops for unknown/legacy/unowned records, for the owner
  // (who needs no grant), and when the grant already exists. Returns true
  // only when a new grant was recorded.
  function grantAccess(relPath, userId) {
    if (!userId) return false;
    loadFromDisk();
    const key = keyOf(relPath);
    if (!key) return false;
    const rec = records[key];
    if (!rec || rec.legacy || !rec.ownerId) return false;
    if (rec.kind !== 'source') return false; // grants are a source-only concept
    if (rec.ownerId === userId) return false;
    const grants = grantsOf(rec);
    if (grants.includes(userId)) return false;
    rec.grants = [...grants, userId];
    save();
    return true;
  }

  function hasGrant(relPath, user) {
    if (!user) return false;
    const rec = record(relPath);
    if (!rec || rec.legacy || !rec.ownerId || rec.kind !== 'source') return false;
    return grantsOf(rec).includes(user.id);
  }

  // May this session (or anonymous visitor) read the file's bytes?
  function canAccess(relPath, user) {
    const rec = record(relPath);
    if (rec?.missing) return false;
    if (rec?.ownerId && rec.kind === 'export' && exportName.test(path.basename(relPath))) return rec.ownerId === user?.id;
    if (!rec || rec.legacy || !rec.ownerId) return isFounder(user);
    if (isFounder(user)) return true;
    if (!user) return false;
    if (user.id === rec.ownerId) return true;
    // Sources only: a user whose own job resolved this source holds a
    // grant. Being signed in is NOT enough (owner ruling, 2026-12-01).
    if (rec.kind === 'source') return grantsOf(rec).includes(user.id);
    return false;
  }

  // May this user mint a signed sharing link (or a Drive share link) for
  // the file? Owner and founder only — for every kind, sources included:
  // signed links are owner-minted by design, and an access grant never
  // confers minting. Stricter than canAccess for legacy media: only the
  // founder may share a file whose owner is unknown.
  function canMint(relPath, user) {
    if (!user) return false;
    const rec = record(relPath);
    if (rec?.ownerId && rec.kind === 'export' && exportName.test(path.basename(relPath))) return false;
    if (isFounder(user)) return true;
    if (!rec || rec.legacy || !rec.ownerId) return false;
    return !rec.missing && user.id === rec.ownerId;
  }

  // Value bound into signed-link HMACs for this file. Changes whenever the
  // owner changes or links are revoked, which kills outstanding links.
  function linkBind(relPath) {
    const rec = record(relPath);
    if (!rec) return 'unknown:0';
    return `${rec.ownerId || ''}:${rec.linkGen || 0}`;
  }

  function revokeLinks(relPath) {
    loadFromDisk();
    const key = keyOf(relPath);
    if (!key || !records[key]) return false;
    records[key].linkGen = (records[key].linkGen || 0) + 1;
    save();
    return true;
  }

  // Startup migration: every media file already on disk that the registry
  // does not know is recorded as legacy (founder-only) — nothing is deleted
  // and nothing becomes public. Records whose file has been removed (the
  // cleanup sweep deletes old media) are pruned so the registry cannot
  // grow without bound or resurrect access to a recreated filename.
  function backfill() {
    loadFromDisk();
    let added = 0;
    let pruned = 0, changed = false;
    const dirs = [['downloads', downloadsDir], ['exports', exportsDir]];
    for (const [name, dir] of dirs) {
      if (!dir || !fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const key = `/${name}/${entry.name}`;
        if (!records[key]) {
          records[key] = {
            ownerId: null,
            ownerEmail: '',
            kind: 'legacy',
            createdAt: new Date().toISOString(),
            legacy: true,
            linkGen: 0,
            grants: [],
          };
          added++;
        }
      }
    }
    for (const key of Object.keys(records)) {
      const dir = key.startsWith('/downloads/') ? downloadsDir : exportsDir;
      if (!dir) continue;
      if (!fs.existsSync(path.join(dir, path.basename(key)))) {
        const rec = records[key];
        // Keep the receipt, but revoke file access until verified bytes return.
        if (rec?.kind === 'export' && rec.ownerId && Number.isFinite(rec.finishedAt)) {
          if (!rec.missing) {
            rec.missing = true;
            rec.linkGen = (rec.linkGen || 0) + 1;
            changed = true;
          }
          continue;
        }
        delete records[key];
        pruned++;
      }
    }
    if (added || pruned || changed) save();
    return { added, pruned };
  }

  return { register, record, canAccess, canMint, grantAccess, hasGrant, linkBind, revokeLinks, backfill, keyOf, finishExport, finishedExports, history, restored };
}
