// Real, authorized speech fixture only. A fresh, disposable app on localhost
// with RENDER=true exercises session ownership without loopback exemptions.
// Requires Chrome, Playwright, FFmpeg and the locally configured ASR runtime.
const { chromium } = require('playwright');
const { randomBytes, createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const [source, out] = process.argv.slice(2);
assert.ok(source && out && fs.statSync(source).size, 'Pass an authorized video path and private evidence directory');
fs.mkdirSync(out,{recursive:true});
const origin='http://127.0.0.1:4330/';
const save = name => path.join(out,name);
const result = {};
let stage = 'start';
const nonce = () => randomBytes(18).toString('hex');

// Use fetch inside Chrome for authenticated requests. Playwright's separate
// Node HTTP client can omit Secure cookies on loopback HTTP, unlike Chrome.
const read = (page, url, range=false) => page.evaluate(async ({url,range}) => {
  const res = await fetch(url, { cache:'no-store', headers:range?{Range:'bytes=0-1023'}:{} });
  if (!res.ok) return {status:res.status};
  if (!range) return {status:res.status, data:await res.json()};
  return {status:res.status, bytes:(await res.arrayBuffer()).byteLength, policy:res.headers.get('cache-control')};
}, {url,range});

async function start(browser,restart) {
  const page = await browser.newPage({viewport:{width:1440,height:940}, serviceWorkers:'block'});
  await page.route('**/*', r => r.request().url().startsWith(origin) ? r.continue() : r.abort());
  const errors = [];
  page.on('pageerror', e => errors.push(e.name));
  page.on('dialog', async dialog => { errors.push('unexpected dialog'); await dialog.dismiss(); });
  page.setDefaultTimeout(10000);
  const click = s => page.locator(s).first().click();
  const wallet = () => page.evaluate(async () => {
    const data = await (await fetch('/api/billing/wallet?id='+currentUser.walletId)).json();
    return {credits:data.credits,spends:data.history.filter(e=>e.type==='spend').length};
  });
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  stage='register';
  await page.waitForSelector('#vod-url');
  await click('#vod-more-options summary');
  await page.selectOption('#vod-quick-lang','english');
  await page.locator('#vod-file').setInputFiles(source);
  await click('#start-btn');
  await click('#auth-tab-reg');
  const email=nonce()+'@example.invalid', password=nonce();
  await page.fill('#auth-email',email);
  await page.fill('#auth-name','Test creator');
  await page.fill('#auth-password',password);
  const registered = page.waitForResponse(r=>r.url().endsWith('/api/auth/register'));
  await click('#auth-submit-btn');
  result.registration = (await registered).status();
  await page.waitForSelector('#caption-modal');
  result.before = await wallet();
  assert.deepEqual(result.before,{credits:3,spends:0});
  await page.selectOption('#opt-framing','center');
  stage='ASR and clipping';
  const uploaded=page.waitForResponse(r=>r.url().includes('/api/process-upload'),{timeout:360000});
  const started=Date.now();
  await click('[onclick="startClipping()"]');
  const upload=await uploaded;
  result.upload=upload.status();
  result.processMs=Date.now()-started;
  assert.ok(upload.ok());
  await page.waitForSelector('#clip-card-0');
  result.clips=await page.locator('.cv-result-card').count();
  const cues=await page.evaluate(()=>generatedClips[0].timedCaptions);
  result.cues=cues.length;
  assert.ok(cues.length>2);
  console.log('Local import and speech', result);
  stage='edit';
  await click('#clip-card-0 [onclick^="openClipEditor"]');
  await page.waitForFunction(()=>document.querySelector('.cut-media video').readyState>=2);
  const index=cues.findIndex(c=>c.layoutText && c.end-c.start>.25 && c.start>1);
  assert.ok(index>=0);
  const time=(cues[index].start+cues[index].end)/2;
  await page.locator('[data-cue-text]').nth(index).fill('Orbit check');
  await page.keyboard.press('Tab');
  await page.locator('#cut-seek').evaluate((el,t)=>{el.value=t;el.dispatchEvent(new Event('input'))},time);
  await page.waitForFunction(()=>document.querySelector('.cut-media .caption-text').innerText.toUpperCase().includes('ORBIT'));
  await page.waitForFunction(()=>!document.querySelector('.cut-media video').seeking);
  await page.evaluate(()=>document.fonts.ready);
  await page.waitForTimeout(600);
  await page.locator('.cut-media').screenshot({path:save('preview.png')});
  result.compareSeconds=time;
  stage='export';
  const download=page.waitForEvent('download',{timeout:360000});
  const exportReq=page.waitForRequest(r=>r.url().endsWith('/api/export-high-res'));
  const renderStart=Date.now();
  let polls=0;
  page.on('response',r=>{ if(r.url().includes('/api/export-high-res/')) polls++; });
  await click('#cut-export');
  const payload=(await exportReq).postDataJSON();
  assert.equal(payload.timedCaptions[index].layoutText,'Orbit check');
  const d=await download;
  await d.saveAs(save('export.mp4'));
  const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  result.sha256=digest(save('export.mp4'));
  result.renderMs=Date.now()-renderStart;
  result.polls=polls;
  result.after=await wallet();
  assert.deepEqual(result.after,{credits:2,spends:1});
  stage='reload and recovery';
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>Boolean(currentUser));
  await click('#nav-clips');
  await click('#tab-btn-exports');
  const recovered=page.locator('#finished-list a');
  await recovered.first().waitFor();
  const href = await recovered.first().getAttribute('href');
  assert.equal(href,'/exports/'+d.suggestedFilename());
  const owner=await read(page,href,true);
  result.ownerStatus=owner.status;
  assert.equal(owner.status,206);
  assert.equal(owner.bytes,1024);
  assert.match(owner.policy,/no-store/);
  if (restart) {
    stage='restart';
    await restart();
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>Boolean(currentUser));
    await click('#nav-clips');
    await click('#tab-btn-exports');
    await recovered.first().waitFor();
    assert.equal(await recovered.first().getAttribute('href'),href);
    result.restart=true;
  }
  const recoveredDownload=page.waitForEvent('download');
  await recovered.first().click();
  assert.equal(digest(await (await recoveredDownload).path()),result.sha256);
  result.recoveredBytesMatch=true;
  stage='access checks';
  const guest=await browser.newPage({serviceWorkers:'block'});
  await guest.route('**/*', r => r.request().url().startsWith(origin) ? r.continue() : r.abort());
  await guest.goto(origin,{waitUntil:'domcontentloaded'});
  result.anonymousStatus=(await read(guest,href,true)).status;
  assert.equal(result.anonymousStatus,401);
  const second=await guest.evaluate(async account=>(await fetch('/api/auth/register',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(account)
  })).ok,{email:nonce()+'@example.invalid',password:nonce(),name:'Other creator'});
  assert.ok(second);
  const foreign=await read(guest,'/api/library/exports');
  assert.equal(foreign.status,200);
  assert.deepEqual(foreign.data.files,[]);
  result.foreignStatus=(await read(guest,href,true)).status;
  assert.equal(result.foreignStatus,403);
  assert.equal((await read(page,'/api/library/exports')).data.files.length,1);
  assert.deepEqual(await wallet(),result.after);
  result.errors=errors;
  assert.deepEqual(errors,[]);
  stage='decode';
  const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_name,width,height,sample_rate:format=duration,size','-of','json',save('export.mp4')]));
  result.probe=probe;
  assert.ok(probe.streams.some(s=>s.width===1080 && s.height===1920 && s.codec_name==='h264'));
  assert.ok(probe.streams.some(s=>s.codec_name==='aac' && s.sample_rate==='48000'));
  execFileSync('ffmpeg',['-v','error','-xerror','-i',save('export.mp4'),'-f','null','-']);
  execFileSync('ffmpeg',['-v','error','-y','-ss',String(time),'-i',save('export.mp4'),'-frames:v','1','-vf','scale=360:640',save('frame.png')]);
  result.fullDecode=true;
}
async function verify(restart) {
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try {await start(browser,restart); console.log('PASS',result);}
  finally {fs.writeFileSync(save('details.json'),JSON.stringify(result,null,2));await browser.close();}
}
module.exports = restart => verify(restart).catch(e=>{
  console.error('FAILED at',stage,e.name, e.stack?.match(/qa-v3-export\.cjs:\d+/)?.[0]);
  process.exitCode=1;
});
if (require.main===module) void module.exports();
