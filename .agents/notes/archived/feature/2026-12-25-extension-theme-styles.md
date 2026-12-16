# Extension themes carry styles that live only while selected

Status: implemented
Translation: current
Archived: 2026-12-15

[中文](2026-12-25-extension-theme-styles.zh.md)

## Abstract

Aqua is the first bundled client extension whose theme is more than a palette:
its buttons, sidebar and switch tracks are gradient materials that no seed color
palette can express. `themes[].styles` therefore lets a manifest name packaged
CSS that the appearance registry mounts when that theme becomes active and
removes when it stops being active. Selection stays window-local; it is a
preview of the extension's look, not a fifth saved appearance.

## Decision and evidence

- **Per-theme styles, not the registration-scoped kind.** A top-level
  `styles` asset lives as long as the extension is registered, which is right
  for markup an extension's screens use and wrong for a theme: an inactive
  theme would paint the host. `createPluginAppearance` reads every
  `themes[].styles` asset while the workspace is admitted, but only
  `select()` mounts its `<style>` nodes, so activating a theme costs no asset
  read.
- **Mount before unmount.** `select()` mounts the next theme's nodes and then
  removes the previous ones, so a switch never shows a frame painted by neither
  theme. Everything still goes through `insertRule('@layer lody-plugin {...}')`,
  which keeps a stray closing brace in an asset from escaping into a sibling
  layer.
- **The palette outranks `system` for `color-scheme`.** With a light extension
  theme over a `system` host that resolves dark, `color-scheme: light dark`
  left native scrollbars, focus rings and form controls dark inside a light
  page. `theme-provider.tsx` now writes the resolved mode whenever a plugin
  palette is active.

## Rejected alternatives

- **Saving the extension theme as an appearance mode.** Extension entries are
  installed, disabled and replaced through the workspace catalog; a persisted
  theme id would need fallback rules for every one of those transitions and
  would start feeding the native window chrome a theme the host does not own.
  The window-local preview keeps `next-themes` as the only persistence owner.
- **Expressing the materials as tokens.** Gradient stops, inset highlights and
  per-variant ink colors are paint, not tokens; `pluginThemeTokens` stays the
  narrow set the host reads directly.
- **Letting an extension toggle its own theme in the inspector.** The removed
  `chooseTheme` prop ran a host-side callback for entries the host does not
  control. The inspector now renders a toggle only for `sourceKey: 'workspace'`
  entries and drives it through the shared `activatePluginTheme` /
  `deactivatePluginTheme` pair, so machine-catalog entries cannot claim the
  host palette.

## Limits

The Aqua CSS is vendored from Igor Duca's MIT-licensed registry; the license
ships beside it in `packages/components/src/plugins/builtins/aqua/LICENSE` and
is linked from the plugins README. It is not yet listed in the generated
in-app attributions bundle, which must be regenerated from a fresh install.
