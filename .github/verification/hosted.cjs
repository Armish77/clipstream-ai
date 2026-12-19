// Node 22 on an isolated Ubuntu runner. Only ever contact its loopback app and private Docker network.
'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {setTimeout:wait} = require('node:timers/promises');
const mode = process.argv[2], origin = 'http://127.0.0.1:14330';
const root = path.resolve(process.env.RUNNER_TEMP || '.');
const privateFile = path.join(root, 'cv-private.json');
const out = path.join(root, 'cv-proof');
const nonce = () => crypto.randomBytes(24).toString('hex');
const digest = b => crypto.createHash('sha256').update(b).digest('hex');
const account = () => ({email:nonce()+'@example.invalid',password:nonce(),name:'Synthetic QA'});
const proof = {mode};
let stage = 'setup';
function check(ok,step){ stage=step; if(!ok) throw Error('check failed'); }
function inside(...args){
  return execFileSync('docker',['exec','-w','/app','cv-app',...args],
    {stdio:['ignore','pipe','pipe'],maxBuffer:8*1024**2,timeout:60000});
}
function ledger(){
  stage='private worker health';
  const status=JSON.parse(inside('node','--input-type=module','-e',[
    "import {remoteRenderEnabled} from './server/render-remote.js'",
    "if(!remoteRenderEnabled()) process.exit(2)",
    "const r=await fetch(new URL('/healthz',process.env.RENDER_REMOTE_URL),{signal:AbortSignal.timeout(8000)})",
    "const a=await r.json()",
    "if(!a.ok || a.service!=='viracut-render') process.exit(3)",
    "console.log(JSON.stringify(a.ledger.totals))"
  ].join(';')));
  return {jobs:status.jobs,transferBytes:status.transferBytes,cpuSeconds:status.cpuSeconds};
}
async function api(url,session='',body,headers={}){
  check(url.startsWith('/')&&!url.startsWith('//'),'local request path');
  const r=await fetch(origin+url,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',
    ...(session?{Cookie:session}:{}),...headers},body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(25000)});
  const payload=r.headers.get('content-type')?.includes('application/json') ? await r.json() : Buffer.from(await r.arrayBuffer());
  return {code:r.status,payload,session:r.headers.get('set-cookie')?.split(';')[0]};
}
async function auth(a,op='register'){
  const r=await api('/api/auth/'+op,'',a);
  check(r.code===200 && r.session && r.payload.user?.walletId,'auth '+op+' HTTP '+r.code);
  return {session:r.session,user:r.payload.user};
}
async function balance({session,user}){
  const r=await api('/api/billing/wallet?id='+encodeURIComponent(user.walletId),session);
  check(r.code===200,'wallet HTTP '+r.code);
  return {credits:r.payload.credits,spends:r.payload.history.filter(h=>h.type==='spend').length,
    starters:r.payload.history.filter(h=>h.type==='bonus').length,adEligible:r.payload.adEligible};
}
const funded = (w,n) => w.credits===n && w.spends===3-n && w.starters===1;
async function list(session){
  const r=await api('/api/library/exports',session);
  check(r.code===200 && Array.isArray(r.payload.files),'library HTTP '+r.code);
  return r.payload.files;
}
async function submit(owner,other,valid){
  const name = valid?'cv-blue.mp4':'cv-invalid.mp4', rel='/downloads/'+name;
  stage='synthetic source setup';
  if(valid) inside('ffmpeg','-v','error','-y','-f','lavfi','-i','color=c=blue:s=270x480:r=24:d=15',
    '-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','15','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','public'+rel);
  inside('node','--input-type=module','-e',[
    "import fs from 'node:fs'",
    "import {createMediaOwnership} from './server/media-ownership.js'",
    "const [rel,ownerId]=process.argv.slice(1)",
    "if(rel.endsWith('invalid.mp4'))fs.writeFileSync('public'+rel,'invalid video')",
    "createMediaOwnership({dataDir:'data'}).register(rel,{kind:'upload',ownerId})"
  ].join(';'),rel,owner.user.id);
  const meta=proof[valid?'valid':'invalid']={};
  const start=Date.now();
  const r=await api('/api/export-high-res',owner.session,{videoUrl:rel,startTime:0,duration:15,quality:'high',
    framingStyle:'center',captionStyle:'minimal',timedCaptions:[{start:2,end:5,text:'Orbit check',layoutText:'Orbit check',activeIndex:-1}]});
  meta.start=r.code;
  check(r.code===202 && /^[a-f0-9]{32}$/.test(r.payload.jobId),'submit HTTP '+r.code);
  if(valid){
    const duplicate=await api('/api/export-high-res',owner.session,{videoUrl:rel,startTime:0,duration:15,quality:'high',framingStyle:'center',captionStyle:'minimal',timedCaptions:[{start:2,end:5,text:'Orbit check',layoutText:'Orbit check',activeIndex:-1}]});
    meta.duplicate=duplicate.code;check(duplicate.code===429,'busy guard');
  }
  const poll='/api/export-high-res/'+r.payload.jobId;
  meta.foreignPoll=(await api(poll,other.session)).code;
  check(meta.foreignPoll===404,'foreign poll');
  for(let i=1;i<=240;i++){
    await wait(1000);
    const p=await api(poll,owner.session);
    check(p.code===200,'status HTTP '+p.code);
    meta.status=p.payload.status;meta.polls=i;meta.elapsedMs=Date.now()-start;
    if(meta.status==='running')continue;
    meta.wallet=await balance(owner);
    meta.library=(await list(owner.session)).length;
    check(meta.status===(valid?'done':'error') && funded(meta.wallet,valid?2:3) && meta.library===(valid?1:0),'settlement '+(valid?'success':'failure'));
    return p.payload.downloadUrl;
  }
  throw Error('poll limit');
}
async function seed(){
  proof.workerBefore=ledger();
  const a=account(), owner=await auth(a), other=await auth(account());
  proof.initial=await balance(owner);
  check(funded(proof.initial,3),'starter credit');
  await submit(owner,other,false);
  proof.workerAfterFailure=ledger();
  const url=await submit(owner,other,true);
  proof.workerAfter=ledger();
  check(proof.workerAfter.jobs>proof.workerAfterFailure.jobs,'remote settlement');
  check(/^\/exports\/clipvoro-\d+-[a-f0-9]{8}\.mp4$/.test(url),'export URL');
  const response=await api(url,owner.session);
  const range=await api(url,owner.session,null,{Range:'bytes=0-1023'});
  proof.access={owner:response.code,range:range.code,guest:(await api(url)).code,foreign:(await api(url,other.session)).code,
    otherFiles:(await list(other.session)).length};
  check(response.code===200 && range.code===206 && range.payload.length===1024 && proof.access.guest===401 &&
    proof.access.foreign===403 && proof.access.otherFiles===0,'access');
  proof.sha256=digest(response.payload);
  const file='public'+url;
  check(inside('sha256sum',file).toString().startsWith(proof.sha256),'download digest');
  proof.probe=JSON.parse(inside('ffprobe','-v','error','-show_entries','stream=codec_name,width,height,sample_rate:format=duration','-of','json',file));
  check(proof.probe.streams.some(s=>s.width===1080 && s.height===1920 && s.codec_name==='h264') &&
    proof.probe.streams.some(s=>s.codec_name==='aac' && s.sample_rate==='48000') &&
    Math.abs(Number(proof.probe.format.duration)-15)<0.2,'HD format');
  inside('ffmpeg','-v','error','-xerror','-i',file,'-f','null','-');
  proof.fullDecode=true;
  fs.writeFileSync(path.join(out,'synthetic.mp4'),response.payload);
  // White glyphs on solid blue in the caption band. The watermark is outside this crop.
  proof.brightPixels=[1,3,6].map(t=>inside('ffmpeg','-v','error','-ss',String(t),'-i',file,'-frames:v','1','-vf',
    'crop=1080:360:0:1330,format=gray','-f','rawvideo','pipe:1').reduce((n,v)=>n+(v>180),0));
  const [before,during,after]=proof.brightPixels;
  check(during>500 && before<50 && after<50,'caption window');
  fs.writeFileSync(path.join(out,'caption.png'),inside('ffmpeg','-v','error','-ss','3','-i',file,'-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'));
  check(funded(await balance(owner),2),'repeat download');
  fs.writeFileSync(privateFile,JSON.stringify({a,owner,url,sha256:proof.sha256}),{mode:0o600,flag:'wx'});
}
async function recover(){
  const old=JSON.parse(fs.readFileSync(privateFile));
  const me=await api('/api/auth/me',old.owner.session);
  proof.sessionSurvived=me.payload.user?.id===old.owner.user.id;
  const account=await auth(old.a,'login');
  proof.sameOwner=account.user.id===old.owner.user.id && account.user.walletId===old.owner.user.walletId;
  proof.wallet=await balance(account);
  proof.library=(await list(account.session)).some(f=>f.name===path.basename(old.url));
  const download=await api(old.url,account.session);
  proof.http=download.code;
  proof.bytesMatch=download.code===200 && digest(download.payload)===old.sha256;
  check(proof.sameOwner && funded(proof.wallet,2),'identity or ledger lost');
  check(proof.library && proof.bytesMatch,'media unavailable');
  check(proof.sessionSurvived,'session expired');
}
async function run(){
  check(process.env.RUNNER_TEMP && !root.startsWith(process.cwd()+path.sep) && root!==process.cwd() && ['seed','recover'].includes(mode),'runner scratch');
  fs.mkdirSync(out,{recursive:true,mode:0o700});
  try {await (mode==='seed'?seed():recover());proof.pass=true}
  catch {proof.pass=false;proof.failedAt=stage;process.exitCode=1}
  fs.writeFileSync(path.join(out,mode+'.json'),JSON.stringify(proof,null,2));
  console.log(JSON.stringify(proof));
}
run().catch(()=>{console.error('Isolated test setup failed');process.exitCode=1});
