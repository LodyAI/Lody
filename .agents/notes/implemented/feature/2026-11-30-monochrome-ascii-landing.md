# Monochrome ASCII landing and a Storybook-captured product stage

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
ASCII rendering of the Lody logo in the hero. The product stage replaces the
ghost-cursor demos with a screenshot of the app's own components, captured from
a dedicated Storybook story for each of the eight locales in light and dark and
lazy-loaded one image per visit. The trade-offs are a quieter page and a stage
that is a picture rather than a playable demo. GPU and frame-time gains have not
been measured on real integrated GPUs.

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
- A hand-written replica of the current app, tried first on this branch, drifted
  on contact: it invented sidebar groups (Merged, a top-level Later), a
  new-section button, a share popover, PR tabs and terminal content that the app
  does not have. A copy of the app's look cannot stay faithful by inspection.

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
- **ASCII mark.** `ascii-jellyfish.tsx` draws the logo's outline from
  `site-docs/public/landing/lody-mark-mask.png`, the transparent colour app logo
  (alpha for shape, normalised luminance for glyph density), into a grid once,
  and blits glyphs from an atlas whose glow row is baked once. The mark rests
  dimmed so the pointer's brightened glow glyphs read as light, and it stays
  monochrome. It runs at about 14fps only
  while on screen in a visible tab, and starts after load and idle. Reduced motion
  gets one still frame. The static HTML shows a CSS dot silhouette masked by the
  same file.
- **Restrained motion.** CSS motion (session-tree traveller, terminal cursor)
  runs only while its element carries `data-inview="true"` and motion is allowed.
  There is no auto-advancing carousel or marquee. Scroll-driven motion was also
  excluded here; see the 2026-12-11 update.
- **Stage as a captured screenshot.** The story `Product/Landing Showcase ›
Workspace` (`packages/components/src/stories/LandingShowcase.stories.tsx`)
  composes production components: the Status + team sidebar with a parent
  conversation and its child sessions and Later / Settled folded, Today pinned
  beside it with teammate and conversation mentions, and a conversation whose
  user turn mentions Engineer and Reviewer Agent Roles, whose child-session card
  resolves those roles from a read-only catalog fixture, with team sharing and
  linked PRs in the info bar. Only the scenario text and avatars are synthetic,
  written for all eight locales. `site-docs/scripts/capture-landing-showcase.mjs`
  captures 1440×900 at 2400 px wide and writes AVIF and WebP at 1200 and 2400 px
  into `site-docs/public/landing/showcase/`.
- **Loading.** The landing references only its own locale's files. Each theme is
  a `<picture>` with `loading="lazy"`, and CSS hides the inactive theme, so a
  visitor fetches one image (roughly 40–140 KB). The hiding rule is also inlined
  through `landing-first-paint.css`; with only the deferred shared sheet, both
  themes were fetched before it applied.
- **Boundary.** `site-docs/scripts/app-boundary.mjs` rejects `@lody/components`,
  `@lody/shared`, `@lody/ui` and `packages/components/src`; the site renders no
  app code, so StyleX and `@lody/ui` are not site dependencies.
- **Power demos** keep native scrolling and the replica's own controls. Range
  rotation and document-scroll scrubbing were removed.

## Alternatives

- **Keep the scenes and tune them further.** The marketing-shell rule forbade
  lowering field resolution or quality, and the landing scene stayed visible
  behind all content, so any version kept continuous GPU work. Rejected by the
  owner's direction for a calm, professional page.
- **ASCII as DOM text.** Updating thousands of text nodes per frame forces style
  and layout work. A glyph atlas on one canvas paints without layout.
- **The colour logo as a plain image, or the favicon path as the ASCII source.**
  The owner wanted the logo's outline in dot-matrix form, not a colour picture;
  the favicon path was a simplified silhouette that lost the logo's inner bands.
- **Colour on the page or the mark.** Three were prototyped and rejected by the
  owner: a site-wide teal accent from the logo (section numbers, card hover glow,
  pointer glow), hover glyphs tinted with the logo's colour at each spot, and a
  hover spotlight revealing the original logo in a dot screen. The monochrome
  glow fits the page better.
- **Video for the stage.** Recordings lose crisp text and need one file per
  locale and theme anyway, which is why the
  [standalone replica note](../architecture/2026-09-24-landing-standalone-product-replica.md)
  rejected them; a still per locale and theme keeps text sharp at 2x.
- **Keep scripted demos and add interaction.** Script timers and visitor input
  would fight over the same state, and the global prototype patches would stay.
- **An interactive site-owned replica, on Tailwind or on `@lody/ui`.** Built and
  discarded on this branch: menus and controls matched only once `@lody/ui` was
  imported, and every product surface around them was still a hand copy that
  drifted from the app (see Problem). It also needed the StyleX build plugin and a
  client-only CSS workaround.
- **Embed the app's components (directly or in an iframe).** HomeDashboard, the
  session list, the conversation and the terminal dock need react-i18next
  resources, jotai atoms, app hooks and runtime state. Directly importing them
  brings back the aliases and shims the standalone replica removed; an isolated
  iframe build was estimated from earlier measurements at several MB (about
  5.3 MB of JS plus 2.3 MB of CRDT Wasm before trimming) for an interactive demo
  the owner did not need.
- **Screenshots of the real app.** Real workspace content cannot be localized
  into eight languages; the story renders the same components over localized
  fixtures.

## Consequences

- `three` and `@types/three` left `site-docs`, along with the point-cloud,
  terrain worker, atmosphere shaders, `underwater.css`, `control-plane.css`, the
  feature tabs and the demo-duration table.
- `landing-first-paint.css` mirrors the new nav and hero. Landing detection in
  `finalize-prerender-html.mjs` keys on `home-hero__title`.
- CTA-surface analytics keep their values (`landing_hero`, `landing_cta`,
  `landing_cli`) but resolve from the `.home-*` section classes.
- Site copy is unchanged apart from the stage's localized alt text; scenario
  prose lives in the story.
- The scripted-demo stage, its phone view, `landing-preview-data.ts` and the
  replica's mobile shell were removed; `landing-replica/` stays as the docs
  previews' primitive set.
- After an app UI change the screenshots are stale until someone runs
  `pnpm --filter @lody/site-docs capture:showcase` against a running Storybook and
  commits the output; nothing checks freshness.

## Update 2026-12-11: scenes, scroll-linked motion and minimal copy

Requested by a workspace member on the landing redesign branch (PR #4070); it
reverses three points above and has not been separately confirmed by the owner.

- **Scroll-linked motion is allowed again**, within the effects budget: only
  transforms, opacity and clip paths, arrived state as the stylesheet default,
  no pin without script, none under reduced motion or on small screens. The
  earlier ban existed because the scripted demos scrubbed content and patched
  scrolling page-wide; these scenes change no content and never move the
  document except on a legend click.
- **The hero and the stage are one scene.** The headline sits above the
  screenshot, and three copies of the ASCII mark share one canvas behind the
  window. Scrolling grows the window to the screen and pans a camera across the
  same screenshot. The stage is still a captured picture, never a replica.
- **Sections carry a title and at most one docs link.** Eyebrows, the hero
  badge and lead, body paragraphs, feature bullet lists, the team tier buttons
  and the traffic-light dots on panels were removed, along with their copy in
  all eight locales. The marquee of phones became a row that fans out on scroll.

## Verification

- `test:static` scrolls to the stage on `/` and `/zh`, waits for the visible
  image to decode, and fails when another locale's screenshot or both themes were
  fetched. It also fails when a prerendered page links a stylesheet missing from
  the client build. `app-boundary.test.mjs` pins the rejected imports.
  `finalize-prerender-html.test.mjs` pins landing detection and the inlined
  first-paint sheet.
- The story `product-landing-showcase--workspace` renders in Storybook for every
  locale in the toolbar; the captured images were reviewed for `zh` and spot
  checked for other locales.
- Not measured: GPU utilisation or frame time on real integrated GPUs, and the
  ASCII canvas cost on low-end phones.
