# site-docs/components

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and `site-docs/AGENTS.md` also apply; the marketing-shell rules
for pricing / download / changelog live in `site-docs/AGENTS.md`.
File-by-file ownership and the visual-tuning shortcut are in
[`site-docs/README.md`](../README.md); palette detail, cost measurements, history,
and the product replica's recorded shape are in
[landing and marketing internals](../../.agents/docs/site-landing-and-marketing.md).

## Links off this site

- `site-root-provider.tsx` overrides the Fumadocs Tanstack `Link`: hrefs in
  `APP_OWNED_PATHS` (`/login`) stay plain anchors with `rel="nofollow"` (shared with
  `SiteAnchor`), because the client router owns no such route and crawlers should not
  follow auth entrypoints. Register new web-app paths in `lib/site-url.mjs` rather
  than patching one link.
- RouterLink `to` receives only a pathname; pass search and hash separately so
  `trailingSlash` cannot rewrite a fragment or query.

## Marketing landing

- Mobile public navigation uses native `details`/`summary`: opening the menu and
  following its links must work before hydration and with JavaScript disabled.
  React may enhance dismissal and scroll locking, not own basic disclosure.
- The landing (`/`, `/home`, `/<locale>/`, `/<locale>/home`) is `landing.tsx` (copy,
  nav, promo strip, 4-column sitemap footer) around `home-experience.tsx`. Page order:
  hero scene (`landing-hero-scene.tsx`: headline, download and GitHub actions, the
  only desktop screenshot in a plain window, three legend labels) → native iOS and
  Android (`landing-mobile-section.tsx`: five localized light/dark Simulator
  captures framed in `iphone-17-pro-silver.webp` plus the App Store / Google Play
  QR dock) → community voices wall (`landing-community-section.tsx` +
  `landing-community-data.ts`, with hover/focus pause, a pause toggle, a
  reduced-motion static grid and a mobile swipe strip) → built-in harness
  inspector and open ACP matrix (`landing-agents-section.tsx`,
  `landing-agent-banner.tsx`) → sync constellation with the `.home-cli` daemon
  command for `landing_cli` copy attribution (`landing-remote-section.tsx`) →
  Daily Notes replica (`landing-today-replica.tsx`) → Agent Role chat replica
  (`landing-roles-replica.tsx`) → teammate sharing replica
  (`landing-team-replica.tsx`, portraits under `public/landing/avatars/`) →
  end-to-end encryption slice → closing CTA with the real macOS app icon
  (`/icon-mac.png`). Styles live in `app/home.css`.
- Every section is a scene: one title, at most one docs link, and one visual.
  Do not add eyebrows, badges, body paragraphs or feature bullet lists back, and
  do not draw window chrome such as traffic-light dots on a visual. Sections use
  `LandingScene` and `LandingSectionHead` (`landing-scene.tsx`,
  `landing-section-head.tsx`).
- Scroll drives the scenes. `useScrollScenes` writes `--enter` and `--pass` on
  each on-screen `[data-scene]`, and the hero scene writes its own `--stage-*`
  values: the window grows from its resting size to the screen while the
  jellyfish sinks behind it, then the pinned window pans a camera across the
  three legend areas and pulls back. The stylesheet defaults are the arrived
  state, so no-script visitors, small screens and reduced motion get the same
  content in ordinary flow. Keep these effects on transforms, opacity and clip
  paths, and never add scroll-snap or change the document's scroll position
  except from a visitor's click on a legend label.
- The hero art is `ascii-jellyfish.tsx` inside `OptionalEnhancement`: one canvas
  holding three placed copies of the mark, a bell above the window's top edge and
  tentacles out of both sides, with every glyph behind the opaque window skipped.
  It starts after load + idle, and its static fallback is the CSS dot silhouettes
  `.ascii-jellyfish__dots`. Both draw the logo's shape
  from `public/landing/lody-mark-mask.png`, the transparent colour logo (alpha =
  shape, luminance = glyph density). The mark rests dimmed and the pointer
  brightens nearby glyphs into the baked glow row; it stays monochrome, never the
  logo's colours. Keep the canvas
  within the visual-system budget in `site-docs/AGENTS.md`: glow is baked into the
  glyph atlas once, never drawn with per-frame shadows or filters.
- Elements whose CSS motion (SVG stroke/pulse/orbit keyframes and terminal
  cursors) should run only on screen carry `data-inview` and must be present
  when the experience mounts. Do not add pointer-tracked radial hover glow on
  marketing cards or panels; rely on crisp border/surface hover states.
- Provider marks and the ACP matrix come from `landing-agents.generated.ts`
  (`node site-docs/scripts/generate-landing-agents.mjs`).

## Product stage

- The stage is a screenshot, not a replica: `landing-hero-scene.tsx` renders one
  `<picture>` per theme from `lib/landing-showcase.ts` (AVIF with WebP fallback,
  1200 and 2400 px wide) for the page locale only. Both images are
  `loading="lazy"`, and CSS hides the other theme's picture, so a visitor fetches
  one image for their locale and theme. The hiding rule is repeated in
  `app/landing-first-paint.css`: the shared sheet is deferred on the landing, and
  without the inlined rule the browser fetches both themes. The stage now sits in
  the first screen, so the hero and stage rules in `app/home.css` and
  `app/landing-first-paint.css` must stay identical. Never add a
  hand-written product UI here again; it drifted from the app. The immersive
  scene moves a camera over the same screenshot instead.
- The images in `public/landing/showcase/` are generated, not drawn: they come
  from the app Storybook story `Product/Landing Showcase › Workspace`
  (`packages/components/src/stories/LandingShowcase.stories.tsx`, production
  components with localized synthetic content). After an app UI change, start
  Storybook and run `pnpm --filter @lody/site-docs capture:showcase`; the story
  owns the scenario text for all eight locales.
- `test:static` checks on `/` and `/zh` that the stage image loads and that only
  that locale's screenshot, in one theme, was fetched.
- `landing-replica/` remains the docs previews' primitive set; replica tokens are
  the `.lody-app-preview` scope in `app/global.css`, neutralised under `.home` and
  `.marketing-shell`.
