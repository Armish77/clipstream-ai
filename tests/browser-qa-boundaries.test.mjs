import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
const html = fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
function fn(name) {
  const start = html.search(new RegExp('(?:async )?function '+name+'\\('));
  assert.ok(start >= 0);
  return html.slice(start,html.indexOf('\n}',start)+2);
}
test('logout clears private fields before the network returns and ignores delayed wallet data',async()=>{
  const fields=new Map();
  const el=id=>{if(!fields.has(id))fields.set(id,{value:'private',textContent:'private',classList:{add(){},remove(){}}});return fields.get(id)};
  let release;
  const env={currentUser:{walletId:'u_test'},walletGeneration:0,billingConfig:{},window:{},document:{getElementById:el},localStorage:{removeItem(){}},liveCapabilities:{},currentPage:'vod',getWalletId:()=> 'u_test',closeAuthModal(){},renderAuthSidebar(){},renderCreditPacks(){},renderWalletHistory(){},applyWalletUpdate(){assert.fail('stale response applied')},fetch:async route=>({ok:true,json:()=>route.includes('wallet')?new Promise(r=>release=r):{}})};
  vm.createContext(env);
  vm.runInContext(fn('refreshBilling')+'\n'+fn('logoutUser'),env);
  const pending=env.refreshBilling();while(!release)await new Promise(r=>setImmediate(r));
  const logout=env.logoutUser();assert.equal(env.currentUser,null);assert.equal(el('modal-wallet-balance').textContent,'—');assert.equal(el('wallet-recovery-input').value,'');
  release({credits:3});await Promise.all([pending,logout]);
  env.fetch=async route=>{assert.equal(route,'/api/billing/config');return {json:async()=>({})}};await env.refreshBilling();
});
test('closing authentication resets form, password visibility and login mode',()=>{
  let reset=0, mode;const els={'auth-form':{reset(){reset++}},'auth-password':{type:'text'},'auth-pw-toggle':{},'auth-modal':{classList:{add(){},remove(){}}}};
  vm.runInNewContext(fn('closeAuthModal')+';closeAuthModal()',{document:{getElementById:id=>els[id]},setAuthMode:m=>mode=m});
  assert.equal(reset,1);assert.equal(els['auth-password'].type,'password');assert.equal(mode,'login');
});
test('mobile account menu is initially hidden and navigation closes an opened menu',()=>{
  assert.match(html,/id="mobile-account-menu" class="cv3-acctmenu hidden"/);
  const css=fs.readFileSync(new URL('../styles/app.src.css',import.meta.url),'utf8');
  assert.match(css,/\.cv3-acctmenu\.hidden\{display:none\}/);
  let hidden=true;const el={classList:{contains:()=>hidden,toggle:(_,v)=>hidden=v},setAttribute(){}};
  const ctx={document:{getElementById:()=>el}};vm.createContext(ctx);vm.runInContext(fn('toggleMobileAccountMenu'),ctx);
  ctx.toggleMobileAccountMenu();assert.equal(hidden,false);ctx.toggleMobileAccountMenu(true);assert.equal(hidden,true);
  assert.match(fn('goToPage'),/toggleMobileAccountMenu\(true\)/);
});
