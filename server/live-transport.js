import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { liveTierFor } from './live-entitlements.js';
import { validateStreamUrl } from './live.js';

const endpoints = new Set(['sessions', 'status', 'clips', 'start', 'stop', 'clip', 'clip-peak', 'download', 'render-job', 'cancel-render']);
const mutations = new Set(['start', 'stop', 'clip', 'clip-peak', 'cancel-render']);
const sha = value => createHash('sha256').update(value).digest();
const id = value => /^[a-z0-9-]{1,100}$/i.test(value || '');
const safeFilename = value => typeof value === 'string' && /^[\w-]+\.mp4$/.test(value);

async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16384) throw Object.assign(new Error('Request is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    return value;
  } catch { throw Object.assign(new Error('Invalid request.'), { status: 400 }); }
}

export function createLiveTransport({ mode, token, workerUrl, allowedSources = '', sourcePolicy = 'allowlist', live, exportsDir, auth, billing, sendJson, reserveTransfer, entitlements = null, fetcher = fetch }) {
  if (!mode) return null;
  if (mode === 'off') return (_req, res) => sendJson(res, 503, { error: 'Live clipping is disabled.' });
  if (!['worker', 'control'].includes(mode) || !token || token.length < 32) throw Error('Invalid remote live configuration.');
  const endpoint = mode === 'control' ? new URL(workerUrl) : null;
  if (endpoint && (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
      endpoint.pathname !== '/' || endpoint.search || endpoint.hash)) throw Error('Remote live requires a fixed HTTPS origin.');
  const sourceUrl = value => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash ? url.href : null;
    } catch { return null; }
  };
  const sources = new Set(allowedSources.split(',').map(source => sourceUrl(source.trim())).filter(Boolean));

  const jobs = new Map();
  // Control-mode paid-live sessions in flight: owner -> { reservationId,
  // sessionId, startedAt, capTimer }. Settled to actual elapsed seconds
  // when the session ends (stop, a terminal status, or the tier cap timer).
  const activeLive = new Map();
  const call = (pathname, owner, method = 'GET', payload) => fetcher(new URL(pathname, endpoint), {
    method, redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { Authorization: 'Bearer ' + token, 'X-Live-Owner': owner, 'Content-Type': 'application/json' },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  const publicJob = job => ({ jobId: job.id, status: job.status, ...job.result });
  function enqueue(owner, render) {
    if ([...jobs.values()].some(job => job.status === 'running' && (mode === 'worker' || job.owner === owner))) {
      throw Object.assign(new Error('A live export is already running.'), { status: 429 });
    }
    const job = { id: randomUUID(), owner, status: 'running', controller: new AbortController() };
    jobs.set(job.id, job);
    void Promise.resolve().then(() => render(job.controller.signal)).then(
      result => { job.result = result; job.status = 'done'; },
      () => {
        job.status = job.controller.signal.aborted ? 'cancelled' : 'error';
        job.result = { error: job.status === 'cancelled' ? 'Live render cancelled.' : 'Live render failed or worker unavailable.' };
      },
    ).finally(() => setTimeout(() => jobs.delete(job.id), 1800000).unref());
    return publicJob(job);
  }

  return async (req, res, url) => {
    const prefix = '/api/live/';
    const action = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : '';
    if (mode === 'control' && !action) return false;
    if (mode === 'worker' && url.pathname === '/healthz' && req.method === 'GET') {
      sendJson(res, 200, { ok: true }); return true;
    }
    if (!endpoints.has(action) || req.method !== (mutations.has(action) ? 'POST' : 'GET')) {
      sendJson(res, 404, { error: 'Remote live operation unavailable.' }); return true;
    }
    const user = mode === 'control' ? auth.getSessionUser(req) : null;
    const owner = mode === 'control' ? user?.id : String(req.headers['x-live-owner'] || '');
    if (!id(owner) || (mode === 'worker' && !timingSafeEqual(sha(String(req.headers.authorization || '')), sha('Bearer ' + token)))) {
      sendJson(res, 401, { error: 'Live sign-in required.' }); return true;
    }

    let hold;
    let liveHold = null;
    try {
      const payload = mutations.has(action) ? await body(req) : null;
      if (action === 'start') {
        // Source gate, two policies. 'allowlist' (the default, used by the
        // bounded pilot worker): the exact URL must be pre-approved in
        // VIRACUT_LIVE_ALLOWED_SOURCES. 'platforms' (the product setting):
        // any public YouTube / Twitch / Kick live URL passes — the same
        // rule the local engine enforces via validateStreamUrl — because a
        // product where users paste their own stream link cannot run on an
        // exact-URL list. Paid-plan entitlements are enforced on the
        // control side before a start is ever forwarded, and the worker's
        // budget ledger still bounds total seconds and bytes.
        let sourceOk;
        if (sourcePolicy === 'platforms') {
          try { validateStreamUrl(String(payload.url || '')); sourceOk = true; }
          catch { sourceOk = false; }
        } else {
          sourceOk = sources.has(sourceUrl(payload.url));
        }
        if (!sourceOk) {
          return sendJson(res, 403, { error: 'This live source is unavailable. Use an approved live stream URL.' }), true;
        }
      }
      if (action === 'render-job' || action === 'cancel-render') {
        const job = jobs.get(payload?.jobId || url.searchParams.get('jobId'));
        if (!job || job.owner !== owner) return sendJson(res, 404, { error: 'Live render job not found.' }), true;
        if (action === 'cancel-render' && job.status === 'running') job.controller.abort();
        return sendJson(res, 200, publicJob(job)), true;
      }
      const clips = session => live.listClips(session.id);
      if (mode === 'worker') {
        const sessions = live.listSessions().filter(session => live.sessionOwner(session.id) === owner);
        const sessionId = payload?.sessionId || url.searchParams.get('sessionId');
        const session = sessionId ? sessions.find(item => item.id === sessionId) : sessions.at(-1);
        let data;
        if (action === 'start') {
          const { url, frameLayout, captionLayout, captionLang, captionStyle, sensitivity, clipSeconds, autoMode } = payload;
          data = { session: await live.start({
            url, owner, transcribePeaks: true, frameLayout, captionLayout, captionLang, captionStyle, sensitivity, clipSeconds,
            autoMode: !!autoMode,
          }) };
        } else if (action === 'sessions') data = { sessions };
        else if (action === 'clips' && !sessionId) data = { clips: sessions.flatMap(clips) };
        else if (!session) return sendJson(res, 404, { error: 'Live session not found.' }), true;
        else if (action === 'download') {
          const filename = url.searchParams.get('filename');
          const clip = clips(session).find(c => c.status === 'ready' && c.filename === filename);
          if (!clip || !safeFilename(filename)) return sendJson(res, 404, { error: 'Clip not found.' }), true;
          const file = path.join(exportsDir, filename);
          const stat = await fs.promises.lstat(file);
          if (!stat.isFile() || !stat.size) return sendJson(res, 404, { error: 'Clip not found.' }), true;
          reserveTransfer?.(stat.size);
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': stat.size, 'Cache-Control': 'private, no-store' });
          await pipeline(fs.createReadStream(file), res);
          return true;
        } else if (action === 'status') data = { session };
        else if (action === 'clips') data = { clips: clips(session) };
        else if (action === 'stop') data = { session: await live.stop(session.id) };
        else {
          const job = enqueue(owner, async signal => {
            const clip = action === 'clip' ? await live.manualClip(session.id, payload.seconds, signal)
              : await live.clipPeak(session.id, payload.peakId, signal);
            if (clip?.status !== 'ready' || !safeFilename(clip.filename) ||
                !(await fs.promises.stat(path.join(exportsDir, clip.filename))).size) throw Error('Live render failed.');
            return { clip };
          });
          return sendJson(res, 202, job), true;
        }
        sendJson(res, 200, { success: true, ...data });
        return true;
      }

      const rewrite = clip => {
        if (safeFilename(clip?.filename) && id(clip.sessionId)) {
          clip.downloadUrl = '/api/live/download?' + new URLSearchParams({ sessionId: clip.sessionId, filename: clip.filename });
        }
      };
      if (action === 'clip' || action === 'clip-peak') {
        hold = user.isAdmin ? { release() {}, commit: () => ({ credits: 999999 }) } : await billing.reserveExport(user.walletId, 'Remote live clip');
        if (!hold) return sendJson(res, 402, { error: 'No export credit available.' }), true;
        const reservation = hold;
        const job = enqueue(owner, async signal => {
          let remoteId;
          try {
            signal.throwIfAborted();
            const response = await call(url.pathname, owner, 'POST', payload);
            let state = await response.json();
            if (!response.ok) throw Error('Worker did not accept live render.');
            remoteId = state.jobId;
            let cancelSent = false;
            const deadline = Date.now() + 20 * 60 * 1000;
            while (remoteId && state.status === 'running' && Date.now() < deadline) {
              if (signal.aborted && !cancelSent) {
                const cancel = await call('/api/live/cancel-render', owner, 'POST', { jobId: remoteId });
                if (!cancel.ok) throw Error('Could not cancel worker render.');
                cancelSent = true;
              }
              await new Promise(resolve => setTimeout(resolve, 1500));
              const poll = await call('/api/live/render-job?' + new URLSearchParams({ jobId: remoteId }), owner);
              if (!poll.ok) throw Error('Worker render status unavailable.');
              state = await poll.json();
            }
            if (state.clip?.status !== 'ready' || (remoteId && state.status !== 'done')) throw Error('Live render unsuccessful.');
            rewrite(state.clip);
            const settled = await reservation.commit();
            return { clip: state.clip, credits: settled.credits };
          } finally { reservation.release(); }
        });
        hold = null;
        return sendJson(res, 202, job), true;
      }
      // Paid-live entitlements (control mode only): free accounts get the
      // interactive demo, paid tiers hold a monthly live-minute allowance.
      // Reserve the session cap before the worker starts; a failed start
      // releases it in full (finally block), a finished session settles to
      // its actual elapsed seconds. The worker's global bounds remain the
      // hard infrastructure limit underneath this accounting.
      const settleLive = session => {
        const entry = activeLive.get(owner);
        if (!entry || (session?.id && session.id !== entry.sessionId)) return;
        activeLive.delete(owner);
        if (entry.capTimer) clearTimeout(entry.capTimer);
        const elapsed = Number(session?.elapsedSeconds) || (Date.now() - entry.startedAt) / 1000;
        entitlements.settle(owner, entry.reservationId, elapsed);
        if (liveHold && liveHold.reservationId === entry.reservationId) liveHold.settled = true;
      };
      if (entitlements && mode === 'control' && action === 'start') {
        let wallet = null;
        try { wallet = await billing.getOrCreateWallet(user.walletId); } catch { /* treated as unpaid */ }
        const tier = liveTierFor({ isAdmin: Boolean(user.isAdmin), isPaid: Boolean(wallet?.isPaid), planName: wallet?.planName });
        if (!tier) {
          return sendJson(res, 403, { error: 'Live clipping is a paid feature. Try the free interactive demo on this page, or top up any credit pack to unlock live minutes.' }), true;
        }
        const r = entitlements.reserve(owner, tier);
        if (!r.ok) return sendJson(res, 403, { error: r.reason }), true;
        liveHold = { reservationId: r.reservationId, tier, settled: false, attached: false };
      }
      const upstream = await call(url.pathname + url.search, owner, req.method, payload);
      if (action === 'download' && upstream.ok && upstream.headers.get('content-type') === 'video/mp4') {
        const size = upstream.headers.get('content-length');
        res.writeHead(200, { 'Content-Type': 'video/mp4', ...(size ? { 'Content-Length': size } : {}), 'Cache-Control': 'private, no-store' });
        await pipeline(Readable.fromWeb(upstream.body), res);
        return true;
      }
      const result = await upstream.json();
      if (entitlements && mode === 'control' && liveHold && action === 'start') {
        if (upstream.ok && result.session?.id) {
          liveHold.attached = true;
          entitlements.attach(owner, liveHold.reservationId, result.session.id);
          const entry = { reservationId: liveHold.reservationId, sessionId: result.session.id, startedAt: Date.now(), capTimer: null };
          if (Number.isFinite(liveHold.tier.sessionSec)) {
            entry.capTimer = setTimeout(() => {
              call('/api/live/stop', owner, 'POST', { sessionId: entry.sessionId })
                .then(r => r.json()).then(j => settleLive(j.session)).catch(() => settleLive(null));
            }, liveHold.tier.sessionSec * 1000);
            entry.capTimer.unref?.();
          }
          activeLive.set(owner, entry);
        }
      }
      if (entitlements && mode === 'control' && (action === 'stop' || (action === 'status' && result.session && result.session.status !== 'recording'))) {
        settleLive(result.session);
      }
      rewrite(result.clip);
      result.clips?.forEach(rewrite);
      result.session?.clips?.forEach(rewrite);
      result.sessions?.forEach(session => session.clips?.forEach(rewrite));
      sendJson(res, upstream.status, result);
    } catch (error) {
      if (!res.headersSent) sendJson(res, error.status || 503, { error: error.status ? error.message : 'Live operation failed or timed out.' });
      else res.destroy();
    } finally {
      hold?.release();
      // A start that never attached to a live session (worker refused,
      // network failed) is released in full — failed starts are not charged.
      if (liveHold && !liveHold.attached && !liveHold.settled) {
        try { entitlements.release(owner, liveHold.reservationId); } catch { /* ledger is best-effort here */ }
      }
    }
    return true;
  };
}
