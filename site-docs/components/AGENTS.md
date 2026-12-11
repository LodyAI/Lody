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
  hero (centred two-line title + download & GitHub actions, no badge or lead, over
  the product stage: the only desktop screenshot in a tonal sea panel with three
  short labels) → native iOS & Android
  (interactive iOS App Store / Android Google Play QR dock + pauseable scrolling
  banner of localized light/dark native Simulator captures for Dynamic Island,
  Live Activity, Chats, Conversation, and Daily Notes framed in
  `iphone-17-pro-silver.webp`) → community voices wall (3-column
  counter-drifting vertical slow-scroll X/Discord/GitHub wall in
  `landing-community-section.tsx` + `landing-community-data.ts`, with hover/focus
  pause, global pause toggle, reduced-motion static grid, and mobile swipe strip)
  → full native multi-agent harnesses + open ACP
  matrix (interactive 10-harness built-in inspector backed by
  `landing-agents-data.ts` + deduplicated open ACP `landing-agent-banner.tsx`) →
  local-first real-time sync engine (`landing-remote-section.tsx` with an
  interactive multi-device encrypted sync constellation SVG showing unlimited
  device reach, E2EE in transit, and a `.home-cli` daemon command for
  `landing_cli` copy attribution) → Daily Notes / Today (interactive Today outliner replica in
  `landing-today-replica.tsx` with fold, zoom breadcrumbs, live `@session`
  status menus, teammate streams, and `@` picker) → Agent Team (interactive
  single-pane `@Role` chat replica in `landing-roles-replica.tsx` with
  inspectable `@Role` popover cards, collapsible child sessions, scenario
  switch, and `@` follow-up composer) → human teammate collaboration
  (interactive workspace sharing panel in `landing-team-replica.tsx` with
  locale-matched portrait avatars under `public/landing/avatars/`, live chat
  access controls, machine/project sharing toggles, and member directory +
  Today `@teammate` mentions, synced with 3 clickable tiers) → End-to-End
  Encryption (Keychain & signed ledger UI slice) → closing CTA with the real
  macOS app icon (`/icon-mac.png`). Sections share
  `landing-section-head.tsx` (title, one-sentence body, docs link; no eyebrow) and
  carry no feature lists beside their product slice: the slice shows the concept.
  Styles live in `app/home.css`. The page is ordinary document flow with free
  scroll: no hero spring or scroll-snap; the only scroll-linked motion is the CSS
  scroll-timeline set described in `site-docs/AGENTS.md`.
- The hero art is three `ascii-jellyfish.tsx` instances, each inside
  `OptionalEnhancement`, layered under the stage window: the centre bell rises above
  the window's top edge and two tilted, non-interactive marks trail tentacles out of
  its sides. They start after load + idle, so the hero H1 stays the LCP element,
  and their static fallback is the CSS dot silhouette `.ascii-jellyfish__dots`. Both draw the logo's shape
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

- The stage is a screenshot, not a replica: `home-experience.tsx` renders, inside the
  hero, one
  `<picture>` per theme from `lib/landing-showcase.ts` (AVIF with WebP fallback,
  1200 and 2400 px wide) for the page locale only. Both images are
  `loading="lazy"`, and CSS hides the other theme's picture, so a visitor fetches
  one image for their locale and theme. The hiding rule is repeated in
  `app/landing-first-paint.css`: the shared sheet is deferred on the landing, and
  without the inlined rule the browser fetches both themes. Never add a
  hand-written product UI here again; it drifted from the app.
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
