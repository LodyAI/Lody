# site-docs/components

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and `site-docs/AGENTS.md` also apply; the marketing-shell rules
for pricing / download / changelog live in `site-docs/AGENTS.md`.
File-by-file ownership and the visual checks are in
[`site-docs/README.md`](../README.md); palette detail, cost measurements, history,
and the product replica's recorded shape are in
[landing and marketing internals](../../.agents/docs/site-landing-and-marketing.md).
Screenshot notes live in
[context/landing-demos.md](../context/landing-demos.md).

## Links off this site

- `site-root-provider.tsx` uses `SiteAnchor` for Fumadocs links. Internal
  routes use the router with intent preloading. URLs in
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

- `landing.tsx` owns the homepage and its localized aliases. Keep the headline,
  platform links and workspace picture in prerendered HTML. Desktop and phone
  show the top of the App in the first viewport. Use a native picture source
  for portrait screens so a small phone does not fetch a desktop screenshot.
- Keep the hero level on load, hover and scroll. Pick the saved theme in
  first-paint CSS so only the visible picture loads initially. Warm both themes'
  gallery posters before the section comes into view on phones and at idle
  after load on desktop. Skip warming on data saver or 2G. Load the Memphis
  theme on the first tap on either closing jellyfish. Three taps on the same
  jellyfish toggle the theme after the glitch. Keep native screenshots,
  gallery links and the enlarged view in the same theme.
- Only the machine picker and parent session report tilt toward the mouse.
  Keep touch scrolling native and never request motion sensors. Render the
  complete report in HTML. Load the glass renderer on viewport entry. Draw
  the picker on demand. Loop the session animation after a three-second
  report hold. An explicit skip holds the report until replay.
  Keep the hero light idle-loaded. Pause animations offscreen and preserve a static view
  on failure, reduced motion or data saving. Load the jellyfish only near the
  closing section. Keep particles drifting between passes. Cap the touch jellyfish at 30 fps without changing resolution mid-pass and keep
  the closing glow independent of WebGL.
- The hero and closing section share `landing-hero-download.tsx` and
  `landing-platform-download.ts`. The unhydrated primary link opens the
  localized all-platform page. Keep one download action, with other platforms
  and Intel Mac as text links. Link to GitHub in the header and beside
  the hero download. Keep the Web App,
  X and Discord links in the footer, and the install command at `#connect`.
- Featured agent marks follow the order of `BUILTIN_OPTIONS` in the
  product's Agent settings. Change the selection in
  `scripts/generate-landing-agents.mjs`, then run
  `pnpm --filter @lody/site-docs generate:landing-agents`.

## Subpages

- SitePage owns navigation and the optional CSS light. Keep SiteFooter
  on the landing page only. Use
  water="none" on Docs and Blog to omit the light.
  Docs keeps Fumadocs search and navigation. Theme and locale live in SiteNav.
  Avoid a second set of controls in the sidebar and table of contents.
- Render the changelog index from metadata. Keep direct links and native
  disclosures for the archive. Never preload every release on the index.

## Article rendering

- Import the generated browser collection and MDX renderers inside
  `preloadArticle` in `article-content.tsx`. Route heads are eager. A top-level
  import makes the landing pay for the whole MDX registry and code highlighter.
  Preload the matching article and docs layout before hydration. A deferred
  heading can break direct fragment navigation. Only documents embedding
  preview tags should import docs-previews.ts. Preserve both variants when
  navigating between documents of the same language.
- `docs-replica/` uses pure `@lody/views` in `SiteViewsPreviewScope` and the
  remaining `landing-replica/` primitives with `.lody-app-preview` tokens from
  `app/global.css`. Keep previews independent of app runtime imports and real data.
