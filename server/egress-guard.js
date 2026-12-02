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

/**
 * Start the guard unless an operator has supplied their own egress proxy or
 * explicitly disabled it. Returns null when no guard was started.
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
    console.warn(`[egress] guard unavailable, acquisition will run without downstream address enforcement: ${error.message}`);
    return null;
  }
}
