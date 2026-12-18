# site-docs landing and marketing internals

Background for the public site's landing and marketing surfaces: the numbers,
histories, and current-shape records that would otherwise crowd out the rules.
The rules themselves stay in [`site-docs/AGENTS.md`](../../site-docs/AGENTS.md)
and [`site-docs/components/AGENTS.md`](../../site-docs/components/AGENTS.md);
file-by-file ownership is in [`site-docs/README.md`](../../site-docs/README.md).
Capture settings and visual checks live in `site-docs/context/landing-demos.md`.

## Shared appearance and rendering cost

SitePage reuses the homepage navigation and footer. Docs and Blog skip the
water header and its preload in both themes. Release details and legal pages
use a shorter fade. Plan and platform cards use static glass highlights. On touch screens only the closed navigation bar uses backdrop blur.

The previous fixed water field sampled and blended textures even while a
visitor was reading. A long changelog also loaded every MDX article and its
illustrations. The index now renders localized descriptions from frontmatter.
Earlier releases are grouped by month with native disclosures. Every release
has a normal link and only opening it loads the full article. The article
compiler adds dimensions and lazy loading to inline screenshots.

Subpages animate the water image and glint only when visible, once on touch
devices. While visible, the homepage loops the phone poster at the speed
set in the conversation. Devices reporting at most four logical processors or
4 GiB of memory skip the second reflection and subpage motion. At two or fewer
processors or 2 GiB or less the poster stays still. Reduced motion and data
saving disable all water animation.
To check for regressions, profile a fresh page on mobile with normal motion
settings, scroll to the end and check idle frames after scrolling stops.
Opening a subpage should never create a WebGL context.

## Homepage rendering

The homepage prioritizes a desktop or phone screenshot in the static HTML.
Wide layouts layer a small native iOS screenshot over the desktop. Narrow
screens show the native conversation alone. The hero stays level under
touch, hover and scrolling. Inlined CSS selects the visible theme before
hydration. The machine picker uses transparent Storybook captures with
sample data in both themes. A parent chat dispatches three
sub-conversations to Codex, Claude Code and DeepSeek Harness on separate
machines, flags a Windows startup regression and marks them settled.
The mobile section continues the Windows example in a native iOS capture.
The feature list starts with MCP integrations,
GitHub and GitLab repositories, then team usage. GenUI comes last. Native
radio controls switch between screenshots, diagrams and video posters even
before hydration. GenUI and team usage loop silently when selected and
visible. Opening the dialog replaces inline playback with a full player
with controls. Community quotes appear only for locales that
have attributed quotes with source links in `landing.tsx`.
The closing download links lead to platform downloads and plan comparison.

On capable desktops the hero loads one WebGL canvas after load and idle.
`landing-light.ts` builds a repeating slope texture once and filters fine
reflections at the canvas resolution. The renderer follows the GenUI controls,
targets 30 fps and pauses when both views are offscreen or the tab is hidden.
Keep the compressed first frame in sync with the shader. Reduced motion, data
saving and constrained hardware keep it still. Only the top of the page has
a water surface. The feature sections keep a solid background. Static CSS
gradients shine up from below the footer, with the same fine grain as the
header to soften color bands. The light needs no extra images or rendering
loop and stays behind the closing links in both themes.

The previous homepage used a full-screen three.js point cloud, a terrain worker
and scripted previews after the hero. Deferring those imports reduced contention
for the first paint but still meant transferring a second renderer before the
visitor could see the product. The machine picker and cross-platform report
load their shared glass renderer on viewport entry. The picker draws once
per size and theme. The report pauses offscreen and loops after three seconds
on the result. Skipping holds the result until manual replay. A mouse can lift
the near edge of either panel. CSS preserves both
surfaces without scripting, with reduced motion or data saving, or on WebGL
failure.
The [capture guide](../../site-docs/context/landing-demos.md) covers refreshing
the images when the product changes.

Route metadata is part of the initial client graph. Loading the MDX registry
there also downloads code highlighting, docs previews and unrelated content.
Article loaders fetch those modules only for matching routes. The docs layout
and the selected article both finish loading before hydration so direct links
to a heading retain a scroll target. Only documentation with preview tags
needs the product view library. Search fetches the current language index
on first use and normalizes it once.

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
