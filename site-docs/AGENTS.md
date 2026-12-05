# Repository Guidelines

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Scoped rules live in `app/`, `components/`, `content/`, `lib/`, `public/`,
`scripts/`, and `src/` — each has its own `AGENTS.md` and is read alongside this
file. The directory map, component responsibilities, and the landing visual
tuning shortcut are in [`README.md`](README.md).

## Invariants

- `site-docs/` is the current TanStack Start + Vite + Fumadocs public site. It
  owns the marketing landing, docs, blog, changelog, pricing, download, and
  legal/support pages. The dev server runs on port 3002. There is no second
  legacy site tree.
- Content SSOT for docs/blog/changelog/legal is `content/**`. Edit those MDX
  files directly. Public document images and compatibility files are tracked in
  `public/_docs-assets/` and `public/.well-known/`.
- Ordinary site HTTPS navigation (marketing, docs, auth, invite, share, and recovery)
  must remain in the browser. The global head owns an app-id-only iOS Smart App Banner;
  never add an `app-argument`. `public/.well-known/apple-app-site-association` grants
  recovery `webcredentials` and strictly conversation-scoped mobile `applinks`
  (`/<workspaceSlug>/sessions/<sessionId>` only, excluding reserved prefixes);
  `public/.well-known/assetlinks.json` authorizes `ai.lody.android` for the same
  conversation-only App Links.

## Marketing shell (pricing / download / changelog)

- These pages use `marketing-shell`: ice ink, restrained aqua, **seamless nav**
  (gradient fade — no frosted bar / hard divider), `--mkt-panel-*` frosted panels on the
  shared ~208 navy-teal atmosphere hue. Light and dark are both supported.
- Ambient field: `components/marketing-atmosphere.tsx` (GLSL in
  `marketing-atmosphere-shaders.ts`) — one fixed full-screen WebGL field with `uTheme`
  (tracks `html.dark`), mid-density caustics, dpr≤1.5, paused on hidden tab; reduced
  motion and software rasterisers get one still frame; CSS gradient fallback until
  ready. Texture allocation failure must retain the direct 30fps renderer. Do not fold
  the two gradient taps feeding `ridge` into a cheaper finite difference — they carry
  the filigree; the split sampler reads them as exact neighbour texels of the full
  `warped()` field. Do not lower temporal texture resolution or shader quality as a
  performance shortcut.
- The field is **hosted once** via `MarketingAtmosphereHost` in `site-root-provider`
  (price / download / changelog share one GL context; off-route pauses without teardown).
- Pricing content lives in `components/pricing-page.tsx` + `app/pricing.css` (Vue-ported table +
  plans + FAQ). Prerendered HTML keeps standard list pricing (`$8`/seat/mo (`$96`/yr),
  monthly `$10`) so static HTML never depends on a build clock; after mount,
  `usePublicPromo` optionally overlays active first-period campaigns from
  `VITE_PUBLIC_PROMO_URL` / `VITE_CONVEX_SITE_URL` (`/api/billing/public-promo`) on `/price`
  and in the narrow strip below `SiteNav` on the landing page, expiring immediately at
  the server-authoritative `endsAt`. Billing toggle animates via `@number-flow/react`
  (digit odometer) and the billing note swap.
- Marketing pages (landing/pricing/changelog/download) must stay on `--landing-*` /
  `--mkt-*` and reference no `fd-` token — check that before moving a component between
  marketing and reading (blog/docs) surfaces.
- Nightly uses standalone `/download/nightly` pages and recolors the shared atmosphere.

## Content pipeline and build

- Content is Fumadocs MDX; `fumadocs-mdx` generates `.source/`. Content-tree rules
  live in [`content/AGENTS.md`](content/AGENTS.md) and generator ownership in
  [`scripts/AGENTS.md`](scripts/AGENTS.md).
- The deployed site has no runtime server, so every content `createServerFn`
  must use `staticFunctionMiddleware`; client navigation reads the prerendered
  `__tsr/staticServerFnCache` output instead of calling a server endpoint.
- Root `public/robots.txt` is owned here; the App build must not overwrite
  public-site SEO files.
- `prebuild` runs `scripts/clean-output.mjs` before content generation. Keep this:
  stale Next/static prerender files in `out/` can create Vite preview redirect
  loops during TanStack prerender. Downstream deployments that immediately run
  `build` may set `LODY_SKIP_SITE_DOCS_POSTINSTALL=1` to avoid generating the same
  content during install; never use the switch unless a later build/generate step
  is guaranteed.
- `vite.config.ts` is the build integration point. Keep TanStack Start, Fumadocs
  MDX, Tailwind, React, and the `@site` alias there. `build.modulePreload`
  filters HTML hosts only; JS hosts keep extracted route CSS so client nav to
  `/price` or legal is not unstyled. `finalize-prerender-html.mjs` strips leftover
  HTML preloads and inlines first-paint CSS on landing so the H1 is not waiting
  on the shared `index-*.css` parse. Docs keep that sheet render-blocking.
  The deployable static build output is `site-docs/out/client`; do not publish the
  SSR server bundle.
- `src/routeTree.gen.ts`, `public/sitemap.xml`, `public/sitemap-*.xml`, `public/docs-search.json`, `public/llms.txt`,
  `public/llms-full.txt`, `public/rss.xml`, `public/rss-*.xml`,
  `lib/blog-reading-time.generated.ts`, and `lib/docs-faq.generated.ts` are
  generated and ignored. `pretypecheck` runs `tsr generate`; `generate` writes
  the SEO files. Do not edit or format the generated route tree or generated
  public SEO files.

## SEO and routing contracts

- Public copy and metadata must be present in static HTML. `src/client.tsx`
  prepares matched routes and MDX before hydrating; failed preparation retains
  the document. Optional landing effects must contain their rendering errors.
  See [static content Spec](../specs/public-site-static-content.md).

- SEO lives in `lib/metadata.ts` and TanStack route `head()` functions. Docs,
  blog, changelog, and pricing `head()` titles go through `brandTitle` so they
  get `| Lody`; landing/download titles already include the brand and must not be
  double-suffixed. Visible `DocsTitle` stays unbranded.
- Canonical page URLs should match Cloudflare Pages' directory form (`/`, `/<locale>/`,
  `/docs/.../`, `/<locale>/docs/.../`); file URLs keep their extension. `/home` and
  `/<locale>/home` are compatibility routes that stay `noindex,follow`, omit
  `canonical`/`og:url`/`hreflang`/JSON-LD, and receive no internal links. Per-release
  `/(<locale>/)?changelog/<slug>/` detail pages and `/(<locale>/)?download/nightly/`
  stay prerendered and user-accessible, but remain `noindex,follow` (omitting
  `canonical`/`og:url`/`hreflang`/JSON-LD) and excluded from sitemaps so crawl budget
  stays on indexable landing, docs, blog, pricing, download, and `/changelog/` index pages.
- Unmatched URLs must not SPA-fallback to the homepage: prerender `/404` to
  `out/client/404.html` (Cloudflare Pages serves that file with HTTP 404). The 404
  document is `noindex,follow` and must not canonicalize to `/`. Do not add a Vite
  `configurePreviewServer` 404 interceptor — TanStack prerender uses that
  preview server to fetch pages that do not exist on disk yet. Use
  `pnpm --filter @lody/site-docs preview:static` to emulate the static host.
- Docs pages that have a localized MDX FAQ heading (`## FAQ`, `## 常见问题`, `## 常見問題`,
  `## よくある質問`, `## 자주 묻는 질문`, `## Preguntas frecuentes`, `## Questions fréquentes`,
  `## Часто задаваемые вопросы`) emit FAQPage JSON-LD through `pageHead` (`lib/docs-faq.ts`);
  do not duplicate that FAQ copy in a second catalog.

## Product replica boundary

- The landing's product demo is a site-owned, display-only replica in
  `components/landing-replica/`: components take demo data as props and never
  import the app (`@/*`, `@lody/components`, `@lody/shared`, `@lody/ui`), jotai, i18next,
  Convex, platform ports, or workers. `scripts/app-boundary.mjs` (in `test`)
  enforces it. To follow an app change, copy its markup into the replica; app
  refactors no longer reach the landing on their own. Rationale:
  [standalone replica note](../.agents/notes/implemented/architecture/2026-09-24-landing-standalone-product-replica.md).
- Keep `next-themes` as a direct dependency (fumadocs re-exports `useTheme`
  from it; bare transitive resolution fails under pnpm).
- Docs pages follow the same boundary for previews in `components/docs-replica/`:
  display-only, synthetic mock data plus the page locale, no app or network
  imports, and fully rendered in the prerendered HTML. Register the component in
  `components/mdx.tsx`; rationale:
  [docs preview note](../.agents/notes/implemented/feature/2026-10-06-docs-embedded-product-previews.md).

## Domain association policy

`public/.well-known/apple-app-site-association` (relative to `site-docs`) carries
`webcredentials.apps` for recovery passkeys plus `applinks` for
`YTRMX32C99.ai.lody.mobile` scoped strictly to conversation session URLs
(`/<workspaceSlug>/sessions/<sessionId>`), excluding reserved landing, locale, auth,
and `/recovery` prefixes. Never add `appclips` or broad site-wide `applinks`.
`public/.well-known/assetlinks.json` authorizes `ai.lody.android` with its release
signing SHA-256 certificate fingerprint(s) for conversation-only Android App Links;
never commit debug or placeholder fingerprints.
