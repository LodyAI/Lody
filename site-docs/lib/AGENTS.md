# site-docs/lib

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and `site-docs/AGENTS.md` also apply.

- `docs.server.ts` is the server-only docs lookup layer for Fumadocs page
  metadata/tree/toc. Route files reach it through `src/docs-loader.ts`.
  Localized search titles in `docs-search-titles.server.ts` override only the
  page head. Keep the article H1 and sidebar label from MDX.
- `blog.server.ts` and `changelog.server.ts` are the server-only Fumadocs lookup
  layers for those collections. `blog.ts` and `changelog.ts` must stay browser-safe:
  types, formatting, and pure normalization helpers only.
- `source.ts` exposes generated docs content for server-only loaders. Do not import it
  from route components, shared page components, or browser-safe code.
- `site-url.mjs` owns canonical page URL normalization for metadata, generators,
  and navigation. Known page slugs may contain dots; never infer file semantics
  for a URL already identified as a page.
- `metadata.ts` creates canonical, alternate/hreflang, Open Graph, Twitter, robots, and
  article metadata records for TanStack `head()`.
- `docs.server.ts` reads `docs-faq.ts` at build time. Pass only the current
  article’s FAQPage JSON-LD to `pageHead`.
- `after-first-paint.ts` schedules post-`load` idle work including the optional
  homepage promotion. Keep the hero screenshot in the initial HTML.
- Keep `bindWaterControls` in `water-controls.ts` self-contained. The static build
  inlines it, and React reuses it without resetting the native controls.
- `module-preload.ts` is the HTML-only `modulepreload` allowlist. JS hosts keep
  extracted route CSS so client nav to `/price` or legal is not unstyled.
- `stable-downloads.ts` shares Stable desktop and Android `version.json` parsing,
  deduplicated short-lived client caches, and immutable-URL resolution between
  `download-page.tsx`, `landing-hero-download.tsx`, `landing-platform-download.ts`,
  and `landing.tsx`, keeping `Lody-latest-*` / `lody-android-latest.apk` as SSR
  and offline fallbacks while rejecting off-origin or traversal mappings.
- `nightly-downloads.ts` validates the complete Nightly installer manifest. The
  download page reads `VITE_NIGHTLY_UPDATE_URL` at build time and fetches its live
  manifest in the browser; missing/invalid metadata never falls back to Stable
  or guessed latest aliases. Keep installer links inside the configured HTTPS root.
  Fetch desktop `version.json` and Android `android-version.json` independently;
  each keeps its own version, availability and retry state. Show Android links only
  when its exact versioned filename appears in both `files` and `downloads`.
  Linux ARM64 is additive for older manifests; if either ARM64 installer is advertised,
  require both AppImage and deb in both manifest lists. Stable ARM64 links also wait
  for published download mappings.
  The Nightly display sequence is non-negative: accept `.0` at the start of a
  release cycle, while rejecting leading-zero counters. It is not a CI build number.
- `public-promo.ts` validates the optional read-only `/api/billing/public-promo`
  campaign snapshot, resolves credential-free HTTPS (or local dev) origins from
  `VITE_PUBLIC_PROMO_URL` / `VITE_CONVEX_SITE_URL`, and enforces server-clock-adjusted
  `[startsAt, endsAt)` boundaries before displaying promotional copy.
- `site-analytics.ts` owns EEA/UK/CH Consent Mode region rules, memory-only initial
  landing attribution, and `gtag` beacon conversion events (`download_installer`,
  `copy_install_command`, `open_web_app`, `book_founder_call`); never write cookies,
  localStorage, or raw query/clipboard strings from it.
- `blog-reading-time.generated.ts` and `docs-faq.generated.ts` are generated and
  ignored. Do not edit or format them.
