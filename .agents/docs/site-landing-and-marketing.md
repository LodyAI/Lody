# site-docs landing and marketing internals

Background for the public site's landing and marketing surfaces: the numbers,
histories, and current-shape records that would otherwise crowd out the rules.
The rules themselves stay in [`site-docs/AGENTS.md`](../../site-docs/AGENTS.md)
and [`site-docs/components/AGENTS.md`](../../site-docs/components/AGENTS.md);
file-by-file ownership is in [`site-docs/README.md`](../../site-docs/README.md).

## Marketing palette and effects

Every marketing surface reads neutral `--landing-*` channels: a near-white ground
(98.6% lightness) with white and light-gray surfaces in light mode, and a 3.6%
ground with 5.6–10.5% surfaces in dark mode. Hierarchy comes from lightness steps,
hairline borders and ink weight rather than hue. "Light" is the only accent:
`--landing-glow` (white in dark, black in light at a lower strength) feeds
`[data-glow]` hover glows and button halos, and `--landing-dot` with
`--landing-dot-alpha` feeds the static dot grids. The product replica keeps its
status and diff colours but its accents are neutralised on marketing pages.

The page avoids continuous GPU work while a visitor reads. Dot grids are CSS
radial gradients under masks, so they paint once. Hover glow is a static radial
gradient that only moves its centre and fades its opacity. There is no
`backdrop-filter`, because a frosted surface over moving content re-blurs on every
presented frame; that cost, recorded in the
[archived shader note](../notes/archived/bug-fix/2026-10-15-site-shader-gpu-cost.md),
is why the previous atmosphere had to cap its presentation rate.

## The hero ASCII mark

`ascii-jellyfish.tsx` draws the Lody mark as glyphs on a 9×14 CSS-pixel grid. On
layout it rasterises the favicon path once at 2× into a coverage grid and builds a
glyph atlas with a plain row and a glow row; the glow uses `shadowBlur` only while
the atlas is built. Each frame (about 14 per second) blits atlas cells for the
mark's bounding box plus sparse drifting particles. Tentacle rows below 36% of the
mark sway sideways by sampling the coverage grid with an offset. Near a fine
pointer, cells brighten, switch to the glow row and occasionally scramble. The
loop stops off screen, in hidden tabs and under reduced motion (one still frame),
and the atlas is rebuilt when the theme class changes.

## Why the product stage starts late

`landing-app-preview.tsx` is a plain `lazy()` behind a one-shot latch that fires
when the stage approaches the viewport or after a long post-load idle. The hero
copy keeps first-paint bandwidth, and docs routes that share the route graph never
download the replica. Since the stage became a site-owned replica it no longer
pulls in the app's CRDT runtime, markdown renderer, or analytics module
(measurements in the
[standalone replica note](../notes/implemented/architecture/2026-09-24-landing-standalone-product-replica.md)).

## Why pricing carries no clock

Prerendered Plus HTML displays standard list pricing: $8 per seat per month
billed yearly ($96 per year), or $10 billed monthly. The former permanent
early-bird campaign has ended. Time-bound promotional campaigns are fetched on
the client from the read-only `/api/billing/public-promo` endpoint after mount
(and after first-paint idle on the landing banner), keeping SSR/hydration
deterministic and expiring immediately at the server-authoritative `endsAt`; see
[promotional campaign display](../notes/implemented/feature/2026-11-26-promo-campaign-display.md).

## Recorded shape of the product replica

`components/landing-replica/` copies the app's markup as it looked when the
replica was written (2026-09-24). It does not follow the app: when the app's
look changes enough that the landing misrepresents it, copy the new markup and
classes into the replica and compare screenshots. The record below is the shape
the replica reproduces, so a later change can tell drift from intent.

- ONE merged desktop top row (session tabs `h-11` plus a right-slot toolbar);
  no repo-title header row and no header PR badge.
- The info bar glued above the composer: repo, branch, PR, ±diff, actions, and
  the emerald Browser chip that appears once a dev server reports a preview.
- ONE right panel (Files / All Changes / conditional PR + Browser, plus a
  closeable diff tab) that starts closed; file and diff viewers live in it,
  never in a second pane. The diff itself is `@pierre/diffs` used directly.
  On the stage only All Changes, Browser and the diff tab switch the body.
- A composer with no bottom bar: machine → project → branch/worktree pill in the
  top row on the chat landing, run config + permission chips in the footer.
  Mobile keeps one run-config chip and a round send button.
- The mobile session is a floating frosted header over the conversation, glass
  chrome, no session tab bar, and the bottom info bar without the branch. The
  new-chat sheet stacks title, Machine, Type, composer, then agent + permission.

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

## Why the static check mounts the app preview

The app preview renders inside an `OptionalEnhancement` boundary, so a crash
blanks the product stage while the hero, copy, and every other check stay green.
`test:static` therefore waits for the stage composer
(`.home-stage__frame textarea`) on `/` and `/zh`. It was
added when an app composer hook crashed the stage (see the
[bug-fix note](../notes/implemented/bug-fix/2026-09-24-landing-app-preview-mention-expansion.md));
it still guards replica regressions.

## Why the stage is interactive

The stage used to play four auto-advancing scripted demos with a fake cursor, and
patched `scrollIntoView` and `focus` page-wide so those scripted clicks could not
scroll the landing. It now gives visitors the same flows to drive themselves.
Controls with no modelled outcome are made inert at runtime rather than removed,
so the replica keeps the app's look. See the
[monochrome landing note](../notes/implemented/feature/2026-11-30-monochrome-ascii-landing.md).
