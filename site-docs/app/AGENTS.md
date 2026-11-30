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
- `site-theme.css` owns the shared marketing primitives (fonts, dot grid, `[data-glow]`
  hover glow, footer, promo strip); `home.css` owns the landing; `marketing-shell.css`
  the pricing / download / changelog shell; `pricing.css` the pricing page. The
  marketing palette channels live in `global.css`.
- `landing-first-paint.css` is the inlined first-screen sheet (`finalize-prerender-html.mjs`).
  Keep it system-font-only and visually identical to the final nav and hero in
  `home.css` / `site-nav.css` / `site-theme.css`, including both themes' palette
  channels (light unthemed, `html.dark` for the default dark theme), the hero layout and
  type, buttons, link row and the ASCII dot silhouette. Deferred CSS must not
  restyle that chrome; only the hero's ASCII canvas may fade in later.
