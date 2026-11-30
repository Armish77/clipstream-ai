# Frontend asset builds (CSS + icons)

Clipvoro's pages no longer load the Tailwind Play CDN or the unpinned
Lucide CDN script at runtime. Both are compiled ahead of time into
same-origin static files. This removed ~242 KB (gz) of third-party,
parser-blocking JavaScript from the app shell's first load and the
on-device CSS compilation the Play CDN performed on every phone.

## CSS — `npm run build:css`

- Source: `styles/app.src.css` (only `@tailwind` directives; page-specific
  custom CSS still lives in the pages' own `<style>` blocks).
- Config: `tailwind.config.cjs` — the exact theme that used to be inlined
  in `public/index.html` for the Play CDN (brand copper palette, the
  violet/purple/indigo → copper remap, Inter/Montserrat families).
  **Edit the theme here, never in the pages.**
- Output: `public/app.css` (minified; ~45 KB raw / ~9 KB gz at time of
  writing). It is a committed artifact — the server has no build step.
- The content scan covers `public/index.html` and `public/landing.html`,
  which between them contain every class the app can render (all dynamic
  markup is built from template literals inside `index.html`, and every
  ternary branch is a complete class token in the file text).

**When you add or change a Tailwind class in a page, re-run
`npm run build:css` and commit the regenerated `public/app.css` together
with the page change.** A class that is not in the compiled file simply
has no style — there is no runtime fallback anymore.

Fallback / rollback: the old Play CDN snippet is in git history
(`public/index.html` before the P5 commit). Restoring it (script tag +
inline `tailwind.config`) works without any other change, at the cost of
the runtime-compile performance hit.

## Icons — `npm run build:icons`

- Output: `public/vendor/lucide.min.js` — a subset bundle of the pinned
  `lucide` devDependency (see `scripts/build-icons.mjs`). It exposes the
  same `window.lucide.createIcons()` API the app calls.
- The icon set is scanned from the pages (`data-lucide="..."` attributes
  and `setAttribute('data-lucide', ...)` literals). The build fails loudly
  if a used name does not exist in the pinned lucide version.
- **When you add a new `data-lucide` icon to the markup, re-run
  `npm run build:icons` and commit the regenerated bundle.** An icon that
  is not in the bundle renders as an empty `<i>` (invisible) — check the
  page after adding icons.
- To bump lucide: change the devDependency version, `npm install`,
  re-run the build, and eyeball the icon-heavy pages.

## Service worker

`public/sw.js` precaches the app shell including `/app.css` and
`/vendor/lucide.min.js`. Any change to the shell asset list must bump the
`VERSION` constant so installed PWAs pick up the new shell (the activate
handler deletes every other cache).
