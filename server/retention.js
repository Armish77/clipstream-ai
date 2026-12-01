// ─── Media retention policy (infra mission P3) ──────────────────────────────
// The single documented policy for what local media gets deleted, when,
// and what is never deleted. The cleanup sweep in server/index.js
// executes it; this module holds the rules as data + a pure planner for
// the exports directory so the decisions are unit-testable without
// touching the filesystem.
//
// Rules (in the order the planner applies them):
//   R0 Grace: nothing younger than 10 minutes is ever deleted — a file
//      may belong to a job that is running right now.
//   R1 Queued-post protection: a file named by a still-queued scheduled
//      post is never deleted, at any age, by any rule below.
//   R2 Sources (/downloads files): deleted after `sourceHours`
//      (default 48 h). Sources are re-acquirable working data.
//   R3 Live buffers (/downloads/live-* dirs): a session directory is
//      deleted when its newest segment is older than `liveHours`
//      (default 12 h); a live session that is still recording writes
//      every ~30 s, so freshness is the liveness proof. Stale per-clip
//      work-* subdirectories inside live sessions go after 1 h.
//   R4 Caption sidecars (.ass in /exports): deleted after 24 h — they
//      are regenerated from stored caption data on demand.
//   R5 Preview renditions (registry kind 'clip-preview', preview-*.mp4
//      in /exports): deleted after `previewDays` (default 7 days).
//      Renditions are regenerable from the source; when one is absent
//      the UI falls back to source playback, so this bounds the
//      rendition store without breaking clip cards.
//   R6 Exports (other .mp4 and thumb-* in /exports): deleted after
//      `exportDays` (default 30 days).
//   R7 Exports size cap: if /exports still exceeds `exportMaxMB`
//      (default 2048 MB) after the age rules, oldest exports are
//      deleted first until under the cap (R0/R1 still apply).
//
// Ownership interaction: deleting a file does not delete its ownership
// record immediately; the registry prunes records whose file is gone at
// startup backfill, so access can never resurrect through a stale
// record, and a recreated file re-registers with its true owner.
//
// Known limitation, stated plainly: "still referenced" is enforced for
// the references the app actually tracks — queued scheduled posts (R1),
// in-flight work (R0 grace), and live sessions (R3 freshness). There is
// no general reference count from historical jobs to source files; the
// 48 h source TTL (R2) is the product's standing answer for that, and
// exports outlive sources by design (R6 > R2) so finished clips survive
// their source's cleanup.

export const RETENTION_DEFAULTS = Object.freeze({
  graceMs: 10 * 60 * 1000,
  sourceHours: 48,
  liveHours: 12,
  sidecarHours: 24,
  previewDays: 7,
  exportDays: 30,
  exportMaxMB: 2048,
});

// Plan the exports-directory sweep. Pure: entries are
// [{ name, size, mtimeMs }], kindOf(name) returns the registry kind (or
// null), protectedNames is a Set of basenames shielded by R1.
// Returns { delete: [{ name, reason }], keptBytes } where keptBytes is
// the total size of surviving files.
export function planExportsRetention({ entries, kindOf, protectedNames = new Set(), now = Date.now(), settings = {} }) {
  const cfg = { ...RETENTION_DEFAULTS, ...settings };
  const del = [];
  const alive = new Map(entries.map((e) => [e.name, e]));
  const drop = (e, reason) => { if (alive.delete(e.name)) del.push({ name: e.name, reason }); };
  const age = (e) => now - e.mtimeMs;

  for (const e of entries) {
    if (age(e) <= cfg.graceMs) continue; // R0
    if (protectedNames.has(e.name)) continue; // R1
    if (e.name.endsWith('.ass')) {
      if (age(e) > cfg.sidecarHours * 3600 * 1000) drop(e, 'sidecar-ttl'); // R4
      continue;
    }
    const isPreview = kindOf(e.name) === 'clip-preview' || e.name.startsWith('preview-');
    if (isPreview && (e.name.endsWith('.mp4'))) {
      if (cfg.previewDays > 0 && age(e) > cfg.previewDays * 86400 * 1000) drop(e, 'preview-ttl'); // R5
      continue;
    }
    if (e.name.endsWith('.mp4') || e.name.startsWith('thumb-')) {
      if (cfg.exportDays > 0 && age(e) > cfg.exportDays * 86400 * 1000) drop(e, 'export-ttl'); // R6
    }
  }

  // R7: size cap over what survives, oldest exports first.
  if (cfg.exportMaxMB > 0) {
    let total = [...alive.values()].reduce((a, e) => a + e.size, 0);
    const cap = cfg.exportMaxMB * 1024 * 1024;
    const candidates = [...alive.values()]
      .filter((e) => e.name.endsWith('.mp4') && !protectedNames.has(e.name) && age(e) > cfg.graceMs)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of candidates) {
      if (total <= cap) break;
      total -= e.size;
      drop(e, 'export-size-cap');
    }
  }

  const keptBytes = [...alive.values()].reduce((a, e) => a + e.size, 0);
  return { delete: del, keptBytes };
}
