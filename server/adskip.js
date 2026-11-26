// PeakCut-inspired Twitch HLS ad-skipper relay (ported from studio/adskip.py).
// Strips Twitch stitched ad segments (#EXT-X-DATERANGE class="twitch-stitched-ad"
// and #EXTINF:...,Amazon) from HLS playlists on 127.0.0.1 so live recordings
// never burn Twitch ad breaks into the DVR buffer or clips.
import http from 'http';

const ALLOWED_HOSTS = ['.ttvnw.net', '.live-video.net', '.twitch.tv'];
const PORT = Number(process.env.VIRACUT_ADSKIP_PORT || 8791);

let server = null;
let serverPort = null;

function isAllowedTwitchPlaylist(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase();
    return ALLOWED_HOSTS.some(s => h === s.slice(1) || h.endsWith(s));
  } catch {
    return false;
  }
}

export function stripTwitchAdsFromM3u8(body, baseUrl) {
  const lines = String(body || '').split(/\r?\n/);
  const out = [];
  let inAdRange = false;
  let skipNextUri = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-DATERANGE:')) {
      if (/twitch-stitched-ad/i.test(line)) {
        inAdRange = true;
        continue;
      }
      if (/CLASS="/i.test(line) && !/twitch-stitched-ad/i.test(line)) {
        inAdRange = false;
      }
    }
    if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      if (inAdRange) {
        inAdRange = false;
        continue;
      }
    }
    if (line.startsWith('#EXTINF:')) {
      const isAd = inAdRange || /,\s*Amazon\s*$/i.test(line);
      if (isAd) {
        skipNextUri = true;
        continue;
      }
    }
    if (skipNextUri) {
      if (line && !line.startsWith('#')) {
        skipNextUri = false;
        continue;
      }
      if (!line.startsWith('#')) continue;
    }
    // Resolve relative segment/playlist URIs against upstream baseUrl
    if (line && !line.startsWith('#')) {
      try {
        out.push(new URL(line, baseUrl).toString());
        continue;
      } catch {}
    }
    out.push(line);
  }
  return out.join('\n');
}

export async function ensureAdSkipRelay() {
  if (server && serverPort) return serverPort;
  return new Promise((resolve) => {
    const s = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
        if (u.pathname !== '/playlist') {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const target = u.searchParams.get('url') || '';
        if (!isAllowedTwitchPlaylist(target)) {
          res.writeHead(403);
          res.end('Host not allowed');
          return;
        }
        const upstream = await fetch(target, { signal: AbortSignal.timeout(15000) });
        if (!upstream.ok) {
          res.writeHead(upstream.status);
          res.end('Upstream error');
          return;
        }
        const text = await upstream.text();
        const cleaned = stripTwitchAdsFromM3u8(text, target);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': 'no-store'
        });
        res.end(cleaned);
      } catch (err) {
        res.writeHead(502);
        res.end(err.message || 'Relay error');
      }
    });
    s.on('error', () => resolve(null));
    s.listen(PORT, '127.0.0.1', () => {
      server = s;
      serverPort = PORT;
      resolve(PORT);
    });
  });
}

export async function wrapTwitchPlaylistUrl(url) {
  if (!isAllowedTwitchPlaylist(url) || !/\.m3u8(\?|$)/i.test(url)) return url;
  const port = await ensureAdSkipRelay();
  if (!port) return url;
  return `http://127.0.0.1:${port}/playlist?url=${encodeURIComponent(url)}`;
}
