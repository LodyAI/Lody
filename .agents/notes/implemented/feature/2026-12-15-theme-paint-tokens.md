# Theme materials are component paint tokens, not host stylesheets

Status: implemented
Translation: current
Supersedes: [2026-12-25-extension-theme-styles.md](../../archived/feature/2026-12-25-extension-theme-styles.md)

[中文](2026-12-15-theme-paint-tokens.zh.md)

## Abstract

Aqua Classic needs gradients, sheens, edges and shadows that a seed palette
cannot express. The first implementation mounted a theme-owned stylesheet
against host DOM selectors with `!important`; it painted only the elements
whose attributes happened to match, flattened geometry, kept the accent gel on
disabled buttons and leaked onto component-local treatments such as the
composer action button. Themes now declare `tokens.paint` values that the host
writes to documented `--lody-paint-*` root variables and component token
groups read with defaults. `themes[].styles` is gone, so a theme never selects
host DOM and new components inherit the material without selector catching-up.

## Decision and evidence

- **Paint is a component token, not a stylesheet.** Button, field, card, dialog,
  popup and sidebar token groups read `--lody-paint-*` variables with host
  defaults, the same channel that already maps semantic colors from the active
  VS Code theme. A theme only supplies the keys it changes; switching themes
  replaces and then removes those variables on the document root.
- **Disabled and local intent stay host-owned.** Disabled tokens fall back to
  the enabled paint, preserving the library's opacity-only disabled rule unless
  a theme explicitly supplies a disabled finish. A component's local
  `createTheme` (the composer action button's flat ink) overrides the group on
  its own element, so a global theme finish cannot repaint it.
- **Typography yields to the reader's interface font; geometry is per role.**
  Theme fonts write `--lody-theme-font-*` under
  `--lody-interface-font-family` rather than overwriting `--font-sans`. The
  dead global `radius` and `density` fields were removed; the button group
  instead exposes `geometry` radii for its three control sizes, so a theme can
  state a pill control shape without flattening every host button.
- **Selection stays window-local and `color-scheme` follows the palette.** The
  preview does not become a persisted appearance mode, and a light extension
  palette over a `system` host that resolves dark still writes the resolved
  mode so native scrollbars, focus rings and controls stay light. The inspector
  renders a toggle only for `sourceKey: 'workspace'` entries and drives it
  through `activatePluginTheme` / `deactivatePluginTheme`, so machine-catalog
  entries cannot claim the host palette.

## Rejected alternatives

- **Saving the extension theme as an appearance mode.** Extension entries are
  installed, disabled and replaced through the workspace catalog; a persisted
  theme id would need fallback rules for every transition and would feed native
  window chrome a theme the host does not own.
- **Theme-owned CSS assets scoped only to custom properties.** Keeping a
  stylesheet that may declare only `--lody-*` variables would still leave the
  variable vocabulary outside component ownership; the host writes the
  variables itself from manifest data, so no theme CSS needs to load at all.
  Top-level `styles` remains for extension-owned markup, not themes.
- **Letting an extension toggle its own theme in the inspector.** The removed
  `chooseTheme` prop ran a host-side callback for entries the host does not
  control.

## Limits

The Aqua paint values are adapted from Igor Duca's MIT-licensed Aqua registry;
the license ships beside the manifest in
`packages/components/src/plugins/builtins/aqua/LICENSE` and the in-app
attributions bundle still needs a fresh-install regeneration to list it.
