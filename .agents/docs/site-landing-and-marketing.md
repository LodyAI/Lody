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

`ascii-jellyfish.tsx` draws the Lody logo as glyphs on a 7×11 CSS-pixel grid. The
shape comes from `public/landing/lody-mark-mask.png`, the transparent colour app
logo (`apps/electron/build/icon-win-transparent.png`) trimmed, slightly blurred
and scaled to 140 px high: on layout it is drawn once at 2× into a coverage grid
(alpha × luminance normalised to 60–100%, so the logo's bright bands become
denser glyphs). A glyph atlas is built with a plain row and a glow row; the glow
uses `shadowBlur` only while the atlas is built. The mark rests dimmed so that,
near a fine pointer, brightened cells in the glow row read as light; they also
occasionally scramble. Each frame (about 14 per second) blits atlas cells for the
mark's bounding box plus sparse drifting particles; tentacle rows below 36% of the
mark sway by sampling the grid with an offset. The loop stops off screen, in
hidden tabs and under reduced motion (one still frame), and the atlas is rebuilt
when the theme class changes. The CSS dot fallback and the CTA mark use the same
file as a mask.

The hero stacks three instances under the stage window. The centre one is sized so
its bell clears the window's top edge; the side two are rotated by CSS and skip
pointer tracking, and every instance sizes its grid from `clientWidth` /
`clientHeight` so ancestor rotation or the scroll-timeline scale does not distort
it. Three loops at 14 fps blit only their masks' bounding boxes, and all stop off
screen.

The whole page, the mark included, stays monochrome. Three colour treatments
were tried and rejected by the owner: a site-wide teal accent (section numbers,
card hover glow), hover glyphs tinted with the logo's colour at each spot, and a
hover spotlight revealing the original logo in a dot screen.

## Why the product stage is a screenshot

The stage shows one image per locale and theme, captured from the app's
Storybook story `Product/Landing Showcase › Workspace`
(`packages/components/src/stories/LandingShowcase.stories.tsx`). The story
composes production components — the Status + team sidebar with Later and
Settled folded, Today pinned beside it with teammate and conversation mentions,
and a parent conversation that hands work to Engineer and Reviewer Agent Roles —
over localized synthetic data, so the picture is the app itself in every
locale. `pnpm --filter @lody/site-docs capture:showcase` writes AVIF and WebP at
1200 and 2400 px; each is roughly 40–140 KB. The page references only its own
locale's files, both themes are `loading="lazy"` and CSS (inlined in the
first-paint sheet) hides the inactive one, so a visitor downloads one image.
Because the stage is part of the first screen, Chromium fetches it right after
load even though it stays `loading="lazy"` (the attribute is what keeps the
inactive theme unfetched). See the
[monochrome landing note](../notes/implemented/feature/2026-11-30-monochrome-ascii-landing.md).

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

## Why the static check loads the stage image

The stage used to render inside an `OptionalEnhancement` boundary, so a crash
blanked it while every other check stayed green (see the
[bug-fix note](../notes/implemented/bug-fix/2026-09-24-landing-app-preview-mention-expansion.md)).
The screenshot cannot crash, but it can go missing or regress into eager
loading. `test:static` therefore scrolls to the stage on `/` and `/zh`, waits for
the visible image to decode, and fails if any other locale's screenshot or both
themes were fetched.
