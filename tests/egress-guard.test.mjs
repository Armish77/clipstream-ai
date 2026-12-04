// Downstream SSRF policy: address classification plus the guard proxy that
// enforces it on every connection (redirects, fragments and rebinding included).
// No third-party infrastructure is contacted; all servers are loopback fakes
// and the DNS resolver is injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import { isBlockedAddress, createEgressGuard, childEgressEnv, resolveProxyUrl, fetchGuarded } from '../server/egress-guard.js';

test('IPv4 private, loopback, CGNAT, link-local and reserved ranges are blocked', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '198.18.0.1', '224.0.0.1', '255.255.255.255']) {
    assert.equal(isBlockedAddress(ip), true, `${ip} must be blocked`);
  }
});

test('public IPv4 addresses are allowed', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '142.250.72.14', '172.32.0.1', '11.0.0.1']) {
    assert.equal(isBlockedAddress(ip), false, `${ip} must be allowed`);
  }
});

test('IPv6 loopback, unique-local, link-local, mapped and multicast forms are blocked', () => {
  for (const ip of ['::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:10.0.0.1']) {
    assert.equal(isBlockedAddress(ip), true, `${ip} must be blocked`);
  }
});

test('public IPv6 addresses are allowed', () => {
  for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isBlockedAddress(ip), false, `${ip} must be allowed`);
  }
});

test('malformed or unrecognised hosts are refused rather than assumed safe', () => {
  for (const value of ['', 'not-an-ip', '999.1.1.1', '1.2.3']) {
    assert.equal(isBlockedAddress(value), true, `${JSON.stringify(value)} must be refused`);
  }
});

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function startGuard(resolveMap, extra = {}) {
  const guard = createEgressGuard({
    resolveHost: async host => {
      const mapped = resolveMap[host];
      if (!mapped) throw new Error(`no such host ${host}`);
      return Array.isArray(mapped) ? mapped : [mapped];
    },
    ...extra,
  });
  const info = await guard.listen(0, '127.0.0.1');
  return { guard, info };
}

function connectViaGuard(guardPort, target) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: guardPort, method: 'CONNECT', path: target });
    req.on('connect', (res, socket) => { resolve({ status: res.statusCode, socket }); });
    req.on('response', res => { resolve({ status: res.statusCode, socket: null }); });
    req.on('error', reject);
    req.end();
  });
}

test('CONNECT to a host resolving to cloud metadata is refused 403', async () => {
  const { guard, info } = await startGuard({ 'metadata.example': '169.254.169.254' });
  const res = await connectViaGuard(info.port, 'metadata.example:80');
  assert.equal(res.status, 403);
  res.socket?.destroy();
  await guard.close();
});

test('CONNECT is refused when ANY resolved address is private (rebinding-safe)', async () => {
  const { guard, info } = await startGuard({ 'mixed.example': ['1.1.1.1', '127.0.0.1'] });
  const res = await connectViaGuard(info.port, 'mixed.example:443');
  assert.equal(res.status, 403);
  res.socket?.destroy();
  await guard.close();
});

test('a name that re-resolves to a private address between requests is refused', async () => {
  let call = 0;
  const guard = createEgressGuard({ resolveHost: async () => (++call === 1 ? ['1.1.1.1'] : ['10.0.0.5']) });
  const info = await guard.listen(0, '127.0.0.1');
  const first = await connectViaGuard(info.port, 'rebind.example:443').catch(() => ({ status: 502, socket: null }));
  first.socket?.destroy();
  const second = await connectViaGuard(info.port, 'rebind.example:443');
  assert.equal(second.status, 403, 'second (rebound) resolution is refused');
  second.socket?.destroy();
  await guard.close();
});

test('CONNECT to an allowed host tunnels to the validated address', async () => {
  const echo = net.createServer(socket => { socket.on('data', d => socket.write(`echo:${d}`)); });
  const echoPort = await listen(echo);
  // The resolver reports a "public" address but the injected connector dials the
  // local echo server, so no real network traffic leaves the machine.
  const guard = createEgressGuard({
    resolveHost: async () => ['1.1.1.1'],
    connect: port => net.connect({ port: echoPort, host: '127.0.0.1' }),
  });
  const info = await guard.listen(0, '127.0.0.1');
  const res = await connectViaGuard(info.port, 'allowed.example:443');
  assert.equal(res.status, 200);
  const reply = await new Promise(resolve => {
    res.socket.once('data', d => resolve(d.toString()));
    res.socket.write('ping');
  });
  assert.equal(reply, 'echo:ping');
  res.socket.destroy();
  await guard.close();
  await new Promise(r => echo.close(r));
});

test('plain HTTP proxying refuses a private destination', async () => {
  const { guard, info } = await startGuard({ 'internal.example': '10.1.2.3' });
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: info.port, method: 'GET', path: 'http://internal.example/secret' });
    req.on('response', res => { resolve(res.statusCode); res.resume(); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
  await guard.close();
});

test('direct IP literals are refused without any DNS lookup', async () => {
  let lookups = 0;
  const guard = createEgressGuard({ resolveHost: async () => { lookups++; return ['1.1.1.1']; } });
  const info = await guard.listen(0, '127.0.0.1');
  for (const target of ['169.254.169.254:80', '[::1]:443', '10.0.0.1:8080']) {
    const res = await connectViaGuard(info.port, target);
    assert.equal(res.status, 403, `${target} must be refused`);
    res.socket?.destroy();
  }
  assert.equal(lookups, 0, 'literal IPs must be judged without resolving');
  await guard.close();
});

// --- child-process containment and guarded fetch ---------------------------
// Passing --proxy to one yt-dlp is not containment: yt-dlp's ffmpeg/ffprobe and
// the live resolver each open their own sockets. These cover the shared wiring.

test('resolveProxyUrl fails closed when the guard could not start', () => {
  assert.equal(resolveProxyUrl({ VIRACUT_EGRESS_BLOCKED: '1' }), 'http://127.0.0.1:9');
  assert.equal(resolveProxyUrl({ YTDLP_PROXY_URL: 'http://guard.internal:9000' }), 'http://guard.internal:9000');
  assert.equal(resolveProxyUrl({ YTDLP_PROXY: 'http://guard.internal:9001' }), 'http://guard.internal:9001');
  assert.equal(resolveProxyUrl({}), null);
});

test('childEgressEnv routes every child through the guard and drops NO_PROXY', () => {
  const env = childEgressEnv(
    { YTDLP_PROXY_URL: 'http://127.0.0.1:4567', NO_PROXY: '169.254.169.254,localhost', no_proxy: '*' },
    { PATH: '/usr/bin' },
  );
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    assert.equal(env[key], 'http://127.0.0.1:4567', `${key} must point at the guard`);
  }
  assert.equal('NO_PROXY' in env, false, 'NO_PROXY would bypass the guard');
  assert.equal('no_proxy' in env, false);
  assert.equal(env.PATH, '/usr/bin');
});

test('a redirect to cloud metadata is refused before it is contacted', async () => {
  const target = http.createServer((req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  const port = await listen(target);
  await assert.rejects(
    () => fetchGuarded(`http://public.test:${port}/go`, {
      resolveHost: async host => (host === 'public.test' ? ['127.0.0.1'] : [host]),
      isBlocked: address => address !== '127.0.0.1',
    }),
    /blocked address 169\.254\.169\.254/,
  );
  target.closeAllConnections?.();
  await new Promise(r => target.close(r));
});

test('a public redirect chain is followed and the body is returned', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/start') { res.writeHead(301, { location: '/final' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('guarded-ok');
  });
  const port = await listen(server);
  const result = await fetchGuarded(`http://public.test:${port}/start`, {
    resolveHost: async () => ['127.0.0.1'],
    isBlocked: () => false,
  });
  assert.equal(result.status, 200);
  assert.equal(result.text, 'guarded-ok');
  assert.match(result.url, /\/final$/);
  server.closeAllConnections?.();
  await new Promise(r => server.close(r));
});

test('live resolution and ingest cannot bypass the guard', async () => {
  const source = fs.readFileSync(new URL('../server/live.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /'--proxy',\s*''/, 'live yt-dlp must never disable the proxy');
  assert.match(source, /childEgressEnv\(\)/, 'ffmpeg/ffprobe children must inherit guard egress');
  assert.match(source, /fetchGuarded\(/, 'channel probes must validate every redirect hop');
  assert.doesNotMatch(source, /await fetch\(/, 'unguarded fetch follows private redirects');
});
