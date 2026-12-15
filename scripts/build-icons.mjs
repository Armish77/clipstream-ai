// Build the self-hosted Lucide subset bundle: public/vendor/lucide.min.js
//
// Why: index.html used to load https://unpkg.com/lucide@latest — an unpinned
// third-party script (~118 KB gz) that blocks parsing and can change under
// us at any time. The app only uses a small closed set of icons, so we
// bundle exactly those from the pinned `lucide` devDependency and expose
// the same `window.lucide.createIcons()` API the app already calls.
//
// The icon set is derived by scanning the pages for data-lucide="..." and
// setAttribute('data-lucide', '...') literals, so re-running this after
// adding an icon to the markup picks it up automatically. The build FAILS
// if a name does not resolve in the pinned lucide version.
//
// Usage: npm run build:icons   (requires `npm install` once)
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as lucide from 'lucide';
import { build } from 'esbuild';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pages = ['public/index.html', 'public/landing.html', 'public/v3-workspace.js', 'public/v3-editor.js'];

const names = new Set();
for (const rel of pages) {
  const src = fs.readFileSync(path.join(root, rel), 'utf8');
  for (const m of src.matchAll(/data-lucide="([a-z0-9-]+)"/g)) names.add(m[1]);
  for (const m of src.matchAll(/icon\('([a-z0-9-]+)'\)/g)) names.add(m[1]);
  for (const m of src.matchAll(/setAttribute\(\s*'data-lucide'\s*,\s*'([^']+)'\s*\)/g)) names.add(m[1]);
}
const kebabToPascal = s => s.split('-').map(w => (w === '2' ? '2' : w.charAt(0).toUpperCase() + w.slice(1))).join('');
// lucide exports some icons under a canonical name plus deprecated aliases;
// resolve kebab -> export by checking PascalCase, then any export whose
// kebab form matches.
const exportByKebab = {};
for (const key of Object.keys(lucide)) {
  if (key === 'createIcons' || key === 'icons' || key === 'default') continue;
  const kebab = key.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').toLowerCase();
  if (!(kebab in exportByKebab)) exportByKebab[kebab] = key;
}
const resolved = [];
const missing = [];
for (const name of [...names].sort()) {
  const pascal = kebabToPascal(name);
  if (lucide[pascal]) resolved.push([name, pascal]);
  else if (exportByKebab[name]) resolved.push([name, exportByKebab[name]]);
  else missing.push(name);
}
if (missing.length) {
  console.error('build-icons: unresolved icon names in pinned lucide:', missing.join(', '));
  process.exit(1);
}

const entry = [
  `import { createIcons, ${resolved.map(([, p]) => p).join(', ')} } from 'lucide';`,
  `const icons = { ${resolved.map(([, p]) => p).join(', ')} };`,
  `window.lucide = { createIcons: (opts = {}) => createIcons({ icons, ...opts }) };`,
  ''
].join('\n');

const outFile = path.join(root, 'public/vendor/lucide.min.js');
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const result = await build({
  stdin: { contents: entry, loader: 'js', resolveDir: root },
  bundle: true,
  minify: true,
  format: 'iife',
  write: false,
  logLevel: 'silent'
});
const header = `/* Lucide ${JSON.parse(fs.readFileSync(path.join(root, 'node_modules/lucide/package.json'), 'utf8')).version} (ISC) — subset bundle of ${resolved.length} icons used by Clipvoro; built by scripts/build-icons.mjs. Icons: ${resolved.map(([k]) => k).join(' ')} */\n`;
fs.writeFileSync(outFile, header + result.outputFiles[0].text);
console.log(`build-icons: ${resolved.length} icons -> ${path.relative(root, outFile)} (${fs.statSync(outFile).size} bytes)`);

// Use the same line breaks, visible word count and style aliases as FFmpeg's
// ASS writer, including after an edit. Bundle only this pure browser helper.
await build({
  stdin: {
    contents: "import { captionPresentation } from './server/captions.js'; window.studioCaptionPresentation = captionPresentation;",
    resolveDir: root
  },
  bundle: true, minify: true, format: 'iife',
  outfile: path.join(root, 'public/vendor/caption-presentation.min.js')
});
