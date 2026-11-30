# 11 — Design Research: Premium SaaS Patterns for the Clipvoro Redesign

Desk research, 2026-11-30. Sources are listed in §5; every token value below is either
taken from a cited source or is a deliberate Clipvoro decision (marked **Decision**).
The goal is transferable *patterns* — no brand's identity is copied. The system is an
original monochrome zinc system with one warm copper accent, tuned for a video tool
whose content (thumbnails, previews, waveforms) supplies most of the colour on screen.

Studied: Vercel/Geist, Linear, Raycast (design-token captures and UX teardowns),
OpusClip (workflow and credit model), CapCut Web (editor layout), Arcade (app shell /
library), plus pattern references for AI job states, usage meters and live dashboards.

---

## 1. Design-token spec (implementable)

### 1.1 Colour — zinc ramp (surfaces & text)

Tailwind zinc is the base ramp; roles follow the Radix/Geist 12-step semantics
(steps 1–2 app/subtle backgrounds, 3–5 component fills, 6–8 borders, 9–10 solid
fills, 11 low-contrast text, 12 high-contrast text).

| Step | Hex | Light-mode role | Dark-mode role |
|---|---|---|---|
| zinc-50 | `#FAFAFA` | App background | Hover fill on zinc-900 |
| zinc-100 | `#F4F4F5` | Sunken wells, sidebar bg, table header | — |
| zinc-200 | `#E4E4E7` | **Default border** | — |
| zinc-300 | `#D4D4D8` | Strong border, disabled fill | — |
| zinc-400 | `#A1A1AA` | Placeholder text, inactive icons | Secondary icons |
| zinc-500 | `#71717A` | Secondary text (on white: 4.8:1) | Tertiary text |
| zinc-600 | `#52525B` | Body text on tinted surfaces | — |
| zinc-700 | `#3F3F46` | — | Strong border (flat fallback) |
| zinc-800 | `#27272A` | — | Raised fill, selected row |
| zinc-900 | `#18181B` | Primary button fill (light mode) | Card / panel surface |
| zinc-950 | `#09090B` | Headings text | **App background** |

**Surface ladder — light mode**
- `bg/app` `#FAFAFA` · `bg/surface` `#FFFFFF` · `bg/sunken` `#F4F4F5` (zinc-100)
- `border/default` `#E4E4E7` · `border/strong` `#D4D4D8`
- `text/primary` `#18181B` (zinc-900 — never pure black) · `text/secondary` `#52525B` · `text/tertiary` `#71717A`

**Surface ladder — dark mode** (four steps, Raycast-style; borders do the work, not shadows)
- `bg/app` `#09090B` (zinc-950) · `bg/surface-1` `#101013` (sidebar, wells) · `bg/surface-2` `#18181B` (zinc-900, cards/panels) · `bg/surface-3` `#202024` (raised: menus, popovers, hover on surface-2)
- `border/default` `rgba(255,255,255,0.08)` · `border/strong` `rgba(255,255,255,0.14)` · flat fallback `#27272A`
- `text/primary` `#F4F4F5` (never pure white for body) · `text/secondary` `#A1A1AA` · `text/tertiary` `#71717A`

**Rule:** elevation = one surface step + 1px border step-up. Shadows are reserved for
floating layers only (§1.5). No coloured surface tints; the only tinted surfaces in
the product are semantic status fills (§1.3) and video content itself.

### 1.2 The one accent — copper

A warm copper is the single brand accent. It echoes the previous Latte Foam warmth
without the beige surfaces, and stays far from neon.

| Token | Hex | Use |
|---|---|---|
| copper-700 | `#96501F` | Accent text on light tinted fills |
| copper-600 | `#B25E24` | Accent text/links on white (4.6:1 on `#FFF`) |
| copper-500 | `#C4702F` | Accent fill, active indicators, chart line |
| copper-400 | `#D98E54` | **Accent on dark surfaces** (text/icons, 5.9:1 on zinc-950) |
| copper-300 | `#E7B183` | Hover glow stops, chart gradient top (sparingly) |
| copper-100 | `#F7E8D8` | Light-mode accent tint fill (selected chip bg) |
| copper-alpha-dark | `rgba(217,142,84,0.14)` | Dark-mode accent tint fill |

**Accent discipline (hard rules):**
- Copper appears on ≤ ~5% of pixels per screen: logo mark, primary CTA **on the
  landing page only**, active nav indicator (2px left bar or dot), links on hover,
  focus rings, the engagement-score highlight, the live engagement chart line,
  selected states in pickers (layout/caption style thumbnails).
- **In-app primary buttons are monochrome**: light mode = zinc-900 fill / white text;
  dark mode = white fill / zinc-950 text (the Vercel/Raycast move — one high-contrast
  CTA, zero colour competition with video content).
- Focus ring everywhere: `0 0 0 2px bg, 0 0 0 4px copper-500` (dark: copper-400).
- Never use copper for body text, large fills, gradients across sections, or icons
  that are not in an active/selected state.

### 1.3 Semantic colours (status only, always icon + label, never colour alone)

| Meaning | Light | Dark | Notes |
|---|---|---|---|
| Success / ready | `#15803D` text on `#F0FDF4` | `#4ADE80` on `rgba(74,222,128,0.10)` | "Ready", "Connected", completed jobs |
| Warning / near limit | `#B45309` on `#FFFBEB` | `#FBBF24` on `rgba(251,191,36,0.10)` | Amber kept distinct from copper by context + icon; used only for quota ≥80% and degraded states |
| Error / failed | `#B91C1C` on `#FEF2F2` | `#F87171` on `rgba(248,113,113,0.10)` | Failed jobs, destructive actions |
| Live | `#DC2626` | `#EF4444` | Reserved **only** for the LIVE dot/badge and record indicator — the one place red is allowed; pulsing dot, 6px |
| Info / processing | zinc-500 | zinc-400 | Processing is *not* blue; a neutral spinner + stage label carries it |

### 1.4 Typography

- **Family:** Inter (400/500/600 only — no 700+ in the app), `font-feature-settings: "cv11","ss01"` optional; tabular numbers via `font-variant-numeric: tabular-nums` for all timers, scores, credit counts. Landing display may use Inter 600 with tight tracking — same family, no second display font (keeps load light and avoids the generic-AI two-font look). Mono: `ui-monospace, "SF Mono", "JetBrains Mono"` for timecodes, URLs, session IDs.
- **App scale** (Linear/Vercel app density — page titles are *small*):

| Token | Size / line-height / weight / tracking | Use |
|---|---|---|
| `text/page-title` | 20 / 28 / 600 / −0.01em | Page H1 in app (one per page) |
| `text/section` | 14 / 20 / 600 | Section headers, panel titles |
| `text/body` | 14 / 20 / 400 | Default UI text |
| `text/body-sm` | 13 / 18 / 400 | Dense lists, table cells, sidebar |
| `text/caption` | 12 / 16 / 400 | Metadata, timestamps, hints |
| `text/micro` | 11 / 14 / 500 / +0.02em | Badges, eyebrow labels (sentence case; uppercase only for LIVE/BETA tags) |
| `text/mono-sm` | 12 / 16 mono | Timecodes `00:01:23`, durations, credit counts |

- **Landing scale (capped — no oversized headings):** hero 44/48, 600, −0.03em
  (mobile 32/36); section H2 28/34, 600, −0.02em; H3 18/26, 600; lede 17/27, 400,
  zinc-600/zinc-400. Nothing on the site exceeds 48px.
- Line length for prose: 60–68ch. Numbers in marketing claims must be real or omitted.

### 1.5 Spacing, radii, elevation, motion

- **Spacing:** 4px base grid. Scale: 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 96.
  Component padding: buttons 8×14 (h 32) / 10×18 (h 40, landing + primary flows);
  cards 16 (compact) / 20 (default); page gutter 24 desktop, 16 mobile; section
  rhythm on landing 96 desktop / 64 mobile; form field gap 16; list row height 36
  (comfortable) / 32 (dense admin).
- **Radii (restrained):** `r-xs 4` (chips, keycaps) · `r-sm 6` (buttons, inputs) ·
  `r-md 8` (cards, thumbnails, menus) · `r-lg 12` (modals, large panels, video
  players) · `r-full` (avatars, dots, pills/badges only). Nothing else exceeds 12px;
  no 20–32px "squishy" cards.
- **Elevation:** borders first (both modes). Floating layers only:
  - Popover/menu: light `0 4px 16px rgba(0,0,0,0.08), 0 0 0 1px rgba(0,0,0,0.04)`;
    dark `0 8px 24px rgba(0,0,0,0.5)` + `border/strong`.
  - Modal: light `0 16px 48px rgba(0,0,0,0.16)`; dark `0 16px 48px rgba(0,0,0,0.6)`.
  - Scrim: `rgba(9,9,11,0.5)` both modes, no blur (blur only on the top bar, §2.1).
- **Motion:** 120ms ease-out (hover/state), 180ms (menus, panels), 240ms (page-level
  transitions, skeleton fade-in). No bounces, no parallax, no looping decorative
  animation. The only infinite animations: LIVE dot pulse (1.6s), skeleton shimmer
  (1.4s), processing spinner. Honour `prefers-reduced-motion` (shimmer/pulse off).

### 1.6 Iconography

One stroke icon set (Lucide-style), 1.5px stroke, 16px default in UI, 20px in nav,
24px in empty states. Icons are zinc-400 → zinc-900/white on hover/active; copper
only when the parent item is active. No emoji in UI. No filled/duotone icon mixes.


---

## 2. App shell & cross-cutting patterns

### 2.1 Shell layout

- **Sidebar (desktop):** 240px expanded, collapsible to 56px icon rail (persist the
  choice; `⌘B` toggles, Linear-style). Structure, top to bottom:
  1. Workspace row: Clipvoro logo mark (copper square-cut play glyph, original) +
     account/workspace name + plan tag (e.g. "Creator") in `text/micro`.
  2. **Create** button (monochrome primary, full width, `⌘N`) — the single loudest
     element in the rail.
  3. Nav groups with 11px group labels: *Create* — New clip, Podcast Studio, Live
     Studio (with BETA tag); *Library* — Projects, Clips, Exports; *Grow* —
     Campaigns; *Account* — Pricing, Settings.
  4. Bottom block (always visible, never a modal surprise): **usage meter** (§2.4) +
     user row (avatar, name, chevron → menu: Profile, Brand kit, Billing, Theme,
     Sign out).
  Active item: surface-3 fill + zinc-50/white text + 2px copper left indicator.
  Inactive: zinc-500 text, 16px icon. No coloured nav icons.
- **Topbar (content area):** 48px, `bg/app` at 80% + backdrop blur, bottom hairline.
  Contains: page title *or* breadcrumb (never both stacked), page-level search field
  that opens the command palette (placeholder "Search or jump to…  ⌘K", rendered as a
  quiet input, zinc-100/surface-1 fill), right side: credit pill (mono count, click →
  Pricing), theme toggle, avatar on mobile. No global "Upgrade" banner bar — ever.
- **Mobile:** sidebar becomes a bottom tab bar (5 items: Home, Create (centre,
  raised monochrome button), Live, Clips, More) + top bar with logo and avatar.
  Tablet (768–1100px): forced 56px icon rail.
- **Content max width:** 1200px for settings/pricing text pages; library and studio
  pages use full width with 24px gutters (media needs the room).

### 2.2 Command palette (⌘K)

Raycast/Linear pattern, one palette for everything:
- Width 640px, `r-lg`, surface-3, opens in ≤100ms, fuzzy search, grouped results:
  *Jump to* (pages), *Create* (New VOD clip, New podcast, Start live session),
  *Recent clips* (thumbnail + title), *Actions* (contextual: Export, Download,
  Toggle theme), *Help* (keyboard shortcuts).
- Every row shows its shortcut on the right in a keycap chip (`r-xs`, surface fill,
  11px mono) — the palette is how users *learn* shortcuts (Linear's trick).
- Footer strip: `↑↓ navigate · ↵ select · esc close`.
- Keyboard grammar beyond the palette: `G then H/L/C/P` go to Home/Live/Clips/
  Pricing, `N` new clip, `?` opens the shortcut sheet, `/` focuses page search,
  `Space` play/pause in previews, `←/→` step 5s in the editor, `Esc` closes any
  layer. All listed in one `?` sheet; nothing else hidden.

### 2.3 Processing & AI job states (no fake progress)

Adopt an explicit state machine, labels tied to real backend stages — never an
invented percentage:

`Queued → Importing (real % — bytes are known) → Transcribing → Finding moments →
Rendering clips → Ready` · side states: `Needs attention` (with the reason),
`Failed` (reason + Retry), `Cancelled`.

- **Progress UI:** a slim 2px bar under the page topbar for the active job + a job
  card in context. Indeterminate stages show a *stage checklist* (done = zinc check,
  current = pulsing dot, upcoming = zinc-700 text), not a creeping fake %.
  Determinate only where truth exists (upload bytes, rendered clips n/N — show
  "Clip 3 of 8 ready" and stream finished clips into the grid as they land:
  partial results beat a blank wait).
- **Skeletons:** mirror the final layout exactly — clip-card skeletons (thumbnail
  block + two text lines) in the results grid, row skeletons in tables, panel
  skeletons in studios. Shimmer = surface step sweep, 1.4s. Content fades in (120ms)
  per item, not all-at-once.
- **Background jobs:** once started, a job survives navigation; a persistent mini
  status in the sidebar ("Rendering · 3 of 8 clips" + spinner) links back to it.
  Completion = toast + library badge, not a modal.
- **Errors inline where the work is:** failed clip card shows the reason in
  error-tint fill with Retry; failed job header states what happened and that
  **no credit was charged** (when true — see §2.4; only claim it when the backend
  guarantees it, as the current failed-start release already does for live).

### 2.4 Credits, live minutes & upgrade prompts (transparent by design)

Meter anatomy (from the usage-meter pattern research — text first, bar second):
- Sidebar meter: label row "Credits" + mono value "**18 of 25**"; 4px bar
  (zinc-200/zinc-800 track, zinc-900/white fill; turns warning-amber at ≥80% used,
  error-red only at 100%); caption "Resets 1 Dec" or for packs "Never expire ·
  topped up 12 Nov" — whichever is true, stated in words.
- Live minutes get their **own** meter (separate budget, Perplexity-style):
  "Live minutes — 42 of 120 left this month", shown in the sidebar *and* inside
  Live Studio. Two budgets never share one bar.
- **Cost at the point of choice:** every chargeable button carries its price in the
  label or directly beneath: "Export HD · 1 credit", "Start live session · uses live
  minutes". No charge is ever discovered after the click.
- **At the limit:** the action stays visible but disabled with the reason inline
  ("No credits left — packs from ₹99, or wait for the monthly reset") plus *one*
  primary next step. In-progress work always finishes; the *next* action is what
  stops (never strand a half-done job).
- **Upgrade prompts:** contextual, dismissible, and frequency-capped (once per
  surface per week): at export when watermark applies, in Live Studio when minutes
  are low. Copy states the concrete delta ("Studio Pro: 300 credits + 120 live
  min/mo") — no countdown timers, no "only today", no pre-ticked add-ons, no
  confirm-shaming. The free interactive live demo stays free and labelled Demo.

### 2.5 Empty states

One pattern everywhere: 24px icon in a 40px surface-2 circle, one-line headline
(14/600), one-line explanation (13, zinc-500), **one** primary action, optional
text-link secondary. Examples:
- No clips yet: "No clips yet — Turn a long video into share-ready clips." [New clip]
- No search results (distinct from empty library): "Nothing matches 'query'" [Clear filters]
- Live Studio, no session: show the demo entry and the connect state, never a fake
  "last session" summary.
Illustrations: none — icon + type only (keeps it premium and fast). Sample content
is allowed only if labelled "Sample" and deletable in one click.


---

## 3. Per-page pattern recommendations

### 3.1 Landing page (public, SEO content lives here — not inside the app)

- **Structure:** floating pill nav (Raycast pattern: logo, 4 links, "Sign in" text
  link, one monochrome primary "Start free") → hero → live product visual → how it
  works (3 steps) → before/after → feature rows → Live Studio + demo → pricing →
  FAQ → final CTA → footer.
- **Hero:** H1 ≤44px, one sentence, e.g. headline + 17px lede + two buttons
  ("Start free — 3 clips on us" / "Watch the live demo"). The visual is the
  *actual product*: an app window frame (surface-2, hairline border, `r-lg`)
  showing the clip grid, with one real before→after pair (16:9 source still →
  9:16 captioned clip). One copper moment only: the play glyph or the score ring
  in the mock. No gradient mesh, no glow orbs, no abstract 3D shapes.
- **Before/after:** a draggable comparison slider (source frame vs captioned
  vertical clip) — interactive proof beats screenshots; lazy-load the media.
- **Interactive demo:** embed the existing free Live demo with a permanent
  "Interactive demo — sample stream, simulated detection" caption *attached to
  the player*, plus a real VOD sample: one pre-made clip set labelled "Made with
  Clipvoro from a public-domain stream".
- **Feature showcases:** alternating rows, one idea each (AI moments, Hinglish
  captions — a genuine differentiator, show real Devanagari→Roman caption stills;
  face-aware framing; Live Studio Beta). Screenshots at consistent scale inside
  the same window frame; captions in zinc-500, 13px.
- **Pricing on landing:** the same transparent table as §3.7, plus the credit
  explainer ("What 1 credit buys") inline. FAQ answers mirror the in-app help
  text word-for-word (one source of truth).
- **Performance:** hero media poster-first, no autoplaying hero video above the
  fold on mobile; total landing JS budget — the demo loads on intersection.

### 3.2 Dashboard (app home)

- Greeting row: page title "Home" is replaced by the workspace name + date in
  zinc-500 — dashboards don't need a hero. First element is the **import card**:
  one wide surface-2 panel with the URL field + Upload button + drag-drop zone —
  creating a clip is the home page's job (OpusClip puts the input on the
  dashboard, not behind a nav click).
- Below: "Jump back in" — recent projects as a *list* (thumbnail 96×54, title,
  status chip, updated time, credit cost so far), max 5, then "View all".
- Right rail (or second row on mobile): usage meters (§2.4), live-minutes meter,
  "Live Studio is in Beta" quiet notice with link, processing queue if active.
- No stat-card grid (no vanity metrics the user can't act on). If a number is
  shown it must be actionable: credits left, minutes left, jobs running.

### 3.3 VOD clipping flow — single page, staged (not a wizard)

OpusClip's lesson: one screen, settings visible, results stream in. A multi-page
stepper adds clicks and hides the payoff; instead use **one page with a stage
rail**:

- **Layout:** left column 360px = job panel; right column = results canvas.
  Top of the page: a 4-step stage rail (Import → Configure → Generate → Export)
  rendered as connected segments — it *informs* (current step highlighted) but
  the user never "navigates" it; the page scrolls/stacks through stages.
- **Import:** URL field with paste-detection (platform icon appears), upload
  dropzone, Drive option; source card appears with thumbnail, duration, and the
  **exact credit estimate before anything runs** ("≈ 62 min → 62 credits" style
  math, in words, per Clipvoro's actual credit rule).
- **Configure (progressive disclosure):** the 4 decisions a beginner needs are
  visible as segmented controls / selects: Content type (Podcast / Gaming /
  Talking head / Auto), Clip length (Short <60s / Medium / Long), Captions
  (English / Hinglish / Off), Count (Auto / number). Everything else — moment
  sensitivity, hook text, caption style picker, framing mode, language of
  source — lives under one "Advanced settings" disclosure (chevron, surface-1
  well), remembered per user. Preset chips ("Podcast defaults") set the whole
  group in one click.
- **Generate:** button states the cost ("Generate clips · ~62 credits" — only if
  that is the real rule; otherwise the true cost line). On run, the job panel
  becomes the stage checklist (§2.3) and result cards stream into the canvas as
  skeletons → clips.
- **Preview & export:** clip cards (see §3.6 card spec) open a preview modal:
  9:16 player left, right column = score, transcript excerpt with the hook line
  highlighted, trim handles (start/end sliders with mono timecodes), caption
  style switcher with live re-preview, [Export HD · 1 credit] primary +
  [Download preview] secondary. Bulk bar appears on selection: "3 selected ·
  Export all (3 credits)".
- Progress is preserved: leaving and returning restores source, settings and
  results (job state is server-side; the page rehydrates, never restarts).

### 3.4 Podcast Studio

CapCut's three-zone editor, simplified to what podcast clipping needs — no
multi-track timeline theatre:

- **Top zone:** episode import (audio or video) + speaker setup row: detected
  speakers as chips (Speaker 1/2 with colour-neutral zinc chips + rename inline;
  colours, if any, are muted and user-assignable — not rainbow defaults).
- **Main zone (desktop):** left = preview canvas showing the current layout
  (Single / Split / Side-by-side) with the *actual* speakers; centre-bottom =
  layout switcher as three thumbnail segmented buttons (the layout is chosen
  visually, not from a dropdown); right = properties panel: caption style,
  caption position, background (zinc-950 / blurred source / brand colour from
  Brand kit), speaker labels toggle.
- **Bottom zone:** clip list as a horizontal filmstrip of moment cards
  (waveform-backed, speaker-attributed: "S2 · 00:12:40–00:13:25"), click to
  preview; waveform is zinc-700 with the selected region in copper-alpha —
  waveform first, timeline second (podcast users think in conversation, not
  frames).
- Mobile: zones stack — preview, layout switcher, filmstrip, properties in a
  bottom sheet. Export controls mirror §3.3 exactly (same button, same cost line).

### 3.5 Live Studio (flagship — honesty is the design)

- **Header strip (always truthful):** connection state per platform (Twitch
  Connected/Not connected with a real status dot), session state chip
  (Idle / Live / Reconnecting), session timer in mono `tabular-nums`, and the
  **live-minutes meter inline** ("42 of 120 min left"). BETA tag next to the
  page title, `text/micro`, copper-100/dark copper-alpha fill — visible, not
  hidden in a footer.
- **Pre-live state:** one connect panel: stream URL field *or* "Use connected
  Twitch channel", [Start session] primary with the cost line "Uses live
  minutes while running". Below it, the free demo panel — visually separated,
  surface-1, headed "Interactive demo" with the caption "Sample stream ·
  simulated chat and detection — not your data" attached to the demo itself.
  Demo data never shares a component skin with real session data: demo panels
  carry a dashed border + DEMO tag so a screenshot can never be mistaken for
  real results.
- **Live layout:** left 2/3: stream preview (muted, low-latency poster +
  play), under it the **engagement graph** — one copper line (chat messages/min
  or the real measured signal; the axis and source are labelled, e.g. "Chat
  messages per minute · Twitch"), 1px gridlines zinc-800/zinc-200, highlight
  moments appear as dots on the line the moment they are detected. Right 1/3:
  **highlight feed**, reverse-chronological cards (thumbnail, time-into-session
  mono, score, [Preview] [Keep] [Discard]); kept highlights flow to the Clip
  Library. Under the feed: session log (text rows: "12:04 Session started",
  "12:07 Highlight detected · score 86") — a log, not fake "AI insights".
- **Failure states are designed, not improvised:** throttled/refused source →
  inline error panel: what happened, "No live minutes were used" (guaranteed
  by the failed-start release), [Try again] [Use a different source]. Worker
  unreachable → same pattern. Reconnecting → amber chip + graph gap shown as a
  gap, never back-filled with invented data.
- **Upgrade moment:** when minutes hit 0 mid-session, the session finishes its
  current clip, then the feed shows a calm end-card: minutes used, clips made,
  [See plans] — the stream is never hard-cut mid-highlight without warning;
  a warning fires at 10 minutes remaining (toast + header chip).

### 3.6 Clip Library

- **Toolbar (sticky, 48px):** search field (filters titles + transcript text),
  filter chips (All / Ready / Processing / Exported / Favourites), sort menu
  (Score ↓ default, Newest, Duration, Title), view toggle (Grid/List), and a
  select-mode toggle for bulk actions. Filters persist in the URL and across
  navigation (returning from a preview keeps scroll + filters).
- **Grid:** responsive 2/3/4/5 columns at 9:16 poster aspect for clips (16:9 for
  sources view). **Card spec:** thumbnail (real frame, `r-md`), duration badge
  bottom-right (black/70, 11px mono), **score badge** top-left — a small pill:
  ≥85 copper fill/dark text "86", 70–84 surface-3/zinc-100, <70 surface-3/
  zinc-400 (score is data, so it earns the accent; everything else stays
  neutral), title 13px 2-line clamp, meta row (source name · date · status
  chip). **Hover (desktop, ≥400ms intent delay):** muted looping preview plays
  in place; action row fades in (Preview, Export, ⋯ menu). No hover on touch —
  tap opens preview.
- **List view:** 36px rows for power users: thumb 64×36, title, source, score
  (mono, right-aligned), duration, status, updated, ⋯.
- **Selection:** checkbox appears on hover/select-mode; sticky bulk bar slides
  up (surface-3): "4 selected · Export (4 credits) · Download · Delete".
  Delete is a confirm modal naming the count; destructive colour only there.
- **Export history:** a dedicated tab/section — table of exports (clip, format,
  credits charged, time, Download again) so charges are auditable by the user.
  This is the trust surface that answers the category's #1 complaint (billing).

### 3.7 Pricing

- **Layout:** plan cards in a row but *flat* — surface-2, hairline border; the
  recommended plan differs by a copper "Most popular" tag + border-strong,
  **not** by a gradient or a taller coloured card. Toggle (Monthly packs /
  One-time credits) only if both models truly exist — never show a toggle that
  changes nothing.
- **Transparency block under the cards (mandatory):** "How credits work" in
  plain text: what 1 credit buys, when a credit is charged (on successful
  export only — per the actual backend rule), what happens on failure ("a
  failed job never charges you"), whether credits expire, live-minutes per
  plan, watermark policy per plan, refund pointer. A small **cost calculator**:
  slider "minutes of video per month" → estimated credits + recommended pack.
- **Comparison table:** features × plans, check = zinc-900/white check icon,
  dash = zinc-300; no copper checks (accent discipline), no struck-through
  "anchor" pricing, no fake MRP discounts.
- In-app pricing = same content in the app shell; the sidebar meter deep-links
  to the exact meter's explanation anchor.

### 3.8 Auth

- Centred single card (400px, surface-2, `r-lg`) on `bg/app`; no split-screen
  marketing panel (it dates fast and doubles maintenance) — at most a one-line
  testimonial-free footer note.
- Order: [Continue with Google] (white/monochrome button with the G mark) →
  divider "or" → email field → [Continue] (passwordless-style step or password,
  matching the real backend). One form, sign-in/sign-up auto-detected by email
  with the copy switching ("Welcome back" / "Create your account") — no tab
  toggle. Errors inline under fields, in words ("That email isn't registered
  yet — create an account instead?"), never a red toast alone.
- Post-auth: return to the exact page/action the user came from (deep-link
  preservation), including a half-configured clip job.

### 3.9 Admin / Founder console

- Linear-style density, zero decoration: left rail mirrors the app sidebar
  (Overview, Users, Jobs, Live sessions, Revenue, System). Content is
  **tables first** (36px rows, mono numerals, status chips from §1.3), with a
  filter bar identical in behaviour to the library's.
- Overview = 4 honest numbers (signups today, jobs today, credits sold, live
  minutes used) as plain text rows with 7-day sparklines in zinc-400 — no
  gradient KPI cards. System page surfaces worker status, budget ledger
  headroom and queue depth as text + one bar each (the things that actually
  page the founder).
- Destructive admin actions: type-to-confirm modal, audit-logged, listed in a
  visible Activity table. Admin uses the same tokens — no separate "admin
  theme".

### 3.10 Settings, Profile, Brand kit, Campaigns, Legal (brief)

- **Settings/Profile:** two-column form layout (label column 200px, fields
  480px max), sections separated by hairlines not cards; save is sticky-bottom
  on mobile; every toggle states its effect in the caption line.
- **Brand kit:** live preview tile (a real clip frame with the user's logo/
  colours applied), colour inputs show hex in mono; caption-style presets are
  the same thumbnails used in the export flow (one component, reused).
- **Campaigns:** list-first like the library (brief cards are the *content*,
  so cards are justified here), with eligibility and reward stated in the
  first two lines — no countdown pressure.
- **Legal/support:** 68ch prose column, zinc-600 body on white/zinc-950,
  a real support email link (only once the mailbox exists) and an FAQ
  accordion matching landing copy.

---

## 4. Anti-patterns — do not ship these

1. **Gradient meshes, glow orbs, aurora backgrounds** — the generic-AI look;
   also the previous themes' glow. Surfaces are flat zinc; depth is borders.
2. **Rainbow accent drift** — a second accent "just for this page" (blue links,
   purple toggles, green buttons). One copper + semantic status colours, only.
3. **Oversized headings in the app** — 32px+ page titles, hero-sized text in
   dashboards. App H1 is 20px; landing hero caps at 48px.
4. **Card-itis** — every paragraph in a bordered rounded box; cards inside
   cards. Default container is *space + a hairline*; a card must earn its border
   (it groups actions or media, not prose).
5. **Excessive rounding** — 20–32px radii, pill-shaped everything. Cap is 12px
   except true pills (badges/avatars).
6. **Drop-shadow depth in dark mode** — invisible-on-black mush. Dark elevation
   is surface steps + border alpha.
7. **Fake progress** — creeping percentages, "AI is thinking…" theatre,
   simulated engagement numbers, pre-rendered "results" shown as the user's.
   Especially in Live Studio: unlabelled demo data is a firing offence.
8. **Dark-pattern monetisation** — countdown timers, fake discounts, pre-ticked
   add-ons, confirm-shaming ("No, I don't want to grow"), hiding the free tier,
   upgrade modals on login. Clipvoro's wedge vs the category is billing honesty
   (the #1 complaint cluster in competitor research) — the UI must *look* as
   honest as the policy is.
9. **Spinner-only waits** for jobs over ~3s; and skeletons that don't match the
   final layout (layout shift on load reads as jank, not speed).
10. **Hover-only functionality** — anything a touch user can't reach; hover is
    enhancement (preview, actions), never the only path.
11. **Icon rainbow / emoji UI / mixed icon sets** — one stroke set, zinc tones.
12. **Settings sprawl on the main flow** — every option visible at once
    (the old all-settings-on-one-panel failure). Four beginner decisions up
    front; the rest behind one disclosure.
13. **Toast spam & modal interruptions** for background events — completions
    are toasts/badges; modals are for decisions and destructive confirms only.
14. **Dead controls** — any button that doesn't work, any chart that isn't
    wired to real data, any "coming soon" nav item styled as live. Hide it or
    ship it; a disabled item must say why inline.
15. **Invented social proof** — no logos, testimonials, or user counts that
    aren't real and current.

---

## 5. Sources

Design systems & product teardowns (accessed 2026-11-30):
- Vercel/Geist token captures (gray ramp, alpha borders, step semantics, motion):
  https://github.com/sozanskidan/designing-with-ai/blob/HEAD/design-mds/vercel-design.md
  · https://github.com/houtaohayden-design/react-fullstack-pipeline/blob/HEAD/knowledge/websites/vercel/design-system.md
  · https://github.com/nc9/skills/blob/HEAD/geist-design/tokens.md
  · https://www.getdesignmd.org/design/vercel
- Linear UX (sidebar "inverted L", G+letter grammar, ⌘K palette as the canonical
  action surface, quiet aesthetic, density): https://interfacelineage.com/adaptive-keyboard-first-multiplayer
  · https://github.com/hero-org/herocast/blob/HEAD/docs/ux-patterns-research.md
  · https://github.com/zeepaulus/lancerai/blob/HEAD/.design/analysis/reference_research.md
- Raycast (near-black ladder `#07080a`, hairline `#242728`, single white CTA,
  radius/spacing tokens, marketing page structure):
  https://www.shadcn.io/design/raycast · https://designmunk.com/raycast/
  · https://www.designmd-store.com/packs/raycast/preview

Clipping & creator tools:
- OpusClip workflow & credit model (1 credit = 1 minute processed, configure
  before processing, virality score 0–100, editor/preview flow, plan gating):
  https://bigvu.tv/blog/opus-clips-worth-the-hype · https://thebytescout.com/what-is-opus-clip/
  · https://blocksentient.com/briefings/briefing_opus-clip.pdf
- CapCut Web (three-zone editor: asset panel / centre preview / bottom timeline;
  dashboard-first creation): https://professionalstoolkit.com/articles/capcut-online
  · https://capcut.guide/capcut-web
- Clip-library patterns (score/length/order sort + filter, multi-select bulk
  actions, card = preview + score + title): https://deepwiki.com/abhisek-1221/korai/4.3-video-management-interface
- App library shell (toolbar: filter/search/sort/view toggle, credit balance in
  rail footer): https://www.saasframe.io/examples/arcade-videos-library

Workflow-UX patterns:
- AI generation states & honest progress (state machines over fake %):
  http://dev.to/jackm-singularity/ai-agent-status-updates-build-progress-users-can-trust-without-exposing-chain-of-thought-1mnd
  · https://www.saasframe.io/patterns/ai-generation-state
  · https://www.telerik.com/blogs/loading-ui-ux-patterns-ai-applications
- Usage meters (text-first "used of limit · resets date", warn at 80%, cost at
  point of choice, finish in-progress work at the limit):
  https://patterns.konigi.com/ai-assistants/usage-meter/
  · https://statecraftux.com/patterns/usage-limits
  · https://builtux.com/usage-based-billing-ux-credit-meters-overage-alerts-2026/
- Live dashboards (combined chat + activity feed, per-platform connection
  indicators, pause-on-scroll feed behaviour, status strips):
  https://www.bregvorn.com/en/ · https://streamyard.com/blog/streaming-software-real-time-chat-viewer-integration

*Note: third-party token captures of Geist/Raycast are measurements, not official
docs; where they conflicted, the more conservative (flatter, quieter) value was
chosen. All Clipvoro-specific values — the copper scale, the 20px app title, the
48px hero cap, the meter anatomy — are original decisions for this product, made
to the brief's constraints (no neon, no oversized headings, no card clutter).*
