# site-docs/app

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and `site-docs/AGENTS.md` also apply.

- `app/` is CSS-only. Do not add route logic here; framework boundary files live under
  `src/` (see [`../src/AGENTS.md`](../src/AGENTS.md)).
- The site-frame class supplies the homepage palette and typography. Subpages
  use marketing-shell.css for their header light, surfaces and reading
  widths. Keep touch backdrop blur limited to the closed navigation bar.
- reading-theme.css maps the shared palette onto Fumadocs. Keep the desktop
  sidebar and table of contents below the site navigation. On mobile, search,
  the drawer and the section picker share a row. Test anchor offsets in both.
- `landing-first-paint.css` owns the homepage theme, navigation overrides, hero,
  responsive picture and download links. `landing-home.css` covers the story,
  promo strip, closing section and landing footer. Pricing uses `pricing.css`.
- `finalize-prerender-html.mjs` inlines both landing sheets and `site-nav.css`
  in the same order as `global.css`. Keep them self-contained, system-font-only
  and dark by default, including before the deferred bundle applies.
  Motion must leave all content visible without scroll timelines or scripting.
