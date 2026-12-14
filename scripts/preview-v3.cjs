// Run in a dedicated local checkout. Never use a production data directory.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
process.chdir(path.resolve(__dirname, '..'));
if (fs.existsSync('.env')) throw new Error('Use an isolated preview checkout without a .env file.');
const python = process.env.CLIPSTREAM_PYTHON;
for (const key of Object.keys(process.env)) {
  if (!/^(PATH|TEMP|TMP|TMPDIR|SYSTEMROOT|COMSPEC|USERPROFILE|APPDATA|LOCALAPPDATA|PATHEXT|WINDIR|PROGRAMFILES|HOME|LANG)$/i.test(key)) {
    delete process.env[key];
  }
}
if (python) process.env.CLIPSTREAM_PYTHON = python;
Object.assign(process.env, {
  VIRACUT_RUNTIME_ROOT:process.cwd(), VIRACUT_ENV_FILE:'', DATABASE_URL:'',
  ENABLE_SCHEDULER:'0', CLIPVORO_PURCHASES_ENABLED:'0', VIRACUT_LIVE_MODE:'off',
  CREDIT_ENFORCEMENT:'1', HF_HUB_OFFLINE:'1', PORT:'4328'
});
// The existing app accepts a port only. Limit this preview process to loopback.
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function(port, ...args) {
  if (String(port) === '4328') return listen.call(this, 4328, '127.0.0.1', ...args);
  return listen.call(this, port, ...args);
};
import('../server/index.js');
