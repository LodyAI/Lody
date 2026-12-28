# Product style layer

Product controls and standard surfaces use `@lody/ui` family tokens and its
[material rules](../../../ui/src/tokens/RULES.md). This directory retains app/domain
colours and layout scales; a legacy theme alias is not proof of design-system
conformance. [Design-system convergence](../../../../.agents/notes/implemented/architecture/2026-11-07-design-system-convergence.md)
owns the deliberate replacement of preserved legacy overrides.

| Part                                   | Responsibility                                                      |
| -------------------------------------- | ------------------------------------------------------------------- |
| [Theme colors](theme-colors.stylex.ts) | App semantic colors, including portals and VS Code themes.          |
| [Theme scale](theme-scale.stylex.ts)   | Existing spacing, radius, type, motion, shadow and stacking scales. |

The declaration bridge, its Tailwind-dependent profile and the Electron Tailwind
plugin have been removed. Browser normalization and ordinary theme defaults live
in `./{reset,theme-defaults}.css`; the product stylesheet has no utility
compiler input. Storybook also uses local StyleX without a utility compiler.
Components use local StyleX directly; primitive overrides compose through typed
`xstyle` props.

## Palette and roles

The product's `theme-provider.tsx` publishes the resolved semantic palette, shadows
and sheens on the document root; ordinary portals inherit them. Forced palettes
must use the existing theme owners that redeclare dependent family tokens. Raw
subtree `--input` or `--composer` overrides are not the design system's theme API.

Use `field` for value/placeholder/well, `popup` for floating lists and metadata,
`card` for a card surface, and component variants for controls. Disabled state
reads `control.disabledOpacity` once. Icons and supporting text take their named
ink roles instead of an arbitrary `opacity` multiplier. Media overlays use the
paired `media.scrim` / `media.label` contrast roles; ordinary controls do not.

`themeColors` remains for legacy and domain-specific readers, including code and
GitHub state. Its aliases resolve where their group is declared. A retained local
CSS palette must use its explicit scoped owner; an inherited alias does not
re-evaluate descendant overrides. `scopedThemeColors` and `scopedThemeSpace`
retain those migration contracts, not a replacement vocabulary for UI families.

## Legacy colour map

| Tailwind                                     | StyleX                                                      |
| -------------------------------------------- | ----------------------------------------------------------- |
| `bg-background`                              | `backgroundColor: themeColors.background`                   |
| `text-foreground`                            | `color: themeColors.foreground`                             |
| `bg-card` / `text-card-foreground`           | `themeColors.card` / `themeColors.cardForeground`           |
| `bg-popover` / `text-popover-foreground`     | `themeColors.popover` / `themeColors.popoverForeground`     |
| `bg-primary` / `text-primary-foreground`     | `themeColors.primary` / `themeColors.primaryForeground`     |
| `bg-secondary` / `text-secondary-foreground` | `themeColors.secondary` / `themeColors.secondaryForeground` |
| `bg-muted` / `text-muted-foreground`         | `themeColors.muted` / `themeColors.mutedForeground`         |
| `bg-hover` / `text-hover-foreground`         | `themeColors.hover` / `themeColors.hoverForeground`         |
| `bg-selection`                               | `themeColors.selection`                                     |
| `text-destructive` / `bg-destructive`        | `themeColors.destructive`                                   |
| `border-border`                              | `borderColor: themeColors.border`                           |
| `border-input` / `bg-input`                  | `themeColors.input`                                         |
| `ring-ring`                                  | `boxShadow: \`0 0 0 2px ${themeColors.ring}\``              |
| `bg-sidebar` / `text-sidebar-foreground`     | `themeColors.sidebar` / `themeColors.sidebarForeground`     |
| `text-status-success`                        | `themeColors.statusSuccess`                                 |
| `text-github-merged`                         | `themeColors.githubMerged`                                  |
| `bg-code` / `text-code-foreground`           | `themeColors.code` / `themeColors.codeForeground`           |

The sidebar's own tokens (`sidebar.tokens.stylex.ts`) stay where they are.

### Alpha

For an explicitly preserved migration comparison, preserve the exact original
declaration. For design-system convergence, select the existing semantic role
and record the intentional visual change. The retired Tailwind 4.3 compiler used
`color-mix` in `oklab` for these opacity modifiers:

```ts
// bg-muted/60
backgroundColor: 'color-mix(in oklab, hsl(var(--muted) / 1) 60%, transparent)';
// border-border/60
borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 60%, transparent)';
// text-foreground/90
color: 'color-mix(in oklab, hsl(var(--foreground) / 1) 90%, transparent)';
```

An existing direct `hsl(var(--token) / alpha)` declaration stays direct HSL.
Do not interchange it with a mix based on the same percentage: the Diff Viewer
path comparison exposed different computed colors and glyph-edge pixels. Inspect
the retained compiler-output evidence for each legacy utility rather than
inferring its expression from the preset or another migration.

Do **not** mint a token per alpha step (`muted60`, `border60`, …). There is no
semantic behind most of those numbers, and a token would freeze a value the
theme may want to move. Choose an existing semantic role for the component or
material before introducing a new token.

## Size map

| Tailwind                        | StyleX                                                                |
| ------------------------------- | --------------------------------------------------------------------- |
| `p-2` / `gap-4` / `mt-1.5`      | `themeSpace[2]` / `themeSpace[4]` / `themeSpace[1.5]`                 |
| `rounded-lg`                    | `borderRadius: themeRadius.lg`                                        |
| `rounded-full`                  | `borderRadius: 'calc(infinity * 1px)'`                                |
| `text-sm`                       | `fontSize: themeFontSize.sm` **and** `lineHeight: themeLineHeight.sm` |
| `font-semibold`                 | `fontWeight: themeFontWeight.semibold`                                |
| `duration-200` / `ease-pro`     | `themeDuration[200]` / `themeEasing.pro`                              |
| `shadow-panel`                  | `boxShadow: themeShadow.panel`                                        |
| `z-50` (arbitrary `--z-dialog`) | `zIndex: themeZ.dialog`                                               |

`text-*` sets a size **and** a line height in Tailwind v4. A surface that keeps
only the size re-wraps its copy; keep the pair.

Some radius and weight tokens retain literal legacy defaults; they cannot
replace a runtime variable merely because the default screenshot matches.

Spacing tokens read `--spacing`, the theme's one spacing unit, at their definition
scope. Root theme changes keep them coupled to the spacing scale; descendant overrides
need the [local variable contract](#variable-scope)
because an inherited StyleX alias has already resolved its dependencies. Legacy
`themeFontSize` / `themeLineHeight` retain the fixed Tailwind rem scale solely for
preserved unmigrated surfaces; new or converged UI surfaces use `@lody/ui/tokens/scales.stylex`
`text.*` (`caption` 11/16, `footnote` 12/16, `subheadline` 13/18, `body` 14/20,
`callout` 15/21, `headline` 16/22, `title` 18/24) so all ordinary interface text
scales together from `--ui-font-size`.

## Cascade

The stylesheet retains `@layer theme, base, stylex, components, utilities` for
ordinary native CSS and StyleX extraction. There is no utility compiler input.
Remove retired selectors when their last real consumer has migrated; preserve
active integration hooks, browser resets and theme variables.

Primitive overrides compose through typed `xstyle` props inside the owner's
`stylex.props` call. `className` remains available for ordinary integration hooks;
combining opaque atomic class strings does not establish caller precedence.

[`message-action-button.stylex.ts`](message-action-button.stylex.ts) owns the
local palette for the reviewed message action Buttons. Its complete typed
`inherit` maps preserve parent layout, material and focus tokens while changing
only the existing color roles. These themes assume the fixed `currentColor`
glyph/label subtrees audited by their callers; they are not a general Button skin.

## Authoring

- A component owns a local `stylex.create` block; what an area shares lives in an
  adjacent `surface.ts` (`components/settings/surface.ts` is the model). Do not add
  a utility-object layer between a component and its styles, global utility aliases
  or specificity patches.
- Use the primitive's variant and size before overriding its material. Import the
  owning `.stylex` module instead of repeating a CSS variable, spacing formula,
  palette value or shadow. A matching default value is not enough: the token must
  name the same role and keep the required override scope.
- Themeable values use `defineVars` and `createTheme`; shared compile-time constants
  use `defineConsts`.
- Keep `em` where a component already follows the interface font size.

## Composing props

```tsx
const props = stylex.props(styles.row, selected && styles.selected);
return <div {...withClassName(props, className)}>…</div>;
```

`withClassName` is in `lib/stylex.ts`; merging `props.className` with `cn` also works.
Never spread StyleX props and separately supply an unmerged `className`, in either
order: one silently replaces the other. Combine style blocks in one `stylex.props`
call; later arguments win. Merge inline styles too when dynamic StyleX variables and
a caller's `style` share an element.

A later declaration also replaces that property's conditional states. A `color`
override with a null default and only `:disabled:hover` can erase an earlier `:hover`
color, so keep the normal, hover and disabled values in one property definition. A
media-scoped hover rule can outrank an unscoped active rule; scrollbar thumbs use
`:hover:not(:active)` so a held pointer keeps its active color.

## Variable scope

A `stylex.defineVars` value that references an app CSS variable resolves it where the
StyleX variable is defined. An inherited alias does not re-read a descendant override.
A component that supports scoped `--spacing`, radius or ink overrides keeps that
expression local. A host that owns a complete isolated palette or spacing boundary
applies `scopedThemeColors` / `scopedThemeSpace` at the element carrying those CSS
variables, as the share card does; a partial replacement may reset omitted values.
Portalled content needs its own scope check.

## Conditional states

- Declare forced-colors outlines with matching longhand conditions (`outlineStyle`,
  `outlineWidth`, `outlineColor`, `outlineOffset`). A media-scoped `outline` shorthand
  combined with an unconditional `outlineStyle: 'none'` can leave the reset winning.
- The dark selector is the `:where(.dark, .dark *, .dark-scope, .dark-scope
*):not(:where(.light-scope, .light-scope *))` predicate that StyleX files repeat as a
  `DARK` constant. Do not replace it with `prefers-color-scheme`: users select a theme
  independently of the OS, and nested light/dark scopes and portals must keep working.
- A light `:hover` rule must not outrank the dark resting fill on a touch device; put
  it under `(hover: hover)`.
- For ancestor or sibling state, use `defineMarker` and `stylex.when.*`. The default
  marker is shared across components, so qualify an ancestor selector with an owned
  data attribute.
