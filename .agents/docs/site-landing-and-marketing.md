# site-docs landing and marketing internals

Background for the public site's landing and marketing surfaces: the numbers,
histories, and current-shape records that would otherwise crowd out the rules.
The rules themselves stay in [`site-docs/AGENTS.md`](../../site-docs/AGENTS.md)
and [`site-docs/components/AGENTS.md`](../../site-docs/components/AGENTS.md);
file-by-file ownership is in [`site-docs/README.md`](../../site-docs/README.md).
Capture settings and visual checks live in `site-docs/context/landing-demos.md`.

## Shared appearance and rendering cost

SitePage reuses the homepage navigation, static water image and footer.
The background ends near the top of the page. Article pages use a shorter
fade to keep the text readable. Light and dark themes share this layout.
Large panels use tinted fills. Only the small navigation bar on capable
desktops can use backdrop blur.

The previous fixed water field sampled and blended textures even while a
visitor was reading. A long changelog also loaded every MDX article and its
illustrations. The index now renders localized descriptions from frontmatter.
Earlier releases are grouped by month with native disclosures. Every release
has a normal link and only opening it loads the full article. The article
compiler adds dimensions and lazy loading to inline screenshots.

The static version is the default on touch devices, with data saving enabled,
and on machines reporting at most four logical processors or 4 GiB of memory.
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
poster.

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
