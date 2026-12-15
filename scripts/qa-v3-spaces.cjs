// Run with the isolated preview on port 4328 and Playwright available.
// Local static assets and video playback are real. All API responses are
// fixtures, including scheduling, live capabilities, campaigns and exports.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const origin = 'http://127.0.0.1:4328';
const folder = process.argv[2];
const interview = path.resolve(__dirname, '../public/v3/interview.mp4');

async function audit(browser) {
  const p = await browser.newPage({viewport:{width:1440,height:940}, timezoneId:'Asia/Kolkata', serviceWorkers:'block'});
  p.setDefaultTimeout(6000);
  const errors = [], notices = [], calls = [];
  p.on('pageerror', e => errors.push(e.message));
  p.on('dialog', d => { notices.push(d.type()); d.dismiss(); });
  const state = {
    game:false, episode:null, denied:false, gateway:false, live:'off',
    cleanup:{sourceHours:10, exportDays:3, exportMaxMB:2048, liveHours:12, enabled:true},
    brand:{name:'Test team', color:'#997744'}, posts:[],
    spaces:{active:'first', list:[{id:'first',name:'First space'}]}
  };
  await p.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), api = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (!api.startsWith('/api/')) return req.method()==='GET' ? route.continue() : route.abort();
    const post = req.method()==='POST';
    const body = req.headers()['content-type']?.startsWith('application/json') ? req.postDataJSON() : {};
    calls.push(api);
    const send = (json, status=200) => route.fulfill({json,status});
    if (state.denied && ['/api/exports','/api/workspaces','/api/storage','/api/schedule'].includes(api)) {
      return send({error:'Owner access required.'},state.denied);
    }
    if (state.gateway && post) return route.fulfill({status:502,contentType:'text/html',body:'Offline'});
    switch (api) {
      case '/api/live/capabilities': return send({mode:state.live,canStart:state.live!=='off'});
      case '/api/live/clips': return send({clips:[]});
      case '/api/podcast/gameplay':
        if (post) state.game = true;
        if (req.method()==='DELETE') state.game = false;
        return send({custom:state.game,url:state.game?'/v3/interview.mp4':null});
      case '/api/process-upload':
      case '/api/process-video':
        state.episode = post && api.endsWith('upload') ? Object.fromEntries(url.searchParams) : body;
        return send({videoTitle:'Test episode',clips:[{startTime:0,endTime:15,duration:15,videoUrl:'/v3/interview.mp4',captionText:'Example',title:'Mock highlight',captionStyle:state.episode.captionStyle}]});
      case '/api/podcast/preview':
      case '/api/export-high-res':
        state.polls=0;
        return send({jobId:'test-job'},202);
      case '/api/export-high-res/test-job':
        if (!state.polls++) return send({status:'running',progress:48});
        return send({status:'done',progress:100,filename:'sample.mp4',downloadUrl:'/v3/interview.mp4'});
      case '/api/oembed': return send({ok:true,title:'Mock campaign video'});
      case '/api/campaigns': return send({campaigns:[
        {id:'one',brand:'A',title:'Cycling',about:'A test brief',rate:1,budget:10,left:8,spent:2,platforms:['youtube']},
        {id:'two',brand:'B',title:'Swimming',about:'A second brief',rate:3,budget:20,left:18,spent:2,platforms:['tiktok']}
      ]});
      case '/api/exports': return send({files:[{name:"Team's sample.mp4",size:1024},{name:'preview-temp.mp4',size:32}]});
      case '/api/share': return send({url:origin+'/test-link'});
      case '/api/brand':
        if (post) state.brand = body;
        return send(post ? {ok:true,brand:state.brand} : state.brand);
      case '/api/schedule':
        if (post) state.posts.push({...body,id:'scheduled',status:'queued'});
        return send(post ? {ok:true} : {items:state.posts});
      case '/api/schedule/post-now': state.posts[0].status='manual';return send({ok:true});
      case '/api/schedule/remove': state.posts=[];return send({ok:true});
      case '/api/storage':
        return send({stats:{sources:{bytes:0,files:0},live:{bytes:0,dirs:0},exports:{bytes:1024,files:1},totalBytes:1024},settings:state.cleanup});
      case '/api/storage/settings': state.cleanup=body;return send({ok:true});
      case '/api/storage/cleanup': return send({ok:true,result:{removed:0,freedBytes:0}});
      case '/api/workspaces':
        if (body?.action==='add') state.spaces.list.push({id:'next',name:body.name});
        if (body?.action==='activate') state.spaces.active=body.id;
        return send(post ? {ok:true,workspaces:state.spaces} : state.spaces);
      default: return send({});
    }
  });
  const click = selector => p.locator(selector).first().click();
  const nav = name => click('#nav-'+name);
  const tab = name => click('.studio-sections button:text-is("'+name+'")');
  const shot = async name => {
    await p.waitForTimeout(200);
    const issues = await p.evaluate(() => Array.from(document.querySelectorAll('main:not(.hidden)')).filter(el => el.scrollWidth>el.clientWidth+1).map(el=>[el.id,el.scrollWidth-el.clientWidth]));
    assert.deepEqual(issues,[],name+' has horizontal overflow');
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' overflows viewport');
    if (folder) await p.screenshot({path:path.join(folder,name+'.png'),fullPage:true});
  };
  await p.goto(origin,{waitUntil:'domcontentloaded'});
  await p.waitForSelector('.studio-tools');
  // Simulate clipboard restrictions without changing the user's clipboard.
  await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw new Error('no permission')}}}));
  for (const [width,theme] of [[1440,'dark'],[390,'light'],[320,'dark'],[768,'light'],[390,'dark'],[320,'light']]) {
    await p.setViewportSize({width,height:900});
    await p.evaluate(t=>cv2ApplyTheme(t),theme);
    for (const name of ['podcast','live','clips','studio']) {
      await click(width>=768?'#nav-'+name:'#cv-bottomnav [data-tab="'+name+'"]');
      await p.waitForSelector('#page-'+name+':visible');
      await shot(name+'-'+width+'-'+theme);
      if (width===320 && name==='studio') {
        await click('#exports-list button:text-is("Schedule")');
        await shot('schedule-open-'+theme);
        await click('#sched-form button:text-is("Cancel")');
        for (const section of ['Brand kit','Workspaces','Storage','Integrations']) {
          await tab(section);
          await shot(section+'-mobile-'+theme);
        }
        await tab('Publishing');
      }
    }
  }
  console.log('PASS responsive views, mobile light/dark and Studio tabs');
  await p.setViewportSize({width:1440,height:940});
  await nav('podcast');
  const submit = '#podcast-form [type=submit]';
  await click(submit);
  assert.match(await p.innerText('#podcast-status'), /HTTPS/);
  await p.selectOption('#podcast-lang','english');
  await p.selectOption('#podcast-style','none');
  assert.equal(await p.innerText('.sample-seam'),'');
  const selected = '#podcast-style-cards [role=radio][aria-checked=true]';
  assert.equal(await p.locator('#podcast-style-cards button[tabindex="0"]').count(),1);
  await p.focus(selected);
  for (const [key,value] of [['ArrowRight','hinglish'],['ArrowRight','podcast'],['ArrowUp','hinglish'],['Home','podcast'],['End','hinglish'],['ArrowLeft','none'],['ArrowDown','hinglish']]) {
    await p.keyboard.press(key);
    assert.equal(await p.inputValue('#podcast-style'),value);
    assert.ok(await p.locator(selected).evaluate(el=>el===document.activeElement));
  }
  await click('#podcast-style-cards [role=radio]:has(.s-neon)');
  assert.equal(await p.inputValue('#podcast-style'),'neon');
  await p.setInputFiles('#podcast-file',interview);
  await p.waitForFunction(()=>document.querySelector('#podcast-preview-video').readyState>=1);
  await p.evaluate(()=>document.querySelector('#podcast-preview-video').play());
  await nav('studio');
  assert.ok(await p.evaluate(()=>document.querySelector('#podcast-preview-video').paused));
  await nav('podcast');
  await click(submit);
  await p.waitForSelector('.podcast-preview-button');
  assert.equal(state.episode.captionLang,'english');
  assert.equal(state.episode.captionStyle,'neon');
  assert.equal(state.episode.framingStyle,'podcast');
  await click('.podcast-preview-button');
  await p.waitForSelector('.podcast-export-status:text("Rendering preview · 48%")');
  await p.waitForSelector('.podcast-preview video');
  const billingCalls = calls.filter(endpoint=>endpoint==='/api/billing/config').length;
  await click('.podcast-export-button');
  await p.waitForSelector('.podcast-export-status:text("Exporting · 48%")');
  await p.waitForSelector('.podcast-download');
  assert.ok(calls.filter(endpoint=>endpoint==='/api/billing/config').length>billingCalls);
  assert.equal(await p.getAttribute('.podcast-download','href'),'/v3/interview.mp4');
  await shot('podcast-output');
  await p.locator('.podcast-preview video').evaluate(v => v.play());
  await nav('studio');
  assert.ok(await p.locator('.podcast-preview video').evaluate(v=>v.paused));
  await nav('podcast');
  await p.setInputFiles('#podcast-gameplay-file',interview);
  await p.waitForSelector('#podcast-gameplay-reset');
  assert.equal(await p.locator('.podcast-download').count(),0);
  await click('#podcast-gameplay-reset');
  await p.waitForSelector('#podcast-gameplay-reset',{state:'hidden'});
  await p.fill('#podcast-url','https://example.invalid/episode');
  await click(submit);
  await p.waitForSelector('.podcast-preview-button:enabled');
  assert.equal(state.episode.url,'https://example.invalid/episode');
  console.log('PASS podcast controls, local playback, simulated jobs and gameplay');
  await nav('live');
  await p.waitForSelector('#live-start-btn:disabled');
  const demo=p.locator('#demo-video');
  await demo.evaluate(v=>{v.muted=true});
  await click('#demo-cards button:nth-child(2)');
  await p.waitForFunction(()=>document.querySelector('#demo-video').currentTime>=17);
  await click('[onclick="demoClipNow()"]');
  assert.equal(await p.locator('#demo-cards button').count(),4);
  await click('#demo-cards button:last-child');
  assert.ok(await p.locator('#demo-cards button:last-child.current-highlight').count());
  await click('[onclick="demoReset()"]');
  assert.equal(await p.locator('#demo-cards button').count(),3);
  await click('[onclick="demoReplay()"]');
  await click('#demo-toggle-btn');
  await p.waitForSelector('#demo-video',{state:'hidden'});
  await p.waitForFunction(()=>document.querySelector('#demo-video').paused);
  await click('#demo-toggle-btn');
  await p.selectOption('#live-frame-layout','split');
  await p.selectOption('#live-caption-layout','middle');
  await p.selectOption('#live-frame-layout','face_only');
  assert.equal(await p.inputValue('#live-caption-layout'),'bottom');
  await p.selectOption('#live-lang','english');
  assert.match(await p.innerText('#live-lang+p'), /English/);
  await click('#live-advanced summary');
  assert.ok(await p.isHidden('label[for=live-decidemode]'));
  await p.fill('#live-sensitivity','74');
  assert.equal(await p.innerText('#live-sens-val'),'74');
  state.live='local';
  await nav('vod');
  await nav('live');
  await p.waitForSelector('#live-start-btn:enabled');
  await click('.demo-jump');
  await p.waitForSelector('#demo-video');
  assert.ok(await p.isVisible('label[for=live-decidemode]'));
  state.live='off';
  assert.ok(!calls.includes('/api/live/start'));
  console.log('PASS Live demo controls, disabled live mode and layout coupling');
  await nav('clips');
  await p.fill('#campaign-search','cycl');
  assert.equal(await p.locator('.vc-campaign-card').count(),1);
  await p.fill('#campaign-search','');
  await p.selectOption('#campaign-platform','tiktok');
  assert.equal(await p.locator('.vc-campaign-card').count(),1);
  await p.selectOption('#campaign-platform','all');
  await p.selectOption('#campaign-sort','rate');
  assert.equal(await p.innerText('.vc-campaign-card:first-child h2'),'Swimming');
  await click('[data-campaign-save="two"]');
  await p.fill('#campaign-notes','Remember the closing shot');
  await click('#campaign-save-notes');
  await shot('campaign-dialog');
  await p.setViewportSize({width:320,height:680});
  await shot('campaign-dialog-mobile');
  assert.ok(await p.locator('#campaign-detail').evaluate(el=>el.scrollWidth<=el.clientWidth));
  await p.setViewportSize({width:1440,height:940});
  await p.keyboard.press('Escape');
  await click('#tab-btn-saved');
  await click('[data-campaign-detail="two"]');
  assert.equal(await p.inputValue('#campaign-notes'),'Remember the closing shot');
  await click('#campaign-remove');
  await p.waitForSelector('#campaigns-grid .vc-empty');
  await click('#tab-btn-exports');
  await click('#tab-btn-campaigns');
  console.log('PASS campaigns search, sort, notes, saved state, removal and tabs');
  await nav('vod');
  await p.setInputFiles('#vod-file',interview);
  assert.ok(await p.isDisabled('#vod-url'));
  await nav('clips');
  await click('[data-campaign-detail="one"]');
  await p.fill('#campaign-source-url','http://example.invalid/video');
  await click('#campaign-use-vod');
  assert.ok(await p.isVisible('#campaign-detail'));
  await p.fill('#campaign-source-url','https://example.invalid/video');
  await click('#campaign-use-vod');
  await p.waitForSelector('#vod-url:enabled');
  assert.equal(await p.inputValue('#vod-url'),'https://example.invalid/video');
  assert.equal(await p.inputValue('#vod-file'),'');
  assert.equal(await p.evaluate(()=>pendingUploadFile),null);
  assert.ok(await p.isHidden('#vod-file-name'));
  assert.ok(await p.isHidden('#clear-upload'));
  await p.waitForSelector('#vod-preview-title:text("Mock campaign video")',{state:'attached'});
  await shot('campaign-transfer');
  assert.equal(calls.filter(endpoint=>endpoint==='/api/process-upload').length,1);
  assert.equal(calls.filter(endpoint=>endpoint==='/api/process-video').length,1);
  console.log('PASS campaign URL replaced pending VOD file and refreshed the mock preview without starting a job');
  await nav('studio');
  await p.waitForSelector('#exports-list [download]');
  assert.equal(await p.locator('#exports-list [download]').count(),1);
  await click('#exports-list button:text-is("Share link")');
  await click('#exports-list button:text-is("Schedule")');
  assert.equal(await p.innerText('#sched-file-label'),"Team's sample.mp4");
  await click('[onclick="submitSchedule()"]');
  assert.match(await p.innerText('#sched-status'), /date and time/);
  await click('#sched-form button:text-is("Cancel")');
  assert.ok(await p.isHidden('#sched-form'));
  await click('#exports-list button:text-is("Schedule")');
  await p.selectOption('#sched-platform','instagram');
  await p.fill('#sched-at','2039-11-15T10:30');
  await p.fill('#sched-title','Test sample');
  await click('[onclick="submitSchedule()"]');
  await p.waitForSelector('#schedule-list button:text-is("Remind now")');
  assert.equal(state.posts[0].filename,"Team's sample.mp4");
  assert.equal(state.posts[0].at,'2039-11-15T05:00:00.000Z');
  await click('#schedule-list button:text-is("Remind now")');
  await p.waitForSelector('#schedule-list :text-is("manual")');
  await click('#schedule-list button:text-is("Remove")');
  await p.waitForSelector('#schedule-list p');
  await tab('Brand kit');
  await p.fill('#brand-name','Updated');
  await click('[onclick="saveBrand()"]');
  await p.waitForSelector('#brand-status:text("Saved")');
  assert.equal(state.brand.name,'Updated');
  await tab('Workspaces');
  await p.fill('#ws-name','Second');
  await click('[onclick="addWorkspace()"]');
  await click('#ws-list button:text-is("Second")');
  await p.waitForSelector('#ws-list button:text("Second · active")');
  await tab('Storage');
  await p.fill('#clean-export-days','7');
  await click('[onclick="saveCleanupSettings()"]');
  await p.waitForSelector('#storage-status:text("Saved")');
  assert.equal(state.cleanup.exportDays,7);
  await click('[onclick="runCleanupNow()"]');
  await p.waitForSelector('#storage-status:text("Removed 0")');
  await tab('Integrations');
  await p.waitForSelector('#page-studio pre');
  await tab('Publishing');
  console.log('PASS simulated studio settings, schedule, reminders and workspaces');
  state.gateway=true;
  await tab('Workspaces');await p.fill('#ws-name','Draft');
  await click('[onclick="addWorkspace()"]');
  await p.waitForSelector('#ws-status:text("retry")');
  assert.equal(await p.inputValue('#ws-name'),'Draft');
  await tab('Brand kit');
  await p.fill('#brand-name','Draft brand');
  await click('[onclick="saveBrand()"]');
  await p.waitForSelector('#brand-status:text("retry")');
  assert.equal(await p.inputValue('#brand-name'),'Draft brand');
  await tab('Publishing');
  await click('#exports-list button:text-is("Schedule")');
  await p.fill('#sched-at','2039-11-15T10:30');
  await click('[onclick="submitSchedule()"]');
  await p.waitForSelector('#sched-status:text("retry")');
  assert.equal(await p.inputValue('#sched-at'),'2039-11-15T10:30');
  state.gateway=false;
  for (const status of [401,403]) {
    state.denied=status;
    await nav('vod');await nav('studio');
    await p.waitForSelector('#exports-list:text("workspace owner")');
    await shot('denied-'+status);
    for (const id of ['ws-list','exports-list','schedule-list','storage-stats','brand-status']) {
      assert.match(await p.locator('#'+id).textContent(),/workspace owner/);
    }
    for (const id of ['ws-name','clean-source-hours','brand-name','sched-title']) {
      assert.equal(await p.inputValue('#'+id),'');
      assert.ok(await p.isDisabled('#'+id));
    }
    assert.ok(await p.isHidden('#sched-form'));
    state.denied=false;
    await nav('vod');await nav('studio');
    await click('#exports-list button:text-is("Schedule")');
    await p.waitForSelector('#sched-at:enabled');
  }
  await p.evaluate(async () => {
    const loading = renderStudio();
    resetStudioSession();
    await loading;
  });
  for (const id of ['ws-list','exports-list','schedule-list','storage-stats','brand-status','sched-file-label']) {
    assert.equal(await p.locator('#'+id).textContent(),'');
  }
  assert.deepEqual(notices,['alert']);
  assert.ok(!calls.includes('/api/live/start'));
  assert.deepEqual(errors,[]);
  console.log('PASS retained drafts on 502, owner-only states on 401/403, recovery and sign-out during pending reads');
}
if(folder)fs.mkdirSync(folder,{recursive:true});
(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try {await audit(browser);} finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
