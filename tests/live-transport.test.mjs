import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLiveTransport } from '../server/live-transport.js';
import { createLiveBudget } from '../server/live-budget.js';

const approvedUrl = 'https://www.youtube.com/watch?v=Ohc6WoPROxc';

test('worker authenticates, isolates sessions and meters private clip delivery', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'live-transport-'));
  const ledger = path.join(dir, 'usage.json');
  const token = 'test-only-'.repeat(4);
  const budget = createLiveBudget({ file: ledger, period: 'fixture', maxSeconds: 100, maxBytes: 50, requireExisting: true });
  assert.throws(() => budget.reserve({ seconds: 1, bytes: 1 }), /missing/);
  await fs.writeFile(ledger, JSON.stringify({ period: 'fixture', seconds: 0, bytes: 0 }));
  const media = Buffer.from('test clip bytes');
  await fs.writeFile(path.join(dir, 'clip.mp4'), media);
  const sessions = [];
  const clips = [{ filename: 'clip.mp4', sessionId: 's1', status: 'ready' }];
  const live = {
    listSessions: () => sessions,
    sessionOwner: sessionId => sessions.find(s => s.id === sessionId)?.owner,
    listClips: () => clips,
    async start({ owner, captionLang }) {
      assert.equal(captionLang, 'english');
      sessions.push({ id: 's1', owner });
      return { id: 's1' };
    },
    async manualClip(_sessionId, _seconds, signal) {
      return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
    async stop(sessionId) { return { id: sessionId, status: 'ended' }; },
  };
  const sendJson = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  const route = createLiveTransport({ mode: 'worker', token, live, exportsDir: dir, sendJson, allowedSources: approvedUrl,
    reserveTransfer: bytes => budget.reserve({ seconds: 0, bytes }) });
  const server = http.createServer((req, res) => void route(req, res, new URL(req.url, 'http://localhost')));
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const base = 'http://127.0.0.1:' + server.address().port;
    const headers = owner => ({ authorization: 'Bearer ' + token, 'x-live-owner': owner });
    assert.equal((await fetch(base + '/api/live/sessions')).status, 401);
    const start = url => fetch(base + '/api/live/start', {
      method: 'POST', headers: headers('owner-a'), body: JSON.stringify({ url, owner: 'owner-b', captionLang: 'english' }),
    });
    assert.equal((await start('https://twitch.tv/unsupported')).status, 403);
    const started = await start(approvedUrl);
    assert.equal(started.status, 200);
    const download = base + '/api/live/download?sessionId=s1&filename=clip.mp4';
    assert.equal((await fetch(download, { headers: headers('owner-b') })).status, 404);
    assert.equal((await fetch(base + '/exports/clip.mp4', { headers: headers('owner-a') })).status, 404);
    assert.deepEqual(Buffer.from(await (await fetch(download, { headers: headers('owner-a') })).arrayBuffer()), media);
    assert.equal(JSON.parse(await fs.readFile(ledger, 'utf8')).bytes, media.length);
    const startedRender = await fetch(base + '/api/live/clip', { method: 'POST', headers: headers('owner-a'), body: '{"sessionId":"s1"}' });
    assert.equal(startedRender.status, 202);
    const { jobId } = await startedRender.json();
    const cancel = owner => fetch(base + '/api/live/cancel-render', { method: 'POST', headers: headers(owner), body: JSON.stringify({jobId}) });
    assert.equal((await cancel('owner-b')).status, 404);
    assert.equal((await cancel('owner-a')).status, 200);
    const state = await (await fetch(base + '/api/live/render-job?jobId=' + jobId, { headers: headers('owner-a') })).json();
    assert.equal(state.status, 'cancelled');
    const stopped = await fetch(base + '/api/live/stop', { method: 'POST', headers: headers('owner-a'), body: '{"sessionId":"s1"}' });
    assert.equal((await stopped.json()).session.status, 'ended');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('platforms source policy accepts any supported platform URL and rejects everything else', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'live-transport-'));
  const token = 'test-only-'.repeat(4);
  const sessions = [];
  const live = {
    listSessions: () => sessions,
    sessionOwner: sessionId => sessions.find(s => s.id === sessionId)?.owner,
    listClips: () => [],
    async start({ owner, url }) { sessions.push({ id: 's' + sessions.length, owner, url }); return { id: 'sx' }; },
    async stop(sessionId) { return { id: sessionId, status: 'ended' }; },
  };
  const sendJson = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  const route = createLiveTransport({ mode: 'worker', token, live, exportsDir: dir, sendJson, sourcePolicy: 'platforms' });
  const server = http.createServer((req, res) => void route(req, res, new URL(req.url, 'http://localhost')));
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const base = 'http://127.0.0.1:' + server.address().port;
    const start = url => fetch(base + '/api/live/start', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-live-owner': 'owner-a' }, body: JSON.stringify({ url }),
    });
    assert.equal((await start('https://www.twitch.tv/somechannel')).status, 200);
    assert.equal((await start('https://www.youtube.com/watch?v=live123')).status, 200);
    assert.equal((await start('https://kick.com/somechannel')).status, 200);
    assert.equal((await start('https://example.com/stream')).status, 403);
    assert.equal((await start('https://evil-youtube.com/watch?v=x')).status, 403);
    assert.equal((await start('http://www.twitch.tv/somechannel')).status, 403);
    assert.equal(sessions.length, 3);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('control plane forwards authenticated ownership and charges only ready clips', async () => {
  let credits = 0;
  let released = 0;
  let succeed = false;
  const sendJson = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  const route = createLiveTransport({ mode: 'control', token: 'test-only-'.repeat(4),
    workerUrl: 'https://worker.example/', auth: { getSessionUser: () => ({ id: 'trusted-owner' }) },
    billing: { reserveExport: () => ({ commit: () => ({ credits: ++credits }), release: () => { released++; } }) },
    sendJson,
    fetcher: async (url, options) => {
      assert.equal(url.origin, 'https://worker.example');
      assert.equal(options.headers['X-Live-Owner'], 'trusted-owner');
      assert.equal(options.redirect, 'error');
      return Response.json(succeed ? { clip: { status: 'ready', filename: 'clip.mp4', sessionId: 's1' } }
        : { error: 'fixture failure' }, { status: succeed ? 200 : 503 });
    },
  });
  const server = http.createServer((req, res) => void route(req, res, new URL(req.url, 'http://localhost')));
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const request = () => fetch('http://127.0.0.1:' + server.address().port + '/api/live/clip',
      { method: 'POST', body: '{"sessionId":"s1","owner":"spoofed"}' });
    const unsupported = await fetch('http://127.0.0.1:' + server.address().port + '/api/live/start',
      { method: 'POST', body: JSON.stringify({ url: approvedUrl }) });
    assert.equal(unsupported.status, 403);
    const wait = async (res) => {
      assert.equal(res.status, 202);
      const {jobId} = await res.json();
      for (let i = 0; i < 20; i++) {
        const state = await (await fetch('http://127.0.0.1:' + server.address().port + '/api/live/render-job?jobId=' + jobId)).json();
        if (state.status !== 'running') return state;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail('job did not finish');
    };
    assert.equal((await wait(await request())).status, 'error');
    assert.equal(credits, 0);
    succeed = true;
    const result = await wait(await request());
    assert.equal(result.status, 'done');
    assert.equal(result.clip.downloadUrl, '/api/live/download?sessionId=s1&filename=clip.mp4');
    assert.equal(credits, 1);
    assert.equal(released, 2);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
