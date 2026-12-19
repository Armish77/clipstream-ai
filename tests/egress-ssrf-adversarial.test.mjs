// Adversarial egress-guard suite: the bypass classes a URL pre-check cannot see.
//
// SourceValidator judges the URL the user submits. These cases attack what
// happens afterwards: IPv6 transition prefixes that embed an IPv4 address,
// numeric IPv4 obfuscation, hosts that resolve to a mix of public and private
// addresses (rebinding), redirects, and child-process proxy environment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  isBlockedAddress, createEgressGuard, fetchGuarded, childEgressEnv, resolveProxyUrl,
} from '../server/egress-guard.js';

const literalResolver = async host => [String(host).replace(/^\[|\]$/g, '')];
const guardFor = (options = {}) => createEgressGuard({ resolveHost: literalResolver, ...options });

test('IPv6 transition prefixes that can embed a private IPv4 address are blocked', () => {
  // Each of these can carry 127.0.0.1 / 169.254.169.254 through a translator.
  const cases = {
    '2002:7f00:1::1': '6to4 wrapping 127.0.0.1',
    '2002:a9fe:a9fe::1': '6to4 wrapping 169.254.169.254',
    '64:ff9b::a9fe:a9fe': 'NAT64 well-known prefix wrapping link-local metadata',
    '64:ff9b::7f00:1': 'NAT64 wrapping loopback',
    '2001::1': 'Teredo',
    '2001:db8::1': 'documentation-only prefix',
    '100::1': 'discard-only prefix',
  };
  for (const [address, why] of Object.entries(cases)) {
    assert.equal(isBlockedAddress(address), true, `${why} (${address}) must be blocked`);
  }
  // Public IPv6 must stay reachable: the guard is not a blanket v6 ban.
  for (const address of ['2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001:80f::200e']) {
    assert.equal(isBlockedAddress(address), false, `${address} is public and must pass`);
  }
});

test('loopback, ULA, link-local and IPv4-mapped forms stay blocked', () => {
  for (const address of ['::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0',
    '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:7f00:1', '::ffff:10.0.0.1']) {
    assert.equal(isBlockedAddress(address), true, `${address} must be blocked`);
  }
});

test('numeric IPv4 obfuscation is normalised before the guard judges it', () => {
  // WHATWG URL parsing collapses these to dotted-quad, so the guard only ever
  // sees the canonical form — but only if the guard is given a parsed URL.
  const normalised = ['http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/', 'http://127.1/'];
  for (const raw of normalised) {
    assert.equal(new URL(raw).hostname, '127.0.0.1', `${raw} normalises to loopback`);
  }
  for (const raw of ['http://0xa9fea9fe/', 'http://2852039166/']) {
    assert.equal(new URL(raw).hostname, '169.254.169.254', `${raw} normalises to link-local`);
  }
});

test('a host resolving to both public and private addresses is refused outright', async t => {
  // DNS rebinding: the second record is the one an unguarded client might use.
  const guard = guardFor({ resolveHost: async () => ['93.184.216.34', '169.254.169.254'] });
  const verdict = await guard.authorize('rebind.example', 443);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /blocked address 169\.254\.169\.254/);
  t.after(() => guard.close());
});

test('the proxy refuses an absolute-form request to cloud metadata without connecting', async t => {
  let connects = 0;
  const guard = guardFor({ connect: () => { connects += 1; throw new Error('must not connect'); } });
  const { port } = await guard.listen(0, '127.0.0.1');
  t.after(() => guard.close());
  const status = await new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, method: 'GET',
      path: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      headers: { host: '169.254.169.254' },
    }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
    request.end();
  });
  assert.equal(status, 403);
  assert.equal(connects, 0, 'the guard never opened a socket to the metadata endpoint');
});

test('CONNECT to a host that resolves private is refused', async t => {
  let connects = 0;
  const guard = guardFor({
    resolveHost: async () => ['10.0.0.5'],
    connect: () => { connects += 1; throw new Error('must not connect'); },
  });
  const { port } = await guard.listen(0, '127.0.0.1');
  t.after(() => guard.close());
  const reply = await new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: 'internal.example:443' });
    request.on('connect', (response, socket) => { socket.destroy(); resolve(`connected:${response.statusCode}`); });
    request.on('error', reject);
    request.end();
  }).catch(error => `error:${error.message}`);
  assert.match(String(reply), /error|403/);
  assert.equal(connects, 0);
});

test('a redirect into the metadata endpoint is refused on the hop that matters', async t => {
  const redirector = http.createServer((req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  await new Promise(resolve => redirector.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => redirector.close(resolve)));
  const { port } = redirector.address();
  await assert.rejects(
    () => fetchGuarded(`http://127.0.0.1:${port}/redirect`, { resolveHost: literalResolver }),
    /blocked address|Refusing non-HTTP|resolves to blocked/,
  );
});

test('fetchGuarded refuses non-HTTP schemes', async () => {
  await assert.rejects(() => fetchGuarded('file:///etc/passwd', { resolveHost: literalResolver }), /Refusing non-HTTP/);
  await assert.rejects(() => fetchGuarded('gopher://example.com/', { resolveHost: literalResolver }), /Refusing non-HTTP/);
});

test('child processes are given the guard for every protocol and lose NO_PROXY', () => {
  // The guard is the proxy Clipvoro configured (YTDLP_PROXY_URL, published
  // by index.js) — a generic ambient HTTPS_PROXY is host config, not a
  // guard, and is preserved with its NO_PROXY pair (defect D3).
  const env = childEgressEnv({ YTDLP_PROXY_URL: 'http://127.0.0.1:3128', NO_PROXY: '*', no_proxy: 'localhost' });
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    assert.equal(env[key], 'http://127.0.0.1:3128', `${key} must point at the guard`);
  }
  assert.equal(env.NO_PROXY, undefined, 'NO_PROXY would punch a hole through the guard');
  assert.equal(env.no_proxy, undefined);
});

test('an unavailable guard yields a closed-port proxy, never direct egress', () => {
  assert.equal(resolveProxyUrl({ VIRACUT_EGRESS_BLOCKED: '1' }), 'http://127.0.0.1:9');
  assert.equal(resolveProxyUrl({ VIRACUT_EGRESS_BLOCKED: '0' }), null);
  const env = childEgressEnv({ VIRACUT_EGRESS_BLOCKED: '1' });
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:9');
  assert.equal(env.http_proxy, 'http://127.0.0.1:9', 'ffmpeg reads the lowercase form');
});
