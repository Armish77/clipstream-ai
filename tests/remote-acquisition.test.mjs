import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { AcquisitionError, ERROR_CODES, RemoteAcquisitionProvider } from '../server/acquisition.js';

const PAYLOAD = Buffer.alloc(64 * 1024, 7);

/** Minimal stand-in for scripts/acquisition-service.mjs. */
function startService({ token = 'test-token', declaredLength = PAYLOAD.length } = {}) {
  const seen = { auth: null, body: null };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.auth = req.headers.authorization || null;
      seen.body = body;
      if (!req.url.endsWith('/acquire')) { res.writeHead(404); return res.end(); }
      if (token && req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized', code: 'UNAUTHORIZED' }));
      }
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(declaredLength),
        'x-source-title': encodeURIComponent('Me at the zoo'),
      });
      res.end(PAYLOAD);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }));
  });
}

describe('Remote acquisition provider (split-host architecture)', () => {
  let service;
  let jobDir;

  before(async () => {
    service = await startService();
    jobDir = await fs.mkdtemp(path.join(os.tmpdir(), 'viracut-remote-acq-'));
  });

  after(async () => {
    await new Promise((resolve) => service.server.close(resolve));
    await fs.rm(jobDir, { recursive: true, force: true });
  });

  it('streams the remote body to disk, sends the bearer token, and decodes the title', async () => {
    const provider = new RemoteAcquisitionProvider({
      baseUrl: `http://127.0.0.1:${service.port}`,
      token: 'test-token',
    });
    const n = Math.random().toString(16).slice(2, 8);
    const dir = path.join(jobDir, `ok-${n}`);
    await fs.mkdir(dir, { recursive: true });

    const result = await provider.acquire({
      jobId: `job-${n}`,
      sourceUrl: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
      jobDir: dir,
      maxFileSizeBytes: 10 * 1024 * 1024,
    });

    const stat = await fs.stat(result.filePath);
    assert.equal(stat.size, PAYLOAD.length);
    assert.equal(result.title, 'Me at the zoo');
    assert.equal(result.diagnostics.viaRemote, true);
    assert.equal(service.seen.auth, 'Bearer test-token');
    assert.match(JSON.parse(service.seen.body).url, /youtube\.com\/watch/);
    assert.equal(JSON.parse(service.seen.body).timeoutMs, 270_000);
  });

  it('reports a worker 504 as a timeout without retrying', async () => {
    let calls = 0;
    const provider = new RemoteAcquisitionProvider({
      baseUrl: 'https://worker.example',
      fetchImpl: async () => {
        calls++;
        return Response.json({ error: 'Worker download or mux exceeded its time budget.' }, { status: 504 });
      },
    });
    await assert.rejects(provider.acquire({ jobId: 'deadline', jobDir, sourceUrl: 'https://example.com/video.mp4' }),
      error => error.code === 'TIMEOUT');
    assert.equal(calls, 1);
  });

  it('aborts the transfer and deletes the partial file when the byte cap is exceeded', async () => {
    const provider = new RemoteAcquisitionProvider({
      baseUrl: `http://127.0.0.1:${service.port}`,
      token: 'test-token',
    });
    const dir = path.join(jobDir, 'cap');
    await fs.mkdir(dir, { recursive: true });

    await assert.rejects(
      () => provider.acquire({
        jobId: 'job-cap',
        sourceUrl: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
        jobDir: dir,
        maxFileSizeBytes: 1024,
      }),
      (err) => err instanceof AcquisitionError && err.code === ERROR_CODES.QUOTA_EXHAUSTED,
    );
    assert.equal(await fs.readdir(dir).then(f => f.length), 0, 'no partial file survives a cap breach');
  });

  it('maps a rejected remote request onto the shared error taxonomy', async () => {
    const provider = new RemoteAcquisitionProvider({
      baseUrl: `http://127.0.0.1:${service.port}`,
      token: 'wrong-token',
    });
    await assert.rejects(
      () => provider.acquire({
        jobId: 'job-auth',
        sourceUrl: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
        jobDir,
      }),
      (err) => err instanceof AcquisitionError && /401/.test(err.message),
    );
  });

  it('reports itself unsupported (so the registry skips it) when no URL is configured', async () => {
    const provider = new RemoteAcquisitionProvider({});
    assert.equal(provider.supports(), false);
    await assert.rejects(
      () => provider.acquire({ jobId: 'x', sourceUrl: 'https://example.com/v.mp4', jobDir }),
      (err) => err instanceof AcquisitionError && err.code === ERROR_CODES.PROVIDER_UNAVAILABLE,
    );
  });
});
