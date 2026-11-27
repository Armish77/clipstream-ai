import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCampaigns, createCampaignFeed } from '../server/campaigns.js';
const row = {id:'ab601e43-9404-4375-8e1e-2b49db1aef26',title:'A "quoted" [campaign]',brand:'Test',type:'cpm',payoutSortRaw:2,budgetTotalRaw:100,availableBudgetRaw:80,launchedAtMs:1795000000000,thumbnail:'javascript:alert(1)',platforms:['youtube','bad']};
const html = `<script>self.__next_f.push([1,${JSON.stringify(JSON.stringify({campaigns:[row,row]}))}])</script>`;
test('parses streamed JSON, deduplicates and validates untrusted values',()=>{
  const rows=parseCampaigns(html); assert.equal(rows.length,1); assert.equal(rows[0].title,row.title); assert.equal(rows[0].launched,1795000000); assert.equal(rows[0].thumb,''); assert.deepEqual(rows[0].platforms,['youtube']);
  assert.deepEqual(parseCampaigns('<html>Unavailable</html>'),[]);
});
test('shares requests, caches results and identifies stale data after failure',async()=>{
  let count=0, clock=2000000, fail=false;
  const feed=createCampaignFeed(async()=>{count++; await new Promise(r=>setTimeout(r,5)); if(fail) throw Error('offline'); return new Response(html);},()=>clock);
  const [a,b]=await Promise.all([feed(),feed()]); assert.equal(count,1); assert.deepEqual(a,b); assert.equal(a.stale,false);
  await feed(); assert.equal(count,1);
  clock+=1800001; fail=true; assert.equal((await feed()).stale,true); assert.equal(count,2);
  await feed(); assert.equal(count,2);
});
test('empty or failed initial feed returns an actionable error with cooldown',async()=>{
  let calls=0; const feed=createCampaignFeed(async()=>{calls++;return new Response('no campaigns');});
  await assert.rejects(feed(),/temporarily unavailable/); await assert.rejects(feed(),/temporarily unavailable/); assert.equal(calls,1);
});
