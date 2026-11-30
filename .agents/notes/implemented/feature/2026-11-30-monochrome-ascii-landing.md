# Monochrome ASCII landing and an interactive product stage

Status: implemented
Translation: current
Supersedes: [Public-site shaders saturating integrated GPUs](../../archived/bug-fix/2026-10-15-site-shader-gpu-cost.md)

[中文](2026-11-30-monochrome-ascii-landing.zh.md)

## Abstract

The public site's landing ran a fixed three.js point-cloud scene behind every
section, and pricing, download and changelog ran a full-screen domain-warped
WebGL field under frosted panels. Both kept the GPU busy while a visitor was only
reading, and the compositor re-blurred every frosted panel on each presented
frame. The site is now a layered black/white/gray system built from hairlines,
static CSS dot grids and pre-baked radial hover glow, with one small Canvas2D
ASCII rendering of the Lody mark in the hero. The product stage is the same
site-owned replica, made directly interactive instead of driven by ghost-cursor
scripts. The trade-off is a quieter, less atmospheric page. GPU and frame-time
gains have not been measured on real integrated GPUs.

## Problem

- The landing scene was `position: fixed` and stayed visible behind every
  post-demo section, so it rendered (capped at 40fps) for the whole visit. A
  terrain worker, `compileAsync`, a tier watchdog and staged lazy loading existed
  only to keep that scene from hurting first paint.
- The marketing field cost about two `warped()` evaluations per pixel per sample
  even after the split-field optimisation. The archived shader note records the
  GPU-time pacing and why its filigree could not be cheapened. The frosted
  `--mkt-panel-*` panels made each presented frame re-run backdrop blur.
- The scripted demos auto-advanced through four tabs, moved a fake cursor, and
  replaced `Element.prototype.scrollIntoView` and `HTMLElement.prototype.focus`
  page-wide while they ran, so their clicks could not scroll the landing.
  Visitors could watch but not try the product.

## Decision

- **Palette.** `--landing-*` channels are neutral (zero saturation) in both
  themes for the landing, pricing, download, changelog, legal and blog shells.
  `--landing-glow`, `--landing-dot` and `--landing-dot-alpha` drive the only
  emissive effects. The product replica's accents are pulled to grays inside
  `.home` and `.marketing-shell`, while status and diff colours keep their hue.
- **Effects budget.** No WebGL, `backdrop-filter`, or `filter: blur` on public
  marketing pages. Dot fields are CSS radial gradients under masks. Hover glow
  is one delegated, rAF-throttled `pointermove` listener writing
  `--glow-x/--glow-y` to the `[data-glow]` element under the pointer. A static
  radial gradient fades in, so hover never runs a blur.
- **ASCII mark.** `ascii-jellyfish.tsx` rasterises the favicon path once into a
  coverage grid and blits glyphs from an atlas whose glow variant is baked once.
  It runs at about 14fps only while on screen in a visible tab, and starts after
  load and idle. Reduced motion gets one still frame. The static HTML shows a CSS
  dot silhouette of the same mark, masked by `/favicon-dark.svg`.
- **Restrained motion.** CSS motion (session-tree traveller, terminal cursor)
  runs only while its element carries `data-inview="true"` and motion is allowed.
  There is no auto-advancing carousel, marquee, or scroll-driven scrubbing.
- **Interactive stage.** `landing-app-preview.tsx` holds the replica's state.
  Every previously scripted flow (worktree send, dev-server preview and
  annotation, PR changes and diff, phone new chat) is reachable by clicking and
  typing. Canned replies stream through keyed timers. Replica components take
  optional handlers and mark wired controls `data-interactive`. A runtime pass
  marks every other button and field `data-inert-control` (no pointer events,
  out of tab order), so unmodelled menus cannot imply behaviour or break the
  1120×760 layout. Rows without a modelled conversation stay inert.
- **Power demos** keep native scrolling and the replica's own controls. Range
  rotation and document-scroll scrubbing were removed.

## Alternatives

- **Keep the scenes and tune them further.** The marketing-shell rule forbade
  lowering field resolution or quality, and the landing scene stayed visible
  behind all content, so any version kept continuous GPU work. Rejected by the
  owner's direction for a calm, professional page.
- **ASCII as DOM text.** Updating thousands of text nodes per frame forces style
  and layout work. A glyph atlas on one canvas paints without layout.
- **Static screenshots or video for the stage.** They cannot follow the site's
  theme and locale and lose crisp text, which is the same reason the
  [standalone replica note](../architecture/2026-09-24-landing-standalone-product-replica.md)
  rejected recordings.
- **Keep scripted demos and add interaction.** Script timers and visitor input
  would fight over the same state, and the global prototype patches would stay.

## Consequences

- `three` and `@types/three` left `site-docs`, along with the point-cloud,
  terrain worker, atmosphere shaders, `underwater.css`, `control-plane.css`, the
  feature tabs and the demo-duration table.
- `landing-first-paint.css` mirrors the new nav and hero. Landing detection in
  `finalize-prerender-html.mjs` keys on `home-hero__title`.
- CTA-surface analytics keep their values (`landing_hero`, `landing_cta`,
  `landing_cli`) but resolve from the `.home-*` section classes.
- Site copy is unchanged. New strings are the stage's device switch and hint.

## Verification

- `test:static` waits for the stage composer on `/` and `/zh` through
  `.home-stage__frame textarea`. `finalize-prerender-html.test.mjs` pins landing
  detection and the inlined first-paint sheet.
- Manual Playwright runs (Chromium, 1440×900 and 390×844, light and dark)
  completed every stage flow listed above and checked the pricing, download,
  changelog and legal pages.
- Not measured: GPU utilisation or frame time on real integrated GPUs, and the
  ASCII canvas cost on low-end phones.
