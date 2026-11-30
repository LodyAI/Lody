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
- `home-experience.tsx` mounts `landing-stage/stage.tsx` through `lazy()` behind a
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

## Product stage

- The stage is `landing-stage/stage.tsx`: the app's current desktop shell rebuilt
  from site-owned display parts on `@lody/ui` primitives (`Menu`, `Popover`,
  `Avatar`, `Spinner`, `ThemeRoot`) and its StyleX tokens. Parts: `sidebar.tsx`
  (Status + team view: a custom section, Focus / open PRs / merged / settled /
  later groups, parent conversations with child sessions, owner avatars, the
  new-section and filter menus), `home.tsx` (the Check Landing HomeDashboard),
  `session.tsx` (parent/child tabs, the full "more" menu, the share popover, an
  Agent Role conversation, linked PRs) and `panel.tsx` (All Changes / PR tabs with
  a PR switcher and diffs, and the terminal dock whose "+" adds tabs).
- Scenario data lives in `landing-stage/scenario.ts` (English and Simplified
  Chinese; other locales use the English scenario). App chrome strings are copied
  from `locales/*.json` into `landing-stage/chrome-copy.ts` for all eight locales;
  re-copy them rather than writing new wording for app UI.
- Interaction is limited to navigation and disclosure: opening sessions, expanding
  parents, menus, the share and linked-PR popovers, panel tabs, PR switching and
  terminal tabs. Composers and everything else render statically. The stage is
  desktop-only; the phone view returns as a static screenshot.
- `ThemeRoot` follows the site's `.dark` class. StyleX props replace `className`,
  so never pass both on one element; append a site class to
  `stylex.props(...).className` when a part needs one (the diffs keep
  `lody-app-preview` for `landing-replica/changes.tsx`).
- The stage canvas is `.landing-desktop-demo-shell` (no less than 1120×760, scaled
  into `.home-stage__viewport`). `test:static` waits for `.home-stage__frame h2`
  on `/` and `/zh`.
- `landing-replica/` remains the docs previews' primitive set; replica tokens are
  the `.lody-app-preview` scope in `app/global.css`, neutralised under `.home` and
  `.marketing-shell`.
