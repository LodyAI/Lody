# site-docs landing and marketing internals

Background for the public site's landing and marketing surfaces: the numbers,
histories, and current-shape records that would otherwise crowd out the rules.
The rules themselves stay in [`site-docs/AGENTS.md`](../../site-docs/AGENTS.md)
and [`site-docs/components/AGENTS.md`](../../site-docs/components/AGENTS.md);
file-by-file ownership is in [`site-docs/README.md`](../../site-docs/README.md).
Capture settings and visual checks live in `site-docs/context/landing-demos.md`.

## Marketing shell palette

`marketing-shell` is a deep-ocean field for pricing, download and changelog:
ice ink, restrained aqua, seamless nav. Surfaces share one atmosphere hue
(~208 navy-teal) through the `--mkt-panel-*` frosted panels. Light mode is
shallow water with dark ink; dark mode is abyss with
ice ink.

## Ambient field cost and pacing

`components/marketing-atmosphere.tsx` samples at up to 15Hz into two
full-drawing-buffer textures and blends cached endpoints on display frames, at
most 60 per second; a frame identical to the one on screen is not redrawn.
Every presented frame also makes the compositor re-blur the frosted
`--mkt-panel-*` panels over the canvas, which is why presentation is capped.

The field is an expensive pass: four `warped()` calls per pixel at about 100
`sin()` each. Two of them are the forward-difference taps feeding `ridge`, one
ridge step (0.016 field units, about 27px on a 1620px buffer) to the right and
above. They look redundant but carry the filigree, so they are never replaced
by a cheaper difference. Temporal samples instead split the field
(`marketing-atmosphere-shaders.ts`): pass one stores `n` and `n2` as 16-bit
fixed point in an RGBA8 target that extends one ridge step past the right and
top edges, and pass two reads the taps as exact neighbour texels. The step is
rounded to whole buffer pixels (under 2% change on desktop-sized canvases). On
SwiftShader at 960×540 the split sample is about 1.8× cheaper than the single
pass, and differs from it by at most 2/255 per channel (mean under 0.07/255).
The single-pass program remains for still frames when the split target cannot
be allocated.

Sample pacing keeps the field near 20% of GPU time. It uses a GPU timer query
where the browser exposes one (`EXT_disjoint_timer_query_webgl2` on WebGL2, the
WebGL1 extension otherwise). Without a timer, a WebGL2 fence measures the sample;
because fence status reaches script frames after the GPU finishes, the sampler
subtracts the latency of a reference fence placed after a cheap present frame.
A sample that takes 25ms or more drops presentation to 30fps. The floor was
12ms while no browser exposed the timer the old code read; once timers worked,
12ms fired on an M2 Max at dpr 2 and halved its blend rate (~38fps measured). Software
rasterisers (SwiftShader, llvmpipe) get one still frame, as reduced motion does:
an animated full-screen sample costs them seconds of every CPU core.

## Homepage rendering

The homepage prioritizes a desktop or phone screenshot in the static HTML.
Wide layouts layer a small native iOS screenshot over the desktop. Narrow
screens show the native conversation alone. The hero stays level under
touch, hover and scrolling. Inlined CSS selects the visible theme before
hydration. The machine picker uses transparent Storybook captures with
sample data in both themes. A parent chat dispatches three
sub-conversations to Codex, Claude Code and DeepSeek Harness on separate
machines, flags a Windows startup regression and marks them settled.
The scrollable feature list starts with Inbox, GenUI and Automation and
works without JavaScript. The team section pairs screenshots of a shared
conversation with a localized Browser preview of a teammate annotating a chart.
Three inline diagrams show worktrees, roles and PR checks.
The closing download links
lead to the platform downloads and plan comparison. Each tool links to
a lazy-loaded product screenshot. After hydration, the arrows page through the
list and the links open a native dialog with keyboard navigation.

The hero and closing section reuse a compressed first frame. After load and
idle, the hero can run `landing-light.ts` at up to 30 fps. The stationary
grain sits on a separate CSS layer. The renderer pauses offscreen and in
background tabs. Reduced motion, data saving and WebGL failure all keep the
poster. The shared marketing field above stays inactive here.

The previous homepage used a full-screen three.js point cloud, a terrain worker
and scripted previews after the hero. Deferring those imports reduced contention
for the first paint but still meant transferring a second renderer before the
visitor could see the product. The machine picker and cross-platform report
load their shared glass renderer on viewport entry. The picker draws once
per size and theme. The report pauses offscreen, plays once and offers
replay. A mouse can lift the near edge of either panel. CSS preserves both
surfaces without scripting, with reduced motion or data saving, or on WebGL
failure.
The [capture guide](../../site-docs/context/landing-demos.md) covers refreshing
the images when the product changes.

Route metadata is part of the initial client graph. Loading the MDX registry
there also downloads code highlighting, docs previews and unrelated content.
Article loaders fetch those modules only for matching routes. The docs layout
and the selected article both finish loading before hydration so direct links
to a heading retain a scroll target. Search loads on first use.

## Why pricing carries no clock

Prerendered Plus HTML displays standard list pricing: $8 per seat per month
billed yearly ($96 per year), or $10 billed monthly. The former permanent
early-bird campaign has ended. Time-bound promotional campaigns are fetched on
the client from the read-only `/api/billing/public-promo` endpoint after mount
(and after first-paint idle on the landing banner), keeping SSR/hydration
deterministic and expiring immediately at the server-authoritative `endsAt`; see
[promotional campaign display](../notes/implemented/feature/2026-11-26-promo-campaign-display.md).

## Why the landing stopped rendering app components

The stage used to import the real app components through an `@/*` alias, with
Vite aliases swapping app-only modules for shims and a hand-written declaration
file as TypeScript's only view of them. App changes kept breaking it: a stale
declaration once hid a `DesktopSessionDetailLayout` API change (the top bar and
right panel vanished with typecheck green), and a composer hook that needed an
authenticated Convex provider blanked the whole stage (#937). The replica
removed the alias, shims, declarations, and dependencies; `scripts/app-boundary.mjs`
keeps them out. See the
[standalone replica note](../notes/implemented/architecture/2026-09-24-landing-standalone-product-replica.md).

## Verifying the screenshot

The screenshot is independent of React startup. The static browser suite
opens the homepage without JavaScript on desktop and mobile, checks that the
image actually loaded, and verifies that its first portion is inside the
viewport. Documentation examples use pure `@lody/views` inside
`SiteViewsPreviewScope` alongside the remaining replica primitives.
