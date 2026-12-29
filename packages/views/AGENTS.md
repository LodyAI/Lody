# `@lody/views`

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and [`packages/ui/AGENTS.md`](../ui/AGENTS.md) also apply.

Pure, props-driven Lody product views shared by `@lody/components` (Desktop, Web,
and Mobile containers) and `site-docs` (live docs and landing demos).

## Dependency and purity invariants

- Every exported view takes plain serializable ViewModel props and optional callbacks.
  Views never depend on Loro/Flock/Roost, Convex, Better Auth, Jotai, `@lody/platform`,
  `@lody/shared`, `@lody/components`, `@lody/e2ee-*`, `@lody/cloud-api`,
  `@lody/plugin-sdk`, `@tanstack/react-router`, `@capacitor/*`, `posthog-js`,
  `window.electronAPI`, or `locales/*.json`. `scripts/check-views-boundary.mjs`
  enforces this boundary.
- Styling uses `@lody/ui` primitives and StyleX (`@lody/ui/tokens/*.stylex`,
  `@lody/views/tokens/*.stylex`) only; no Tailwind utility scanning or global app CSS.
- Exports use explicit subpath entries in `package.json` with `"sideEffects": false`;
  never add a root barrel that pulls optional widget libraries (such as `recharts`)
  into unrelated consumers.
- Copy uses `react-i18next`'s `useTranslation()` as a pure consumer with sensible
  English `defaultValue` fallbacks and never calls `i18next.init()` or bundles
  `locales/*.json`. `scripts/check-i18n.mjs` validates all keys in `src/`.
- Views must render cleanly under SSR / static prerendering (`site-docs`): guard
  browser-only APIs (`window`, `ResizeObserver`, `requestAnimationFrame`).
