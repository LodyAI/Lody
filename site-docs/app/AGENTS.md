# site-docs/app

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and `site-docs/AGENTS.md` also apply.

- `app/` is CSS-only. Do not add route logic here; framework boundary files live under
  `src/` (see [`../src/AGENTS.md`](../src/AGENTS.md)).
- The site-frame class supplies the homepage palette and typography. Subpages
  use marketing-shell.css for their header light, surfaces and reading
  widths. Keep touch backdrop blur limited to the closed navigation bar.
- reading-theme.css maps the shared palette onto Fumadocs. Keep the desktop
  sidebar and table of contents below the site navigation. On mobile, search and
  the drawer share a row with the Docs link. Test anchor offsets in both.
- `landing-first-paint.css` owns the homepage theme, navigation overrides, hero,
  responsive picture and download links. `landing-home.css` covers the story,
  promo strip, closing section and landing footer. Pricing uses `pricing.css`.
- The HTML finalizer inlines the navigation, shared theme and each page's
  layout for landing and pricing in cascade order. Keep them self-contained,
  system-font-only and dark by default. Match the size of static and animated prices.
  Motion must leave all content visible without scroll timelines or scripting.
