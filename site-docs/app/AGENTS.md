# site-docs/app

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and `site-docs/AGENTS.md` also apply.

- `app/` is CSS-only. Do not add route logic here; framework boundary files live under
  `src/` (see [`../src/AGENTS.md`](../src/AGENTS.md)).
- `reading-theme.css` owns the dark **reading** palette (`--ink-*`) shared by blog and
  docs, and is the single source of truth for both: `blog.css` maps the `--landing-*`
  tokens onto it and the same file remaps Fumadocs' `--color-fd-*`. It exists because
  the stock grounds (marketing `222 55% 9.6%`, Fumadocs ocean `220 60% 8%`) are too
  saturated for long-form reading. It also cancels the ocean preset's `.dark body` blue
  glow. Light mode intentionally keeps stock values.
- Marketing pages (landing/pricing/changelog/download) must stay on `--landing-*` /
  `--mkt-*` and reference no `fd-` token, which is what keeps the reading override off
  them — check that before moving a component between marketing and reading surfaces.
- `landing-first-paint.css` owns the homepage theme, navigation overrides, hero,
  responsive picture and download links. `landing-home.css` covers the story,
  promo strip, closing section and shared footer. Pricing uses `pricing.css`.
- `finalize-prerender-html.mjs` inlines both landing sheets and `site-nav.css`
  in the same order as `global.css`. Keep them self-contained, system-font-only
  and dark by default, including before the deferred bundle applies.
  Motion must leave all content visible without scroll timelines or scripting.
