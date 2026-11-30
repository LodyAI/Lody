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
ASCII rendering of the Lody mark in the hero. The product stage replaces the
ghost-cursor demos with a site-owned rebuild of the app's current desktop shell
on `@lody/ui` primitives, the one workspace package the site may import. The
trade-offs are a quieter page and a stage that still has to be re-copied when
the app's look moves. GPU and frame-time gains have not been measured on real
integrated GPUs.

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
- **Stage on `@lody/ui`.** `components/landing-stage/` rebuilds the app's
  current desktop shell (Status + team sidebar with parent and child sessions,
  the Check Landing board, a session that hands work to Engineer and Reviewer
  Agent Roles, the "more" menu, team sharing, linked PRs with diffs, and the
  terminal dock) from site-owned parts over `@lody/ui`'s `Menu`, `Popover`,
  `Avatar`, `Spinner` and `ThemeRoot`. Only navigation and disclosure are live;
  composers are static and the stage is desktop-only. App chrome strings are
  copied from `locales/*.json`.
- **Boundary.** `site-docs/scripts/app-boundary.mjs` now permits `@lody/ui`, whose own
  contract keeps it to React, Base UI and StyleX, and still rejects
  `@lody/components`, `@lody/shared` and `packages/components/src`. The StyleX
  plugin transforms every environment but emits CSS only in the client build:
  with no `index-*.css` in the SSR bundle it appended rules to `legal-*.css`
  there, so prerendered pages linked a sheet the client never wrote.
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
- **Render the app's own components.** HomeDashboard, the session list, the
  terminal dock and the conversation depend on react-i18next resources, jotai
  atoms, app hooks and runtime state; embedding them would bring back the aliases,
  shims and Tailwind scan the standalone replica removed.
- **Keep a Tailwind replica.** After the app's move to StyleX and `@lody/ui`, a
  hand copy could not match its menus, popovers and controls.

## Consequences

- `three` and `@types/three` left `site-docs`, along with the point-cloud,
  terrain worker, atmosphere shaders, `underwater.css`, `control-plane.css`, the
  feature tabs and the demo-duration table.
- `landing-first-paint.css` mirrors the new nav and hero. Landing detection in
  `finalize-prerender-html.mjs` keys on `home-hero__title`.
- CTA-surface analytics keep their values (`landing_hero`, `landing_cta`,
  `landing_cli`) but resolve from the `.home-*` section classes.
- Site copy is unchanged. New strings are the stage hint and the scenario prose.
- The scripted-demo stage, its phone view and `landing-preview-data.ts` were
  removed; `landing-replica/` stays as the docs previews' primitive set.

## Verification

- `test:static` waits for `.home-stage__frame h2` on `/` and `/zh`, and fails
  when a prerendered page links a stylesheet missing from the client build.
  `app-boundary.test.mjs` pins the allowed and rejected imports.
  `finalize-prerender-html.test.mjs` pins landing detection and the inlined
  first-paint sheet.
- Manual Playwright runs (Chromium, 1440×900 and 390×844, light and dark, dev and
  production build) opened the stage's sessions, menus, popovers, PR switch and
  terminal tabs, and checked the pricing, download, changelog and legal pages.
- Not measured: GPU utilisation or frame time on real integrated GPUs, and the
  ASCII canvas cost on low-end phones.
