# Landing product demo as a standalone replica

Status: implemented
Translation: current

[中文](2026-09-24-landing-standalone-product-replica.zh.md)

## Abstract

The site keeps product rendering independent of the app runtime. A missing
Convex provider once blanked the entire landing preview (#937). We replaced
direct imports with display-only replicas. The landing now shows responsive
screenshots so the product appears on first paint without waiting for scripted
playback. The docs still use the replica primitives. Both approaches require
manual updates when the product changes.

## Current boundary

The [homepage capture guide](../../../../site-docs/context/landing-demos.md)
describes the desktop and phone fixtures. The browser selects the main screenshot
before hydration. Wide screens also show a smaller phone in front. Native scrolling replaced the four scripted previews. The
measurements and alternatives below describe the earlier transition from live
app components to a standalone replica.

## Problem

- The landing mounted the real desktop shell, session list, composer, ai-gui
  conversation renderer, diff viewer, mobile home, and usage/PR views. To make
  them run on a public static site it needed about a dozen Vite aliases to
  site-side shims, a `forceSingletonDeps` plugin against React 18/19 dual loads,
  a Loro Wasm build plugin, a hand-written `types/lody-app-components.d.ts`
  (TypeScript's only view of the imports), a jotai store seeded with fake
  runtime/agent/machine atoms, and a private i18n instance.
- Breakages were silent: the preview renders inside `OptionalEnhancement`, so a
  crash removes the stage while everything else stays green. A stale declaration
  once dropped `DesktopSessionDetailLayout`'s top bar and panel with typecheck
  green; #937 was a composer hook that required Convex.
- The coupling also cost bytes. With the stage mounted, the landing downloaded
  about 5.3 MB of JS (uncompressed), a 2.3 MB CRDT Wasm file, a PostHog analytics
  chunk, and a 515 KB shared CSS bundle, because Tailwind scanned all of
  `packages/components/src` for every public page.

## Original decision

- `site-docs/components/landing-replica/` held display-only replicas of exactly
  the states the feature-tab scripts reach. The frame is `inert`, so no menu,
  popover, hover, or unreachable session was carried over. Three scripted
  conversations (font-size plan, roadmap feedback, mobile keyboard) and the
  permission prompt could never be opened and were dropped.
- Each replica copies the app's markup and class strings for the landing's
  render path. Shared primitives (`cn`, `Button`, brand and file glyphs) are
  copied into the folder; `clsx` and `tailwind-merge` are direct dependencies so
  copied class overrides resolve as they do in the app. The diff uses
  `@pierre/diffs` directly, a public npm package the app also uses.
- `landing-app-preview.tsx` kept the ghost-cursor scripts and their DOM hooks. The
  demo copy and conversations moved to `landing-preview-data.ts`. The no-op
  Ken-Burns camera and layout persistence were removed.
- The `use-sync-external-store` aliases survive, moved to `lib/`: Base UI and
  TanStack Router import that CJS shim too, and the dev server cannot serve it as
  ESM. They were never preview-only.
- Removed: `app-preview-shims/`, the `@/*` alias and shim aliases,
  `forceSingletonDeps`, the Loro browser plugin, `types/lody-app-components.d.ts`,
  the `@source` scan of `packages/components`, preview-only CSS (Radix portal
  palettes, focus-camera variables), and the `@lody/components`, `@lody/shared`,
  jotai, i18next, and react-i18next dependencies.
- `site-docs/scripts/app-boundary.mjs`, run by the site's `test`, fails on `@/*`,
  `@lody/components`, or `@lody/shared` imports, on a build input that points at
  `packages/components/src`, and on those dependencies in `package.json`.

## Alternatives

- **Copy the dependency closure verbatim.** The landing's transitive graph was
  771 `packages/components` modules (about 99k lines) plus 110 `@lody/shared`
  modules. A fork that size would still need the shims and providers, would
  drift immediately, and would carry the same crash surface. Rejected.
- **Screen recordings.** Robust against app changes, but the stage must follow
  the site's light/dark theme and locale, the ghost scripts react to layout, and
  video would add weight and lose crisp text. Rejected.
- **Keep reusing app components with better shims.** That is what #937 did; it
  fixes one hook at a time and leaves the landing one app refactor away from the
  next blank stage. Kept only as the stop-gap that #937 shipped.

## Evidence from the original migration

- Screenshots before and after (1600×1000, 1280×800, and 390×844 viewports; en
  and zh; light and dark; timed moments of all four demos, their reduced-motion
  end states, and the power section) differ only in scroll offsets and the
  intended fixes below. Pixel-difference ratios per shot stayed under 5%, mostly
  from the animated WebGL background.
- Intended visible changes: strings the old demo i18n lacked are now translated
  (for example zh "已完成工作", "搜索", "可合并"); the composer shows real placeholder
  copy instead of the untranslated `composer.promptPlaceholder.compact` key; the
  run-config chip shows the Codex mark instead of a fallback Bot icon; merged PR
  glyphs are purple as in the app; selected local-project rows use the app's
  selection colour; the mobile sheet prompt wraps instead of clipping.
- Production static build, Chrome at 1600×1000, uncompressed bytes fetched from
  the local static host. Landing with the stage mounted: JS 5.26 MB → 2.16 MB,
  CSS 544 KB → 299 KB, Wasm 2.26 MB → none. A docs page: JS 1.22 MB → 1.20 MB,
  CSS 538 KB → 299 KB (the shared sheet no longer carries the app's utilities).
  `/price/`: JS 1.18 MB → 1.16 MB, CSS 538 KB → 299 KB.

## Verification and limits

- `site-docs/scripts/app-boundary.test.mjs` detects forbidden app imports. The homepage
  checks in `site-docs/scripts/verify-static-browser.mjs` check the screenshot without
  JavaScript. They cannot detect visual drift from the current app.
- The retired usage preview used hand-drawn SVG approximations of the app's
  Recharts output and omitted hover tooltips.
- `site-docs/scripts/generate-landing-agents.mjs` still reads the app's agent icon assets
  at generation time; the output is a committed, site-owned file.

Related: #937 stop-gap.
