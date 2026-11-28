import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const endpoints = new Set(['sessions', 'status', 'clips', 'start', 'stop', 'clip', 'clip-peak', 'download']);
const mutations = new Set(['start', 'stop', 'clip', 'clip-peak']);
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

export function createLiveTransport({ mode, token, workerUrl, live, exportsDir, auth, billing, sendJson, reserveTransfer, fetcher = fetch }) {
  if (!mode) return null;
  if (!['worker', 'control'].includes(mode) || !token || token.length < 32) throw Error('Invalid remote live configuration.');
  const endpoint = mode === 'control' ? new URL(workerUrl) : null;
  if (endpoint && (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
      endpoint.pathname !== '/' || endpoint.search || endpoint.hash)) throw Error('Remote live requires a fixed HTTPS origin.');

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
    try {
      const payload = mutations.has(action) ? await body(req) : null;
      const clips = session => live.listClips(session.id);
      if (mode === 'worker') {
        const sessions = live.listSessions().filter(session => live.sessionOwner(session.id) === owner);
        const sessionId = payload?.sessionId || url.searchParams.get('sessionId');
        const session = sessionId ? sessions.find(item => item.id === sessionId) : sessions.at(-1);
        let data;
        if (action === 'start') {
          data = { session: await live.start({ url: payload.url, owner, transcribePeaks: true }) };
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
          const clip = action === 'clip' ? await live.manualClip(session.id, payload.seconds)
            : await live.clipPeak(session.id, payload.peakId);
          if (clip?.status !== 'ready' || !safeFilename(clip.filename) ||
              !(await fs.promises.stat(path.join(exportsDir, clip.filename))).size) throw Error('Live render failed.');
          data = { clip };
        }
        sendJson(res, 200, { success: true, ...data });
        return true;
      }

      if (action === 'clip' || action === 'clip-peak') {
        hold = user.isAdmin ? { release() {}, commit: () => ({ credits: 999999 }) } : billing.reserveExport(user.walletId, 'Remote live clip');
        if (!hold) return sendJson(res, 402, { error: 'No export credit available.' }), true;
      }
      const upstream = await fetcher(new URL(url.pathname + url.search, endpoint), {
        method: req.method, redirect: 'error', signal: AbortSignal.timeout(600000),
        headers: { 'Authorization': 'Bearer ' + token, 'X-Live-Owner': owner, 'Content-Type': 'application/json' },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
      if (action === 'download' && upstream.ok && upstream.headers.get('content-type') === 'video/mp4') {
        const size = upstream.headers.get('content-length');
        res.writeHead(200, { 'Content-Type': 'video/mp4', ...(size ? { 'Content-Length': size } : {}), 'Cache-Control': 'private, no-store' });
        await pipeline(Readable.fromWeb(upstream.body), res);
        return true;
      }
      const result = await upstream.json();
      const rewrite = clip => {
        if (safeFilename(clip?.filename) && id(clip.sessionId)) {
          clip.downloadUrl = '/api/live/download?' + new URLSearchParams({ sessionId: clip.sessionId, filename: clip.filename });
        }
      };
      rewrite(result.clip);
      result.clips?.forEach(rewrite);
      result.session?.clips?.forEach(rewrite);
      result.sessions?.forEach(session => session.clips?.forEach(rewrite));
      if (upstream.ok && hold && result.clip?.status === 'ready') Object.assign(result, hold.commit());
      sendJson(res, upstream.status, result);
    } catch (error) {
      if (!res.headersSent) sendJson(res, error.status || 503, { error: error.status ? error.message : 'Live operation failed or timed out.' });
      else res.destroy();
    } finally { hold?.release(); }
    return true;
  };
}
