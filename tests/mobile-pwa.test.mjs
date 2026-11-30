// Mobile-first V2 + PWA guards:
//  - bottom tab bar exists, covers the five main destinations, and stays in
//    sync with goToPage
//  - clip-grid previews never preload video data (mobile data saving)
//  - the PWA manifest is valid, icons exist, and the service worker can
//    never cache API/private media
//  - the server serves the manifest + icons with correct MIME types and
//    never serves sw.js stale
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const landing = fs.readFileSync(new URL('../public/landing.html', import.meta.url), 'utf8');
const server = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
const sw = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');

test('mobile bottom tab bar covers the five main destinations', () => {
  assert.ok(html.includes('id="cv-bottomnav"'), 'bottom nav exists');
  for (const page of ['vod', 'live', 'podcast', 'clips', 'studio']) {
    assert.ok(html.includes(`data-tab="${page}"`), `tab for ${page}`);
    assert.ok(html.includes(`onclick="goToPage('${page}')"`), `tab navigates to ${page}`);
  }
  assert.ok(html.includes("querySelectorAll('#cv-bottomnav .cv-tabbtn')"), 'goToPage syncs the active tab');
  assert.ok(html.includes('env(safe-area-inset-bottom)'), 'safe-area inset respected');
  assert.ok(html.includes('@media (max-width:767.98px)'), 'mobile layer is scoped below the desktop breakpoint');
});

test('clip grid previews do not download video data before play', () => {
  assert.ok(html.includes('preload="none" aria-label="Clip preview'), 'grid videos use preload=none');
});

test('PWA manifest is valid and installable-shaped', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.name, 'Clipvoro — AI Video Clipper');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  const sizes = manifest.icons.map(i => i.sizes);
  assert.ok(sizes.includes('192x192') && sizes.includes('512x512'), 'required icon sizes present');
  for (const icon of manifest.icons) {
    const p = new URL('../public' + icon.src, import.meta.url);
    assert.ok(fs.existsSync(p), `icon file exists: ${icon.src}`);
    const head = fs.readFileSync(p).subarray(0, 8);
    assert.deepEqual([...head], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${icon.src} is a real PNG`);
  }
  assert.ok(html.includes('rel="manifest"'), 'app links the manifest');
  assert.ok(landing.includes('rel="manifest"'), 'landing links the manifest');
  assert.ok(html.includes("serviceWorker.register('/sw.js')"), 'app registers the service worker');
});

test('service worker can never cache private or dynamic surfaces', () => {
  assert.ok(sw.includes("url.pathname.startsWith('/api/')"), 'API excluded');
  assert.ok(sw.includes("url.pathname.startsWith('/downloads')"), 'downloads excluded');
  assert.ok(sw.includes("url.pathname.startsWith('/exports')"), 'exports excluded');
  assert.ok(sw.includes("request.method !== 'GET'"), 'non-GET untouched');
  assert.ok(sw.includes("url.origin !== self.location.origin"), 'cross-origin untouched');
});

test('server serves PWA assets with correct types and fresh sw.js', () => {
  assert.ok(server.includes("'.webmanifest': 'application/manifest+json'"), 'manifest MIME');
  assert.ok(server.includes("'.png': 'image/png'"), 'icon MIME');
  assert.ok(server.includes("safePath === '/sw.js'"), 'sw.js is no-cache (safePath keeps its leading slash)');
});
