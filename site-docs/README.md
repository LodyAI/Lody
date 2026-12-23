# site-docs

The public Lody site: TanStack Start + Vite + Fumadocs. It owns the marketing
landing, docs, blog, changelog, pricing, download, and legal/support pages, and
builds to `site-docs/out/client`. Binding rules live in
[`AGENTS.md`](AGENTS.md) and in each subdirectory's own `AGENTS.md`.

## Directory map

| Directory     | Owns                                                        | Rules                                          |
| ------------- | ----------------------------------------------------------- | ---------------------------------------------- |
| `app/`        | CSS only: reading theme, landing, pricing                   | [`app/AGENTS.md`](app/AGENTS.md)               |
| `components/` | Landing, marketing, and product-replica React components    | [`components/AGENTS.md`](components/AGENTS.md) |
| `content/`    | MDX SSOT for docs, blog, changelog, legal                   | [`content/AGENTS.md`](content/AGENTS.md)       |
| `context/`    | Homepage screenshot and scroll checks                       | —                                              |
| `lib/`        | Server-only content lookups, metadata, browser-safe helpers | [`lib/AGENTS.md`](lib/AGENTS.md)               |
| `public/`     | Static assets, `.well-known/`, generated SEO files          | [`public/AGENTS.md`](public/AGENTS.md)         |
| `scripts/`    | Path enumeration and SEO/content generators                 | [`scripts/AGENTS.md`](scripts/AGENTS.md)       |
| `src/`        | Router, file routes, page adapters                          | [`src/AGENTS.md`](src/AGENTS.md)               |

## Component responsibilities

- `components/landing.tsx` composes the hero, native and desktop screenshots,
  product workflows, feature list and shared navigation. Localized text
  lives in `components/landing-copy.ts`.
- `components/landing-ribbon.tsx` starts the optional homepage WebGL effect
  in `components/landing-light.ts` after load. CSS supplies the initial light.
- `components/landing-dispatch.ts` animates the prerendered session report
  when it comes into view. `components/landing-dispatch-glass.ts` draws the
  glass under both the machine picker and the localized session report.
- `components/promo-banner.tsx` and `components/use-public-promo.ts` — narrow
  dismissible promotional strip below the fixed landing nav and shared client fetch
  for `/api/billing/public-promo`.
- `components/landing-hero-download.tsx` renders a single download action in
  the hero and closing section. Unknown platforms open the localized download
  page. The hero also links to the same GitHub repository as the top navigation. The footer links to the Web App,
  X and Discord.
- `components/article-content.tsx` imports the browser MDX collections during
  article loading. `components/docs-page.tsx` renders the docs layout. The
  homepage loads neither the MDX registry nor the docs layout.
- `content/docs/` — public docs grouped by reader path; only parenthesized virtual
  groups move, so published URLs stay stable
  ([decision](../.agents/notes/implemented/feature/2026-10-01-docs-information-architecture.md)).
  `(reference)/(agents-and-extensions)/acp-feature-support` is a maintainer-checked capability snapshot, not
  runtime probing ([decision](../.agents/notes/implemented/feature/2026-10-06-docs-acp-feature-support.md)).
- `components/docs-replica/` — display-only previews embedded in docs pages. The
  original sidebar session list and home composer repo/branch pickers share the
  directory with the Feature List / reference previews for conversation diffs,
  files, mentions, commands, images, Browser preview, Agent/CLI runtime cards,
  goals, quota, usage, and notification chrome. They use pure `@lody/views`
  in `SiteViewsPreviewScope` alongside the remaining site-owned primitives.
  They accept synthetic data and a locale and never import the app runtime.
- components/site-page.tsx shares navigation across subpages. Only the landing page renders SiteFooter.
  Docs and Blog skip the header light. app/marketing-shell.css styles shared surfaces
  and typography. app/reading-theme.css adapts the Docs layout.
- components/changelog.tsx renders six recent summaries and a monthly archive
  of direct links. Release details and posts use the same reading width.
- `components/pricing-page.tsx` — pricing table, plans, and FAQ.

## Changing landing visuals

Edit `app/landing-first-paint.css` for the hero and `app/landing-home.css` for
the scroll sections. The static build inlines the same files so deferred styles
do not move the screenshot. Check both themes and both screenshot shapes with
the [capture and review guide](context/landing-demos.md). The
[marketing internals](../.agents/docs/site-landing-and-marketing.md) describe
when the optional hero and glass renderers load.

The mobile section shows direct store links on every device. Only desktop
layouts with a fine pointer and hover show the QR codes in `public/landing/`. When a store
URL changes in `components/landing-platform-download.ts`, regenerate the
matching `app-store.svg`, `app-store-cn.svg` or `google-play.svg` with
`qrcode` (version 5, correction M, four-module margin, dark #101419 on white).
The 135 px display size gives each module three pixels. Decode screenshots in
Chromium and WebKit and compare the results with the links, including `/zh/`.

## Updating screenshots and blog covers

Keep original images under `public/_docs-assets`. To add a responsive blog
cover, list its original path and dimensions in `scripts/blog-covers.json`.
After changing a cover or an inline PNG, run
`node scripts/compress-article-images.mjs` from site-docs with cwebp installed.
Review the generated WebP, size table and the article at mobile and desktop
widths. The MDX compiler adds dimensions and native lazy loading. The
compression tool is only needed to refresh the tracked assets.

## Local development

The shared head in `src/routes/__root.tsx` configures Google Analytics with
Consent Mode v2: `analytics_storage` defaults to `'denied'` for EEA/UK/CH
regions and `'granted'` elsewhere (all advertising storage stays `'denied'`),
with stored `'granted'` / `'denied'` decisions overriding defaults after
`window.load`. `CookieConsentBanner` auto-prompts only in European consent
regions (preferring an edge-set `lody-consent-region` cookie with `eea`,
`other`, or an ISO-2 country code, falling back to European IANA time zones).

The dev server runs on port 3002. Use
`pnpm --filter @lody/site-docs preview:static` to emulate the static host.

## Canonical page URLs

`lib/site-url.mjs` is shared by metadata, sitemap generation, and rendered links.
Known pages always use directory URLs, including dotted changelog versions.
`SiteAnchor` and the Fumadocs link adapter apply the same policy to navigation;
TanStack Router retains the trailing slash after hydration. Files, downloads,
app routes, and external destinations keep their own URL semantics.
The Fumadocs adapter passes the URL's pathname, parsed search, and fragment separately
to RouterLink; only the pathname may be affected by `trailingSlash`.

## Static content and client startup

Docs render one page-title H1. The title reuses the first depth-1 entry's
Fumadocs-generated TOC anchor because the MDX H1 itself is suppressed. This keeps
existing title links working even when frontmatter and body titles differ.

Every published URL is prerendered. `src/client.tsx` prepares the current router
and runs its loaders to populate browser MDX caches before calling React hydration.
`lib/prepare-hydration.ts` also observes Vite preload errors, since TanStack lazy
component preloads can swallow import failures. Failed preparation leaves the
original HTML and links intact. Optional landing effects use
`components/optional-enhancement.tsx` to isolate later render failures.

This protects direct visits with missing JavaScript; it does not guarantee recovery
from every error after successful hydration. The intended boundary is documented
in the [static content Spec](../specs/public-site-static-content.md).

### Browser verification of the production build

After installing dependencies (and building `acp-extension-core` if install scripts
were skipped), run:

```sh
pnpm --filter @lody/site-docs build
BROWSER_EXECUTABLE=/usr/bin/chromium pnpm --filter @lody/site-docs test:static
```

`BROWSER_EXECUTABLE` may point to any installed Chromium. Without it, install the
matching browser with `pnpm --filter @lody/site-docs exec playwright-core install chromium`.
The suite starts its own loopback static host and blocks all external requests.
It checks every published HTML page with JavaScript disabled, internal link targets,
404 behavior, actual desktop/mobile navigation, and route/article/static-data failure
recovery on real landing, blog, and Fumadocs pages. Healthy pages must also respond
to a theme change. `STATIC_TEST_PHASE=scan|faults|navigation|anchors` selects a focused phase;
the default runs all phases. JSON results and screenshots go to `out/static-verification`.

The mobile menu is a native disclosure so navigation remains usable when client
startup fails. React only adds dismissal and scroll locking.
