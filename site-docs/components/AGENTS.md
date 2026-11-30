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
  is the CSS dot silhouette `.ascii-jellyfish__dots`. Keep the canvas within the
  visual-system budget in `site-docs/AGENTS.md`: glow is baked into the glyph
  atlas once, never drawn with per-frame shadows or filters.
- Hover glow is opt-in with `data-glow`; `home-experience.tsx` owns the single
  delegated pointer listener. Elements whose CSS motion should run only on screen
  carry `data-inview` and must be present when the experience mounts.
- `home-experience.tsx` mounts `landing-app-preview.tsx` through `lazy()` behind a
  one-shot `armed` latch (stage approaching the viewport, or a long post-load idle),
  so first paint never downloads the replica chunk.
- The power section's usage and PR frames load lazily on approach, follow the page
  theme, and keep native scrolling with default scroll chaining. They do not
  auto-rotate ranges or follow document scroll. The usage preview defines the
  complete `--chart-1` through `--chart-5` grayscale ramp in `.home-power__demo`;
  otherwise heatmap cells or later donut segments resolve to transparent. Its
  narrow 7-day matrix keeps dot height coupled to the constrained width so the
  24-column layout cannot stretch circles into capsules.
- Provider marks and the ACP matrix come from `landing-agents.generated.ts`
  (`pnpm --filter @lody/site-docs generate:landing-agents`).

## Product replica

- The stage is `landing-app-preview.tsx` (visitor-driven state, canned agent
  responses on keyed timers) over the replica in `landing-replica/`; demo copy and
  conversations live in `landing-preview-data.ts`. The replica copies the app's
  markup and classes but never imports the app (see `site-docs/AGENTS.md`). Model
  only states the stage can reach, and keep the recorded shapes in
  [landing and marketing internals](../../.agents/docs/site-landing-and-marketing.md).
  The right panel starts closed for every session.
- A desktop/mobile switch picks the 1120×760 desktop shell or the phone; narrow
  viewports start on the phone. Both are scaled into `.home-stage__viewport`
  (a size container) and never above scale 1.
- Replica components wire a control only when the host passes a handler, and mark
  it `data-interactive`. The stage marks every other button and field
  `data-inert-control` at runtime (no pointer events, out of tab order); keep that
  pass when adding controls so unmodelled menus, tabs or settings cannot imply
  behaviour or break the layout. Session rows without a modelled conversation are
  not selectable.
- Do not patch global prototypes (`scrollIntoView`, `focus`) or synthesize pointer
  events to drive the replica; state changes go through the host's handlers.
- `test:static` waits for `.home-stage__frame textarea` on `/` and `/zh`.
- Replica tokens are the `.lody-app-preview` scope in `app/global.css`; the
  marketing pages pull its accents to neutral grays under `.home` and
  `.marketing-shell`. Add a token there when copied app classes need one instead
  of reaching for app CSS. The replica's frosted chrome renders without
  backdrop blur on the stage.
