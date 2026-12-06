// The Node server serves this standalone page directly. Validate the inline
// application before copying it, and leave private recordings on the server.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { Script } from 'node:vm';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
  if (/\bsrc\s*=/.test(match[1])) continue;
  if (/\btype\s*=\s*["']application\/ld\+json["']/i.test(match[1])) JSON.parse(match[2]);
  else new Script(match[2], { filename: 'public/index.html' });
}
const output = new URL('../dist/', import.meta.url);
await mkdir(output, { recursive: true });
await writeFile(new URL('index.html', output), html);
