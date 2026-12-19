// Verification harness only. Both the app checkout and the test database are disposable.
// Materialize state using the same persistence, archive and media modules as the app.
import fs from 'node:fs';
import pg from 'pg';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {createPersister} from './server/persist.js';
import {createMediaOwnership} from './server/media-ownership.js';

const {MODE,PGHOST}=process.env;
assert.equal(PGHOST,'cv-database');
assert.equal(process.env.DATABASE_URL,'');
const pool = new pg.Pool({host:PGHOST,user:'postgres',database:'postgres',max:2});
const dataDir='/app/data', exportsDir='/app/public/exports';
const p=createPersister(dataDir,{pool});
const registry=createMediaOwnership({dataDir,exportsDir,persister:p});
try {
  if(MODE==='recover'){
    assert.ok(!fs.existsSync(dataDir+'/users.json'));
    assert.equal(fs.readdirSync(exportsDir).filter(s=>s.endsWith('.mp4')).length,0);
  }
  assert.equal(await p.init(['users.json','wallets.json','media-owners.json']),true);
  const raw=JSON.parse(fs.readFileSync(dataDir+'/media-owners.json','utf8'));
  const found=Object.entries(raw).filter(([key,v])=>key.startsWith('/exports/clipvoro-') && v.kind==='export' && v.finishedAt);
  assert.equal(found.length,1);
  const [[rel,{ownerId}]]=found;
  const name=rel.slice('/exports/'.length);
  assert.match(name,/^clipvoro-\d+-[a-f0-9]{8}\.mp4$/);
  const disk=exportsDir+'/'+name;
  if(MODE==='seed'){
    const ticket=await p.exportArchive.prepare(disk,ownerId);
    assert.match(ticket.sha256,/^[a-f0-9]{64}$/);
    const receipt=await p.exportArchive.settle(ticket);
    assert.ok(receipt.restoreUntil>Date.now());
    console.log('SOURCE_DIGEST',ticket.sha256);
  }else{
    assert.equal(MODE,'recover');
    assert.equal(fs.existsSync(disk),false);
    registry.backfill();
    assert.equal(registry.canAccess(rel,{id:ownerId}),false);
    const list=await registry.history(ownerId);
    assert.ok(list.length===1 && list[0].available);
    assert.equal(await p.exportArchive.restore(name,'other',exportsDir),null);
    const rec=await p.exportArchive.restore(name,ownerId,exportsDir);
    assert.ok(rec);
    registry.restored(name,ownerId,rec);
    assert.equal(registry.canAccess(rel,{id:ownerId}),true);
    assert.equal(registry.canAccess(rel,{id:'other'}),false);
    console.log('RECOVERED_DIGEST',createHash('sha256').update(fs.readFileSync(disk)).digest('hex'));
  }
} catch(e) {console.log('Restore fixture failed',MODE,e.name,e.code?.slice(0,14));process.exitCode=1;}
finally {await p.close();}
