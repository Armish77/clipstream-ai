import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import https from 'node:https';
import { createHash, randomUUID } from 'node:crypto';
import { neonMedia } from '../server/neon-media.js';

const cfg = {CLIPVORO_NEON_MEDIA:'1',AWS_REGION:'us-east-2',CLIPVORO_MEDIA_BUCKET:'clipvoro-private-test',
  AWS_ENDPOINT_URL_S3:'https://br-qa-isolated.storage.c-8.us-east-2.aws.neon.tech',
  AWS_ACCESS_KEY_ID:randomUUID(),AWS_SECRET_ACCESS_KEY:randomUUID()};

test('storage is opt-in and rejects unrelated endpoints, paths, missing credentials and invalid keys',async()=>{
  assert.equal(neonMedia({}),null);
  for(const v of [{AWS_REGION:'other'},{AWS_SECRET_ACCESS_KEY:''},{CLIPVORO_MEDIA_BUCKET:'../other'},
    {AWS_ENDPOINT_URL_S3:cfg.AWS_ENDPOINT_URL_S3+'.invalid'},{AWS_ENDPOINT_URL_S3:'http://localhost'}])
    assert.throws(()=>neonMedia({...cfg,...v}));
  await assert.rejects(neonMedia(cfg).remove('../x'));
});

test('private export transport signs requests, rejects public or redirected probes before upload, and streams verified lengths',async t=>{
  const blobs=new Map(), key=randomUUID();
  let anonymous=200;
  t.mock.method(https,'request',(opts,done)=>{
    const parts=[];
    return new Writable({write(data,enc,cb){parts.push(data);cb();},final(cb){
      const body=Buffer.concat(parts), path=opts.path;
      const signed=!!opts.headers.Authorization;
      if(signed) {
        assert.ok(opts.headers.Authorization.startsWith('AWS4-HMAC-SHA256 '));
        assert.equal(opts.headers['X-Amz-Content-Sha256'],createHash('sha256').update(body).digest('hex'));
      }
      if(opts.method==='PUT'){assert.ok(signed);blobs.set(path,body);}
      if(opts.method==='DELETE'){assert.ok(signed);blobs.delete(path);}
      const data=blobs.get(path)||Buffer.alloc(0);
      const response=Readable.from([data]);
      response.statusCode=signed?(opts.method==='DELETE'?204:200):anonymous;
      response.headers={'content-length':String(data.length)};
      done(response);
      cb();
    }});
  });
  const storage=neonMedia(cfg);
  for(anonymous of [200,302,500]) {
    await assert.rejects(storage.upload(key,'unreadable',4),/public reads/);
    assert.equal(blobs.size,0);
  }
  anonymous=403;
  const file=new URL('./neon-media.test.mjs',import.meta.url);
  const {readFile}=await import('node:fs/promises');
  const expected=await readFile(file);
  const hash=await storage.upload(key,file,expected.length);
  assert.equal(hash,createHash('sha256').update(expected).digest('hex'));
  const chunks=[];
  for await (const part of await storage.download(key,expected.length)) chunks.push(part);
  assert.deepEqual(Buffer.concat(chunks),expected);
  await assert.rejects(storage.download(key,1),/stored size/);
  await storage.remove(key);
  assert.equal(blobs.size,0);
});
