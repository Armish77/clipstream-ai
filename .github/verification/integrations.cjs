'use strict';
const {randomBytes} = require('node:crypto');
const assert=require('node:assert/strict');
const base='http://127.0.0.1:14330';
const id=()=>randomBytes(18).toString('hex');
let stage='app';
async function call(route,session='',body) {
  const r=await fetch(base+route,{redirect:'manual',headers:{...(session?{cookie:session}:{}),'Content-Type':'application/json'},method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)});
  const json=await r.json().catch(()=>({}));
  const sessionHeader=r.headers.get('set-cookie')?.split(';')[0];
  return {status:r.status,session:sessionHeader,json,location:r.headers.get('location')};
}
async function run(){
  let cfg=(await call('/api/billing/config')).json;
  assert.equal(cfg.paymentsEnabled,false);assert.equal(cfg.enforced,true);
  stage='google';
  const begin=await call('/api/auth/google');
  assert.equal(begin.status,302);
  const redirect=new URL(begin.location);
  assert.equal(redirect.origin,'https://accounts.google.com');
  assert.ok(redirect.searchParams.get('state')?.length>=32);
  const reject=await call('/api/auth/google/callback?code=fixture&state=unissued');
  assert.ok(reject.location?.startsWith('/?auth_error=')&&!reject.session);
  for (const route of ['/api/drive/connect','/api/youtube/connect']) assert.equal((await call(route)).status,403);
  assert.equal((await call('/api/drive/status')).json.connected,false);
  console.log('PASS purchases off, OAuth redirect structure, invalid state rejection, Drive/YouTube owner gates. No OAuth tokens requested.');
  stage='auth';
  let creds = {email:id()+'@example.invalid',password:id(),name:'Staging'};
  const a=await call('/api/auth/register','',creds);
  const b=await call('/api/auth/register','',{...creds,email:id()+'@example.invalid'});
  const me=async s=>(await call('/api/auth/me',s)).json;
  for(const u of [a,b]) {assert.ok(u.session);assert.equal((await me(u.session)).wallet.credits,3)}
  const w=(await me(a.session)).user.walletId;
  stage='ad consent';
  const ads=(v)=>call('/api/account/adult-ads-attestation',a.session,{attested:v});
  assert.equal((await ads('false')).status,400);
  assert.equal((await ads(true)).json.adEligible,false);
  assert.equal((await ads(false)).json.adEligible,false);
  for(const path of ['/api/ad-start','/api/ad-unlock'])assert.equal((await call(path,a.session,{})).status,503);
  stage='referral';
  const claim=()=>call('/api/referral/claim',b.session,{referrerId:w});
  assert.equal((await claim()).json.claimed,true);
  assert.equal((await claim()).json.claimed,false);
  for(const u of [a,b])assert.equal((await me(u.session)).wallet.credits,8);
  stage='session';
  await call('/api/auth/logout',a.session,{});
  assert.ok(!(await me(a.session)).user);
  const fresh=await call('/api/auth/login','',creds);
  assert.ok(fresh.session);assert.equal((await me(fresh.session)).wallet.credits,8);
  console.log('PASS 3 starter credits each, referral +5 each exactly once, invalid opt-in refused, ad eligibility disabled and rewards blocked, sign out and login. No ads served.');
}
run().catch(e=>{console.error('Integration gate failed',stage,e.name,e.stack?.match(/integrations\.cjs:\d+/)?.[0]);process.exitCode=1});
