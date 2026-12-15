// Same arguments as qa-v3-export.cjs. Start a private application copy, kill
// its process after the download and restart on the same test-only volume.
const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {once} = require('node:events');
const {spawn} = require('node:child_process');
const verify = require('./qa-v3-export.cjs');
const parent = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(parent, 'node_modules', '.v3-recovery-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|TEMP|TMP|HOME|SYSTEMROOT|COMSPEC|USERPROFILE|APPDATA|LOCALAPPDATA|PATHEXT|WINDIR|PROGRAMFILES|CLIPSTREAM_PYTHON)$/i.test(key)));
Object.assign(env, {
  PORT:'4330', RENDER:'true', HF_HUB_OFFLINE:'1', ENABLE_SCHEDULER:'0', DATABASE_URL:'',
  VIRACUT_ENV_FILE:'', VIRACUT_RUNTIME_ROOT:dir, VIRACUT_LIVE_MODE:'off',
  CLIPVORO_PURCHASES_ENABLED:'0', CREDIT_ENFORCEMENT:'1',
  AUTH_SECRET:randomBytes(40).toString('hex'), BILLING_SECRET:randomBytes(40).toString('hex')
});
const bootstrap = `
  const http = require('node:http');
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (port, ...args) {
    if (String(port) !== '4330') return listen.call(this, port, ...args);
    this.once('listening', () => process.send('ready'));
    return listen.call(this, Number(port), '127.0.0.1', ...args);
  };
  import('./server/index.js');
`;
let child;
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = once(child,'exit');
  child.kill('SIGKILL');
  await exited;
}
async function restart() {
  await stop();
  child = spawn(process.execPath,['-e',bootstrap],{cwd:dir, env, windowsHide:true, stdio:['ignore','ignore','ignore','ipc']});
  await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(Error('Preview startup timed out')),30000);
    child.once('message',()=>{clearTimeout(timeout);resolve();});
    child.once('exit',()=>{clearTimeout(timeout);reject(Error('Local preview exited during startup'));});
  });
}
(async () => {
  try {
    for (const entry of ['package.json','server','public']) {
      fs.cpSync(path.join(parent,entry),path.join(dir,entry),{recursive:true,
        filter: name => !['.env','exports','downloads','data','cookies.txt'].includes(path.basename(name)) && !fs.lstatSync(name).isSymbolicLink()});
    }
    await restart();
    await verify(restart);
  } finally {
    await stop();
    if (path.dirname(dir) === path.join(parent,'node_modules') && path.basename(dir).startsWith('.v3-recovery-')) {
      fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
    }
  }
})().catch(e=>{console.error('Recovery test failed:',e.name);process.exitCode=1;});
