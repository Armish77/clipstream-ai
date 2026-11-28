// ClipStream AI — MCP server (ScaleReach parity: drive the clipper from
// Claude, ChatGPT, Cursor and other MCP clients).
//
// Stdio transport, newline-delimited JSON-RPC. No dependencies. It wraps the
// local ClipStream HTTP API, so the web app must be running on port 3001.
//
// Connect an MCP client with:
//   command: node
//   args:    ["<project>/server/mcp.js"]
// Optional env: CLIPSTREAM_URL (default http://localhost:3001)

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';

const BASE = process.env.CLIPSTREAM_URL || 'http://localhost:3001';
const here = path.dirname(fileURLToPath(import.meta.url));
const EXPORTS_DIR = path.join(here, '..', 'public', 'exports');

async function api(pathname, options = {}) {
  const response = await fetch(`${BASE}${pathname}`, options);
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
  if (!response.ok) throw new Error(data?.error || `ClipStream API error (${response.status})`);
  return data;
}
const post = (pathname, body) => api(pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

const TOOLS = [
  { name: 'process_video', description: 'Turn a long video (YouTube, Twitch, Kick, Drive, Dropbox, Loom, Rumble or a direct link) into vertical clips with captions and viral scores.', inputSchema: { type: 'object', properties: { url: { type: 'string' }, captionLang: { type: 'string', description: 'english, hinglish, or a language code like es, fr, de, ja' }, captionStyle: { type: 'string', enum: ['hormozi', 'mrbeast', 'neon', 'clean'] } }, required: ['url'] } },
  { name: 'list_exports', description: 'List the exported clip files in ClipStream.', inputSchema: { type: 'object', properties: {} } },
  { name: 'export_clip', description: 'Export a clip in high resolution (1080x1920) with karaoke captions, hook overlay, loudness normalisation and optional silence removal / auto-zoom / gameplay template.', inputSchema: { type: 'object', properties: { videoUrl: { type: 'string' }, startTime: { type: 'number' }, duration: { type: 'number' }, timedCaptions: { type: 'array', items: { type: 'object' } }, captionStyle: { type: 'string' }, hookTitle: { type: 'string' }, autoZoom: { type: 'boolean' }, removeSilence: { type: 'boolean' }, template: { type: 'string', enum: ['full', 'gameplay'] } }, required: ['videoUrl', 'startTime', 'duration', 'timedCaptions'] } },
  { name: 'share_clip', description: 'Create a public anyone-with-the-link share URL for an exported clip, through the connected Google Drive.', inputSchema: { type: 'object', properties: { filename: { type: 'string' } }, required: ['filename'] } },
  { name: 'live_status', description: 'List live-clipping sessions and their state.', inputSchema: { type: 'object', properties: {} } },
  { name: 'start_live', description: 'Start live clipping on a live YouTube, Twitch or Kick stream URL.', inputSchema: { type: 'object', properties: { url: { type: 'string' }, captionLang: { type: 'string' }, sensitivity: { type: 'number' } }, required: ['url'] } },
  { name: 'stop_live', description: 'Stop a live-clipping session.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] } },
  { name: 'clip_now', description: 'Clip the last N seconds of a running live session.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, seconds: { type: 'number' } }, required: ['sessionId'] } },
  { name: 'list_schedule', description: 'List scheduled posts (YouTube uploads and manual-post reminders).', inputSchema: { type: 'object', properties: {} } },
  { name: 'schedule_post', description: 'Schedule an exported clip for posting. platform youtube uploads automatically at the time; instagram/tiktok become due reminders (their posting APIs need app reviews).', inputSchema: { type: 'object', properties: { filename: { type: 'string' }, platform: { type: 'string', enum: ['youtube', 'instagram', 'tiktok'] }, at: { type: 'string', description: 'ISO date-time' }, title: { type: 'string' }, description: { type: 'string' } }, required: ['filename', 'at'] } },
];

async function callTool(name, args = {}) {
  switch (name) {
    case 'process_video': return post('/api/process-video', { url: args.url, captionLang: args.captionLang || 'english', captionStyle: args.captionStyle || 'hormozi' });
    case 'list_exports': return { exports: fs.existsSync(EXPORTS_DIR) ? fs.readdirSync(EXPORTS_DIR).filter(f => f.endsWith('.mp4')) : [] };
    case 'export_clip': {
      const init = await post('/api/export-high-res', args);
      if (!init?.jobId) throw new Error('Could not start HD export.');
      const headers = init.jobToken ? { 'X-Export-Token': init.jobToken } : {};
      const deadline = Date.now() + 25 * 60 * 1000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 2500));
        const job = await api('/api/export-high-res/' + encodeURIComponent(init.jobId), {
          headers, signal: AbortSignal.timeout(15000)
        });
        if (job.status === 'error') throw new Error(job.error || 'Could not render HD export.');
        if (job.status === 'done' && job.downloadUrl) return job;
      }
      throw new Error('Stopped waiting for HD export.');
    }
    case 'share_clip': return post('/api/share', { filename: args.filename });
    case 'live_status': return api('/api/live/sessions');
    case 'start_live': return post('/api/live/start', { url: args.url, captionLang: args.captionLang || 'english', sensitivity: args.sensitivity ?? 60 });
    case 'stop_live': return post('/api/live/stop', { sessionId: args.sessionId });
    case 'clip_now': return post('/api/live/clip', { sessionId: args.sessionId, seconds: args.seconds || 45 });
    case 'list_schedule': return api('/api/schedule');
    case 'schedule_post': return post('/api/schedule', args);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

function send(obj) { try { process.stdout.write(`${JSON.stringify(obj)}\n`); } catch {} }
process.stdout.on('error', () => {});

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'clipstream-ai', version: '1.0.0' } } });
  }
  if (method === 'notifications/initialized' || method?.startsWith('notifications/')) return;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    try {
      const result = await callTool(params?.name, params?.arguments || {});
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2).slice(0, 20000) }] } });
    } catch (err) {
      return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(err.message || err) }] } });
    }
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
});
