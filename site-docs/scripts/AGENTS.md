# site-docs/scripts

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and `site-docs/AGENTS.md` also apply.

- `site-paths.mjs` enumerates prerender paths and source-file mappings for docs/blog/changelog
  and is the one path source. `generate-sitemap.mjs` writes the Sitemap Index `public/sitemap.xml`
  and per-locale `public/sitemap-<locale>.xml` files with content-derived `<lastmod>` dates from
  git history and MDX frontmatter (omitting `<lastmod>` when no reliable content date exists).
  `finalize-prerender-html.mjs` uses the same indexable paths to generate exact
  legacy `.html` redirects in `out/client/_redirects`. Avoid wildcards and App routes.
- generate-docs-search.mjs builds a search index per language and the combined
  docs-search.json for existing clients. Search is local. Load just the current
  language on first use.
- compress-article-images.mjs refreshes the checked-in size table and WebP
  derivatives of inline PNG images and blog covers using cwebp. Run it when changing source
  screenshots. The site build only consumes the table and images.
- `generate-llms.mjs` validates docs title/description frontmatter and generates root
  `public/llms.txt` + `public/llms-full.txt` from the sidebar-ordered English docs,
  then any remaining English MDX (including `compare/`) so crawler-only pages still
  appear when they are kept out of `meta.json`. `llms.txt` also includes a short
  Answers section from `llms-answers.mjs`; every answer link must resolve to a
  current English docs path on this tree — do not invent pages that are still draft.
- `generate-views-i18n.mjs` trims the locale keys used by `@lody/views` into
  `lib/views-i18n.generated.ts` for prerendered docs previews.
- `generate-docs-faq.mjs` extracts localized MDX FAQ sections across all 8 locales into
  `lib/docs-faq.generated.ts` for FAQPage JSON-LD.
- `generate-rss.mjs` writes `public/rss.xml` (en) and `public/rss-<locale>.xml` for each localized blog feed from the
  top-level team post frontmatter, skipping drafts and both guide directories.
  All feeds are linked from every blog
  `head()`.
- `clean-output.mjs` runs in `prebuild`, before content generation. Keep it: stale
  Next/static prerender files in `out/` can create Vite preview redirect loops during
  TanStack prerender.
- `finalize-404-html.mjs` runs after prerender and strips app hydration from
  `404.html` so a junk URL cannot boot the client router and blank the page.
- Vite and `finalize-prerender-html.mjs` share the HTML runtime allowlist in
  `../lib/module-preload.ts`. Keep route CSS in JS preload dependencies for
  client navigation. Landing and pricing may also preload the matched route
  alongside the runtime. On landing, start the visible hero image first.
- The finalizer inlines landing and pricing styles. Start shared CSS downloads
  and hydration after first contentful paint, immediately on deep links or early
  input. Keep the timeout fallback, native links and working static controls.
  Other pages keep shared and own styles blocking, including `legal-*.css` on
  legal pages. Defer only unrelated styles there.
- `capture-landing.mjs` captures the desktop, review and Today components from
  local Storybook. Use `--ios` with native simulator PNGs for both phone images.
  Keep both steps out of builds. See [the capture guide](../context/landing-demos.md).
- `generate:landing-agents` produces `components/landing-agents.generated.ts`
  for the logo row in Agent settings order.
- `app-boundary.mjs` (run by `test`) fails when site source imports the app (`@/*`,
  `@lody/components`, `@lody/shared`) or a build input points at `packages/components/src`.
  Landing screenshots and the docs replicas are site-owned. Keep this boundary intact.
