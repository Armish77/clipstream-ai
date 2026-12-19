// Downstream SSRF containment for media acquisition.
//
// SourceValidator checks the URL the user submits, but yt-dlp resolves and
// follows redirects on its own afterwards, so a check at submission time alone
// cannot stop: a redirect to 169.254.169.254, a DNS name that re-resolves to a
// private address between validation and download (rebinding), an IPv6 literal
// or an IPv4-mapped bypass.
//
// The only place that sees every downstream connection is the socket. This
// module is a minimal HTTP proxy that:
//   1. resolves the target name itself on EVERY connection (CONNECT for https,
//      absolute-form request for http) — redirects and fragments included;
//   2. refuses when any resolved address is private, loopback, CGNAT,
//      link-local, multicast, reserved or otherwise non-routable;
//   3. connects to the ADDRESS IT VALIDATED, never re-resolving — so the name
//      cannot be rebound between check and connect;
//   4. refuses raw IPs and IPv4-mapped IPv6 forms of blocked ranges.
//
// yt-dlp is pointed at it with --proxy. Operators can extend egress with their
// own proxy, or disable the guard explicitly (VIRACUT_EGRESS_GUARD=off) when an
// upstream egress control already exists.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns/promises';

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isBlockedIpv4(ip) {
  const match = IPV4_RE.exec(ip);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) return null;
  const [a, b, c] = octets;
  if (a === 0) return true;                             // 0.0.0.0/8 unspecified
  if (a === 10) return true;                            // 10/8 private
  if (a === 127) return true;                           // loopback
  if (a === 169 && b === 254) return true;              // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;     // 172.16/12
  if (a === 192 && b === 168) return true;              // 192.168/16
  if (a === 192 && b === 0 && c === 0) return true;     // 192.0.0/24 IETF
  if (a === 100 && b >= 64 && b <= 127) return true;    // CGNAT 100.64/10
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18/15
  if (a === 192 && b === 0 && c === 2) return true;     // TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true;  // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true;   // TEST-NET-3
  if (a >= 224) return true;                            // multicast, reserved, broadcast
  return false;
}

function ipv4ToHextets(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return [((parts[0] << 8) | parts[1]), ((parts[2] << 8) | parts[3])];
}

export function isBlockedIpv6(ip) {
  let clean = String(ip).toLowerCase();
  const zone = clean.indexOf('%');
  if (zone !== -1) clean = clean.slice(0, zone);
  if (!clean.includes(':')) return null;

  // Embedded IPv4 forms: ::ffff:a.b.c.d, ::ffff:0:a.b.c.d, and hex pairs.
  const lastColon = clean.lastIndexOf(':');
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
    const v4 = clean.slice(lastColon + 1);
    if (isBlockedIpv4(v4)) return true;
    clean = clean.slice(0, lastColon + 1) + '0:0';
  }

  const [head, tail] = clean.split('::');
  const headParts = head ? head.split(':').filter(Boolean) : [];
  const tailParts = tail !== undefined ? (tail ? tail.split(':').filter(Boolean) : []) : null;
  let groups;
  if (tailParts === null) {
    groups = headParts;
  } else {
    const missing = 8 - headParts.length - tailParts.length;
    if (missing < 0) return null;
    groups = [...headParts, ...Array(missing).fill('0'), ...tailParts];
  }
  if (groups.length !== 8) return null;
  const h = groups.map(g => parseInt(g, 16));
  if (h.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;

  const allZeroPrefix = h.slice(0, 8).every(n => n === 0);
  if (allZeroPrefix) return true;                                  // :: unspecified
  if (h.slice(0, 7).every(n => n === 0) && h[7] === 1) return true; // ::1 loopback
  if ((h[0] & 0xfe00) === 0xfc00) return true;                      // fc00::/7 unique-local
  if ((h[0] & 0xffc0) === 0xfe80) return true;                      // fe80::/10 link-local
  if ((h[0] & 0xff00) === 0xff00) return true;                      // ff00::/8 multicast
  // IPv6 transition prefixes that EMBED an IPv4 address. Each can carry
  // 127.0.0.1 or 169.254.169.254 past a check that only understands the v4
  // dotted form, so they are refused whole rather than decoded.
  if (h[0] === 0x2002) return true;                                 // 2002::/16 6to4
  if (h[0] === 0x0064 && h[1] === 0xff9b) return true;              // 64:ff9b::/96 NAT64
  if (h[0] === 0x2001 && h[1] === 0x0000) return true;              // 2001::/32 Teredo
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;              // 2001:db8::/32 documentation
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // 100::/64 discard-only
  // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible ::/96
  if (h.slice(0, 5).every(n => n === 0) && (h[5] === 0xffff || h[5] === 0)) {
    const reconstructed = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
    return isBlockedIpv4(reconstructed) !== false;
  }
  return false;
}

/** Returns true when the address must not be contacted. Unknown forms are blocked. */
export function isBlockedAddress(address) {
  const value = String(address || '').trim();
  if (!value) return true;
  if (value.includes(':')) {
    const verdict = isBlockedIpv6(value);
    return verdict === null ? true : verdict;
  }
  const verdict = isBlockedIpv4(value);
  return verdict === null ? true : verdict;
}

export function isIpLiteral(host) {
  const value = String(host || '').trim();
  return IPV4_RE.test(value) || value.includes(':');
}

function parseHostPort(authority, defaultPort) {
  const value = String(authority || '').trim();
  if (!value) return null;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end === -1) return null;
    return { host: value.slice(1, end), port: Number(value.slice(end + 1).replace(/^:/, '') || defaultPort) };
  }
  const idx = value.lastIndexOf(':');
  if (idx === -1) return { host: value, port: defaultPort };
  const port = Number(value.slice(idx + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: value.slice(0, idx), port };
}

export function createEgressGuard(options = {}) {
  const resolveHost = options.resolveHost || (async host => (await dns.lookup(host, { all: true })).map(r => r.address));
  const connectFn = options.connect || ((port, host) => net.connect({ port, host }));
  const isBlocked = options.isBlocked || isBlockedAddress;
  const onBlocked = options.onBlocked || (() => {});
  const log = options.log || (() => {});

  async function authorize(host, port) {
    // A hostname is not an address: only literals are judged here, everything
    // else must be resolved and judged post-resolution.
    if (isIpLiteral(host) && isBlocked(host)) return { ok: false, reason: `blocked address ${host}` };
    if (!isIpLiteral(host) && !host) return { ok: false, reason: 'missing host' };
    let addresses;
    try { addresses = await resolveHost(host); }
    catch (error) { return { ok: false, reason: `DNS resolution failed for ${host}: ${error.message}` }; }
    if (!Array.isArray(addresses) || addresses.length === 0) return { ok: false, reason: `no addresses for ${host}` };
    const bad = addresses.find(address => isBlocked(address));
    if (bad) return { ok: false, reason: `${host} resolves to blocked address ${bad}` };
    return { ok: true, address: addresses[0], addresses };
  }

  const server = http.createServer((req, res) => {
    // Absolute-form HTTP proxying. Validate, then connect to the pinned IP.
    let target;
    try { target = new URL(req.url); }
    catch { res.writeHead(400); res.end('Bad proxy request'); return; }
    if (!/^https?:$/.test(target.protocol)) { res.writeHead(400); res.end('Unsupported scheme'); return; }
    const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    authorize(target.hostname, port).then(result => {
      if (!result.ok) {
        onBlocked({ host: target.hostname, port, reason: result.reason });
        log(`egress blocked: ${result.reason}`);
        res.writeHead(403); res.end('Blocked by egress policy'); return;
      }
      const upstream = http.request({
        host: result.address,
        port,
        method: req.method,
        path: target.pathname + target.search,
        headers: { ...req.headers, host: target.host },
      }, up => { res.writeHead(up.statusCode || 502, up.headers); up.pipe(res); });
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('Upstream error'); });
      req.pipe(upstream);
    }).catch(() => { if (!res.headersSent) res.writeHead(502); res.end('Egress guard error'); });
  });

  server.on('connect', (req, socket, head) => {
    const parsed = parseHostPort(req.url, 443);
    const deny = (why) => {
      onBlocked({ host: parsed?.host, port: parsed?.port, reason: why });
      log(`egress blocked: ${why}`);
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    };
    if (!parsed) { deny('malformed CONNECT target'); return; }
    authorize(parsed.host, parsed.port).then(result => {
      if (!result.ok) { deny(result.reason); return; }
      // Dial the validated IP; the hostname is never resolved again.
      const upstream = connectFn(parsed.port, result.address);
      upstream.on('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      upstream.on('error', () => { socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); });
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => upstream.destroy());
    }).catch(() => deny('egress guard error'));
  });

  return {
    server,
    authorize,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const address = server.address();
          resolve({ port: address.port, host, url: `http://${host}:${address.port}` });
        });
      });
    },
    close() { return new Promise(resolve => server.close(() => resolve())); },
  };
}

// ---------------------------------------------------------------------------
// Proxy plumbing for CHILD processes.
//
// Passing --proxy to the yt-dlp we start is not enough: yt-dlp hands fragment
// URLs to ffmpeg for muxing, live ingest feeds resolved stream URLs straight to
// a real ffmpeg, and ffprobe probes those URLs itself. Each of those is a
// separate process with its own socket, so each must be told about the guard or
// it is an unguarded egress path. FFmpeg's HTTP protocol honours the
// http_proxy/https_proxy environment variables; yt-dlp honours both the flag
// and the environment.

// Sentinel used when the guard could not start and no operator proxy exists:
// pointing children at a closed loopback port means every network operation
// fails instead of silently falling back to direct egress (fail closed).
const FAIL_CLOSED_PROXY = 'http://127.0.0.1:9';

export function resolveProxyUrl(env = process.env) {
  if (String(env?.VIRACUT_EGRESS_BLOCKED || '').trim() === '1') return FAIL_CLOSED_PROXY;
  // Only a proxy Clipvoro itself configured counts as the egress guard: the
  // guard server started in index.js (published as YTDLP_PROXY_URL /
  // VIRACUT_EGRESS_URL) or an operator proxy named through the YTDLP_*
  // variables. A generic ambient HTTP(S)_PROXY is host networking config,
  // not an SSRF policy — it may happily fetch private addresses, and it
  // comes with NO_PROXY semantics that must be honoured as a pair.
  // Treating the ambient proxy as the guard and stripping NO_PROXY routed
  // even loopback media through an external proxy, which EOF'd the
  // connection (ffmpeg exit 187, zero segments — defect D3). When no
  // Clipvoro proxy is configured, children simply inherit the ambient
  // proxy + NO_PROXY unchanged (see childEgressEnv), so host egress
  // routing still applies; production containment is unaffected because
  // index.js always publishes the guard (or the fail-closed sentinel)
  // through the variables above.
  for (const key of ['YTDLP_PROXY_URL', 'YTDLP_PROXY', 'VIRACUT_EGRESS_URL']) {
    const value = String(env?.[key] ?? '').trim();
    if (value) return value;
  }
  return null;
}

/**
 * Environment for a child process that may fetch attacker-influenced URLs.
 * NO_PROXY is dropped: leaving it in place would punch a hole straight through
 * the guard back to direct egress.
 */
export function childEgressEnv(env = process.env, base = process.env) {
  const proxy = resolveProxyUrl(env);
  const out = { ...base };
  if (!proxy) return out;
  for (const key of ['NO_PROXY', 'no_proxy', 'NO_PROXY_URL']) delete out[key];
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) out[key] = proxy;
  return out;
}

/**
 * Minimal redirect-following GET that refuses non-public destinations on every
 * hop. Node's global fetch follows redirects internally and ignores proxy
 * environment variables, so a public URL that redirects to 169.254.169.254 was
 * reachable there. Here each hop is resolved, judged, then dialled by the exact
 * address that was judged (SNI/certificate checks still use the hostname).
 */
export async function fetchGuarded(inputUrl, options = {}) {
  const isBlocked = options.isBlocked || isBlockedAddress;
  const resolveHost = options.resolveHost
    || (async host => (await dns.lookup(host, { all: true })).map(r => r.address));
  const maxRedirects = options.maxRedirects ?? 4;
  const timeoutMs = options.timeoutMs ?? 8000;
  const headers = options.headers || {};
  let current = new URL(inputUrl);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!/^https?:$/.test(current.protocol)) throw new Error(`Refusing non-HTTP URL ${current.protocol}`);
    const addresses = await resolveHost(current.hostname);
    if (!Array.isArray(addresses) || addresses.length === 0) throw new Error(`No addresses for ${current.hostname}`);
    const blocked = addresses.find(address => isBlocked(address));
    if (blocked) throw new Error(`${current.hostname} resolves to blocked address ${blocked}`);
    const pinned = addresses[0];
    const secure = current.protocol === 'https:';
    const port = Number(current.port || (secure ? 443 : 80));
    const res = await new Promise((resolve, reject) => {
      const request = (secure ? https : http).request({
        hostname: pinned,
        port,
        path: current.pathname + current.search,
        method: 'GET',
        headers: { ...headers, host: current.host },
        servername: current.hostname,
        timeout: timeoutMs,
      }, resolve);
      request.on('timeout', () => request.destroy(new Error('egress timeout')));
      request.on('error', reject);
      request.end();
    });
    const location = res.headers?.location;
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && location) {
      res.resume();
      current = new URL(location, current);
      continue;
    }
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    return { status: res.statusCode, headers: res.headers, url: current.toString(), body, text: body.toString('utf8') };
  }
  throw new Error('Too many redirects');
}

/**
 * Start the guard unless an operator has supplied their own egress proxy or
 * explicitly disabled it. Returns null when no guard was started, and
 * `{ unavailable: true }` when it failed — the caller must then fail closed.
 */
export async function startEgressGuard(env = process.env) {
  if (String(env.VIRACUT_EGRESS_GUARD || '').trim().toLowerCase() === 'off') return null;
  if (String(env.YTDLP_PROXY_URL || '').trim()) return null; // operator's own proxy wins
  try {
    const guard = createEgressGuard({ log: message => console.warn(`[egress] ${message}`), onBlocked: () => {} });
    const info = await guard.listen(Number(env.VIRACUT_EGRESS_PORT || 0) || 0, '127.0.0.1');
    console.log(`🛡️  Egress guard active on ${info.url}`);
    return { ...guard, ...info };
  } catch (error) {
    console.warn(`[egress] guard unavailable: ${error.message}. Media egress now fails closed (children are pointed at a closed port); set YTDLP_PROXY_URL to an approved proxy or VIRACUT_EGRESS_GUARD=off to run without containment.`);
    return { unavailable: true, reason: error.message };
  }
}
