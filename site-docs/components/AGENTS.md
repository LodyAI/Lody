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
  nav, promo strip, footer) around `home-experience.tsx`. Page order: hero → product
  stage → subscriptions (provider cards + the static ACP logo matrix from
  `landing-agent-banner.tsx`) → agent orchestration (ASCII session tree) → CLI
  terminal → team / power demos → mobile and Dynamic Island (real device media
  only) → closing CTA. Sections share `landing-section-head.tsx`; styles live in
  `app/home.css`. The page is ordinary document flow with free scroll: no hero
  spring, scroll-snap, or scroll-driven scrubbing.
- The hero art is `ascii-jellyfish.tsx` inside `OptionalEnhancement`. It starts
  after load + idle, so the hero H1 stays the LCP element, and its static fallback
  is the CSS dot silhouette `.ascii-jellyfish__dots`. Both draw the logo's shape
  from `public/landing/lody-mark-mask.png`, the transparent colour logo (alpha =
  shape, luminance = glyph density). The mark rests dimmed and the pointer
  brightens nearby glyphs into the baked glow row; it stays monochrome, never the
  logo's colours. Keep the canvas
  within the visual-system budget in `site-docs/AGENTS.md`: glow is baked into the
  glyph atlas once, never drawn with per-frame shadows or filters.
- Hover glow is opt-in with `data-glow`; `home-experience.tsx` owns the single
  delegated pointer listener. Elements whose CSS motion should run only on screen
  carry `data-inview` and must be present when the experience mounts.
- The power section's usage and PR frames load lazily on approach, follow the page
  theme, and keep native scrolling with default scroll chaining. They do not
  auto-rotate ranges or follow document scroll. The usage preview defines the
  complete `--chart-1` through `--chart-5` grayscale ramp in `.home-power__demo`;
  otherwise heatmap cells or later donut segments resolve to transparent. Its
  narrow 7-day matrix keeps dot height coupled to the constrained width so the
  24-column layout cannot stretch circles into capsules.
- Provider marks and the ACP matrix come from `landing-agents.generated.ts`
  (`pnpm --filter @lody/site-docs generate:landing-agents`).

## Product stage

- The stage is a screenshot, not a replica: `home-experience.tsx` renders one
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
