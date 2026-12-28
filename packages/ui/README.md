# `@lody/ui`

`@lody/ui` contains Lody's low-level visual primitives and semantic StyleX
tokens. Product surfaces compose these primitives through
`@lody/components`; the package does not contain product workflows or platform
behavior.

| Area                | Responsibility                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/tokens`        | Semantic color, type, spacing, motion, radius, and elevation tokens                                                                               |
| `src/theme`         | Applies light or dark StyleX themes to a subtree                                                                                                  |
| `src/button`        | Base UI Button behavior and Lody variants, sizes, tones, and shapes; `ButtonGroup` joins buttons into one segmented control                       |
| `src/field`         | Base UI Field composition: label, Input, Textarea, NumberField, PasswordInput, Slider, Checkbox, Radio, Switch, Select, Combobox, help, and error |
| `src/popup`         | The floating surface a list, a menu or a popover opens on, and its tokens                                                                         |
| `src/menu`          | Menu, ContextMenu and Menubar: commands on that surface                                                                                           |
| `src/popover`       | The same surface holding content rather than rows: `Popover` pressed open, `PreviewCard` hovered open                                             |
| `src/dialog`        | Dialog and AlertDialog: the modal rung, and its tokens                                                                                            |
| `src/drawer`        | The same rung, arriving from an edge and draggable back out                                                                                       |
| `src/tooltip`       | The small floating chip that names what is under the pointer                                                                                      |
| `src/focus`         | Focus modality: rings for keyboard navigation, none for focus a pointer user never moved                                                          |
| `src/disclosure`    | Tabs, Accordion and Collapsible: a trigger, and the thing it shows                                                                                |
| `src/toggle`        | Toggle, ToggleGroup and Toolbar: a control that stays pressed, and the bar holding it                                                             |
| `src/feedback`      | Alert, Toast, Progress, Skeleton and Spinner: what the system says back                                                                           |
| `src/card`          | The card rung as a component: a block of a page, and its tokens                                                                                   |
| `src/badge`         | A standing fact about the thing beside it, on no rung at all                                                                                      |
| `src/separator`     | The one line the rules allow: between the rows of a list or a table                                                                               |
| `src/gallery`       | The token board: every token and primitive state, in both palettes                                                                                |
| `stylex-options.ts` | Shared compiler configuration for source-consuming hosts                                                                                          |

Consumers compile this package's source with `@stylexjs/unplugin` and its exported
StyleX options. Visual choices use component props. `className` is available for
layout and interaction constraints in product surfaces; it must not duplicate a
primitive's visual rules. Supported `xstyle` props merge caller-owned rules inside
the primitive's `stylex.props` call and forward dynamic variables to its real
styled element. Use this for migration overrides instead of competing atomic
classes. Textarea's `focusRing={false}` keeps the resting well while letting its
enclosing composer own focus feedback.

The existing modal and floating-surface token groups are available at
`@lody/ui/dialog/dialog.tokens.stylex` and `@lody/ui/popup/popup.tokens.stylex`.
Tooltip chips use `@lody/ui/tooltip/tooltip.tokens.stylex` for their own geometry.
Tabs, Accordion and Collapsible share the existing group exported at
`@lody/ui/disclosure/disclosure.tokens.stylex`.
Card's existing surface and title tokens are available at
`@lody/ui/card/card.tokens.stylex`.

`Card.Title` accepts optional `fontWeight` and `letterSpacing` for owned title
typography. Omission keeps weight 600 and the live `text.headingTracking` reader.
Explicit values write those physical CSS fields with inline priority; CSS-wide
keywords and invalid variable references keep their browser inheritance behavior.
The Gallery measures550 and0.04em without changing other card titles.

For a verified layout outside the named props, a surface can write the specific
public token through a computed key in `stylex.create`; the other tokens keep
inheriting. Keep those overrides local to the owned part and verify portals,
local spacing, caller precedence and every descendant reader of the changed
token. Physical appearance overrides do not establish the same inherited-token
contract. These exports add no token or variant.

`Button variant="solid"` uses the existing `button.primaryBackground` and
`button.primaryLabel` pigments with a flat fill. A device that supports hover
reduces the fill to 90% opacity on hover; the label stays constant. The variant
adds no sheen, edge shadow or pressed translation, and retains the keyboard
focus ring. Like `primary`, it ignores `tone="destructive"`; use the
`destructive` variant for a destructive filled action. `ButtonGroup` keeps the
same segment corners and spacing, including for solid buttons. Other variants
and the default `primary` retain their existing behavior.

`Button` accepts `width` and `height` for its outer box: numbers are pixels and
strings can read local CSS variables. Explicit zero applies; omission restores
the named size. The icon wrapper, ref, events and disabled behavior retain their
existing contract. Use these props for owned dimensions; retain compatibility
classes at public caller boundaries until their precedence is verified.
`fontSize`, `lineHeight` and `fontWeight` are optional, CSS-typed label fields.
Font-size numbers are pixels; line-height and weight numbers are unitless. The
owner writes these actual CSS fields so CSS-wide keywords, variable fallbacks and relative values
keep browser semantics. Explicit values take inline priority over ordinary
classes; `!important` still follows CSS. Omission restores the existing component
styles; `revert-layer` withdraws this API's inline override, retaining component
and caller declarations. It is not a request to revert an arbitrary stylesheet
layer. When replacing a text-size utility, pass its font size and complete
line-height expression, including any local `--tw-leading` fallback. The existing
`style` and rendered-element merge paths are preserved; the fields add no token,
named size or generic style API.
Invalid weight values keep native CSS assignment behavior: literal `0` is rejected,
so an existing inline `550` remains. This differs from a syntactically valid `var()`
whose resolved `0` is invalid at computed-value time and inherits the parent weight.
Omitting the prop removes its inline field and restores the default `500`.

`labelColor` is an optional CSS-typed constant foreground for the label and
`currentColor` glyphs, across rest, hover and press. It follows the same actual-field
and omission rules as typography. It does not write palette tokens: a secondary
button's hover fill still mixes toward the palette's label, independently of this
field. Use it for a fixed private ink override; keep controls whose ink changes
between states on their existing variant or verified styling contract.

The existing `text` tokens derive sizes and leading from document `--ui-font-size`
(14px when unset), so body, controls, hints and headings scale once, including
portalled overlays. Their 14px-baseline roles are caption 11/16, footnote 12/16,
subheadline 13/18, body 14/20, callout 15/21, headline 16/22 and title 18/24
(size/leading), with `controlTracking` (-0.01em) on controls and `headingTracking`
(-0.015em) on `headline`/`title` headings.
Product integration and terminal preference behavior are specified in
[Interface typography](../../specs/interface-typography.md).

A field is a composition rather than one component: `Field.Root` owns the name,
the disabled flag and validity, and `Field.Label`, `Input`, `Textarea`,
`Checkbox`, `Radio`, `Switch`, `Field.Description` and `Field.Error` read that
state from it. `Field.Label` reads `field.labelSize`, `field.labelLeading` and
`field.labelWeight` from the existing field group. The default weight is 500;
an override on the label itself can keep a local theme’s weight without changing
the input or other field parts. The Gallery measures both default and local
label weights on the rendered label.

```tsx
<Field.Root name="title" invalid={!title}>
  <Field.Label>Session title</Field.Label>
  <Input placeholder="Describe the task" />
  <Field.Description>Shown in the sidebar.</Field.Description>
  <Field.Error match>Enter a title.</Field.Error>
</Field.Root>
```

`Checkbox`, `Radio` and `Switch` are the same well as a box: off is the well
rung, on is the accent. Each renders a real `<button>` with Base UI's hidden input
beside it, so a `<label>` points at it and the family's `:disabled` and
`:focus-visible` rules reach it without a second mechanism.

```tsx
<Field.Label>
  <Checkbox name="notify" defaultChecked />
  Notify me when the session finishes
</Field.Label>
```

A `Select` is a well-rung trigger plus a floating list. `Select.Content`
assembles Base UI's portal, positioner, popup, list and scroll arrows, so a
caller writes rows. `Select.Value` resolves the text it shows from `items` on
the root rather than from the rows, so a list whose row text differs from its
value is stated there too:

```tsx
const themes = [
  { value: 'system', label: 'Follow the system' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

<Field.Root name="theme">
  <Field.Label>Theme</Field.Label>
  <Select.Root items={themes} value={theme} onValueChange={(next) => next && setTheme(next)}>
    <Select.Trigger>
      <Select.Value placeholder="Pick a theme" />
    </Select.Trigger>
    <Select.Content>
      {themes.map((item) => (
        <Select.Item key={item.value} value={item.value}>
          {item.label}
        </Select.Item>
      ))}
    </Select.Content>
  </Select.Root>
</Field.Root>;
```

`Combobox` is the same list with a query in front of it. On its own the input is
the whole control; inside a `Combobox.InputGroup` the group is the well and the
input is bare, so a chevron beside it lands inside one control rather than beside
a second one.

`Slider` picks a value by feel. `stops` are the only values a person can land on,
and spacing them unevenly makes the scale non-linear; `marks` name some of them.
The caller may hold a value between stops, so keep an exact field beside it.

`NumberField` is a range rather than a text control that happens to hold digits.
The root owns `min`, `max` and `step`, clamps what the steppers and the arrow
keys do, and reports a `number | null` — so a surface never parses
`event.target.value`, never writes its own clamp, and never sees the `1` a person
typed on the way to `14`. `null` is the box empty mid-edit, which a caller either
ignores or reads as its own zero.

```tsx
<Field.Root>
  <Field.Label>Conversation font size</Field.Label>
  <NumberField.Root value={size} min={9} max={24} step={1} onValueChange={onSize}>
    <NumberField.Group>
      <NumberField.Input />
      <NumberField.Decrement aria-label={t('settings.fontSize.decrease')} />
      <NumberField.Increment aria-label={t('settings.fontSize.increase')} />
    </NumberField.Group>
  </NumberField.Root>
</Field.Root>
```

The group is the well and the input inside it is bare, the way a
`Combobox.InputGroup` holds its chevron. A value somebody nudges up and down
takes the steppers; a value typed once — a budget, a threshold — takes
`NumberField.Input` on its own, and the input is then the whole control. Base UI
names the steppers "Increase" and "Decrease" in English and keeps them out of
the tab order, so a localised surface passes its own `aria-label` and a keyboard
uses the arrow keys instead. It also marks an invalid number field `data-invalid`
without ever saying `aria-invalid`; `NumberField.Input` states that itself, since
this package's rule is that the ring and what a screen reader announces are one
fact.

`PasswordInput` is a secret and the control that reveals it, sharing one well:
a reveal beside the control would be a second control, and the ring would then
say which of the two has focus rather than that the field does. It is the one
control here with no Base UI primitive under it, so the input builds its own
shell out of its own `render` — which is how the input stays the field's one
control, so a `Field.Label` still points at it, and how a `Field.Root disabled`
reaches the eye and not only the value.

```tsx
<Field.Root>
  <Field.Label>Password</Field.Label>
  <PasswordInput
    autoComplete="new-password"
    labels={{ show: t('login.showPassword'), hide: t('login.hidePassword') }}
  />
</Field.Root>
```

Whether the password is showing is the control's own state and never a prop: it
is a glance, not a setting, and a surface that could set it could persist "show
me the password". `className` lands on the shell, which is the control, and
`inputClassName` on the value inside it.

`Input` takes the same shell when something belongs with the value: a Role's
emoji before its name, the `/` before a command. `leading` puts it inside the
well at its start rather than beside it as a second control with a second edge.
The slot is a square based on the named height, with a 4px inset at each edge, so a pressable
glyph fills it and a character is centred where the value's padding would be.
Whatever goes there states no edge of its own, because the well rings on
`:focus-within`. As with `PasswordInput`, `className` then lands on the shell and
`inputClassName` on the value.

`Input` and `PasswordInput` accept `controlHeight` when a surface needs a well
outside the named 28 / 32 / 36 ladder. A CSS length or number overrides only the
outer well's height; `size` still sets density and the leading slot, and the
password reveal keeps its 16px box. Zero is explicit; omission restores the
named height. The native `height` attribute and `style` object or state callback
still reach the actual input, including inside a shell. For a plain Input,
caller inline styles keep priority over `controlHeight`.

```tsx
<Input
  size="large"
  aria-label={t('settings.agentRoles.form.name')}
  leading={<EmojiField value={emoji} onChange={setEmoji} />}
/>
<Input size="large" leading="/" inputClassName="font-mono" />
```

A `Menu` is that same floating surface with commands on it. It is also the
dropdown menu: Base UI has no separate part for one, so a second name would be a
second thing to keep in step. A menu is opened by whatever the surface already
had there, through Base UI's `render`. `Menu.Content` keeps its named
`width="regular" | "compact"` choice and accepts `minWidth`, `maxWidth` and
`maxHeight` for the actual popup. Numbers are pixels, strings are CSS lengths,
zero applies and omission restores defaults. The outer positioner still owns
`style`, the forwarded ref and events:

```tsx
<Menu.Root>
  <Menu.Trigger render={<Button variant="ghost" icon aria-label="Session actions" />}>
    <MoreIcon />
  </Menu.Trigger>
  <Menu.Content>
    <Menu.Item shortcut="⌘R" onClick={rename}>
      Rename
    </Menu.Item>
    <Menu.Submenu>
      <Menu.SubmenuTrigger inset>Export</Menu.SubmenuTrigger>
      <Menu.Content>
        <Menu.Item onClick={exportPdf}>PDF</Menu.Item>
      </Menu.Content>
    </Menu.Submenu>
    <Menu.Separator />
    <Menu.Item tone="destructive" onClick={remove}>
      Delete
    </Menu.Item>
  </Menu.Content>
</Menu.Root>
```

`Menu.Content` grows beyond its width floor for longer rows. Use
`width="compact"` for a short two-choice menu; the regular width remains the
default. Width is a primitive variant, not a caller class override.

`Menu.CheckboxItem indicatorSide="end"` places the tick after the label for
compact filters. It reserves the trailing mark box in both states, keeping the
label aligned without a leading indent. The default remains `start`.

`ContextMenu` and `Menubar` restate only the way in — a right click or a long
press, and a bar of names — and re-export `Menu`'s rows rather than rebuilding
them, so a command looks and behaves the same wherever a person meets it. A row
answers `onClick`; a row that should leave the menu up says `closeOnClick={false}`
rather than cancelling the event. Where focus goes after a menu closes is the
product's policy, passed as `finalFocus`.
`ContextMenu.Content` accepts `minWidth`, `maxWidth` and `maxHeight` for its actual
popup, with pixel numbers, CSS-length strings, explicit zero and omission reset.
Its forwarded ref, `style` and events continue to address the positioner.

When a menu row also opens a context menu, put `ContextMenu.Root` inside the
row's `render` callback, passing the callback's props to the actual row element
through `ContextMenu.Trigger render={<div {...props} />}`. This keeps the row's
highlight and selection in the outer menu's context. A rendered context trigger
preserves that element's layout; only the default wrapper uses `display: contents`.
A tooltip can then render the menu row as its trigger and measure the same box.

A row's leading box holds a caller's icon, a tick or a dot, and sizes what is in
it: a glyph placed there states its own dimensions as 100% rather than arriving
at its icon library's default, because this package has no descendant selector to
reach it with. A row with no icon takes no box, so an icon-less menu is not
indented for nothing; a row in a mixed list asks for one with `inset`.

A `Popover` is that same floating surface holding content instead of rows. It
reads the popup group too, replacing the list's anchor-width and row-bleed inset
with content layout, and taking body size, leading, weight and tracking rather
than the command role. Its title and description keep control and footnote roles.
`Popover.Content` keeps its default prose inset and gap unless `padding="none"`
or `gap="none"` lets embedded content own them. These choices apply to the actual
popup. `width`, `minWidth`, `maxWidth` and `maxHeight` also address that popup:
numbers are pixels, strings are CSS lengths, explicit zero applies, and omission
restores the default. Its forwarded ref, `style`, event handlers and positioning
props still belong to the outer positioner. Keep nonzero layout needs explicit rather than
competing with the primitive through another StyleX class.

`Popover.Title visuallyHidden` keeps its accessible name while applying the popup
owner's clipped 1px box. It defaults to false and preserves Base UI naming, refs
and `render`; it does not use `aria-hidden` or `display: none`. This is separate
from modal Dialog titles and the application's Vaul drawer wrapper.

```tsx
<Popover.Root>
  <Popover.Trigger render={<Button variant="secondary" />}>Filter</Popover.Trigger>
  <Popover.Content>
    <Popover.Header>
      <Popover.Title>Filter sessions</Popover.Title>
      <Popover.Description>Applies to the list under it.</Popover.Description>
    </Popover.Header>
    <Field.Root>
      <Field.Label>Name contains</Field.Label>
      <Input size="small" />
    </Field.Root>
    <Popover.Close render={<Button size="small" />}>Apply</Popover.Close>
  </Popover.Content>
</Popover.Root>
```

A `PreviewCard` is the popover's surface opened by a resting pointer rather than
a press. It holds facts about what is under the pointer, takes no focus and is
not a dialog, so a list swept by a pointer is not announced as a run of dialogs.
Its `Trigger` is Base UI's link with its own delays; a surface that owns the hover
intent — the session list shares one warm window across every row — controls
`Root open` and names the row with `Content anchor={ref}` instead.
While a pointer runs down such a list, each card replaces the last; `noAnimation`
on those swaps makes them appear and leave in place, since two cards crossing in
opposite fades read as flicker rather than one card moving.

```tsx
<PreviewCard.Root open={open} onOpenChange={setOpen}>
  <PreviewCard.Content anchor={rowRef} side="right" align="start">
    …
  </PreviewCard.Content>
</PreviewCard.Root>
```

`Dialog`, `AlertDialog` and `Drawer` are one family on the modal rung — the
elevated background under the large shadow, over an overlay. They share one token
group and one surface, and differ only in how they arrive and in what may dismiss
them. A dialog carries a cross and says so; an alert dialog is answered rather
than dismissed, so a press beside it is not an answer, though Escape still is.

`Dialog.Content` and `AlertDialog.Content` keep their theme-defined inset and
spacing unless `padding="none"` or `gap="none"` lets embedded content own them.
The choices are independent; `"default"` or removing either prop restores that
part of the panel's layout. Existing inline `style` objects and popup-state
callbacks keep their precedence, so an explicit caller padding or gap still
applies. These props address the actual panel and are consumed there; Drawer
continues to own its separate safe-area spacing.

`Dialog.Title` and `Drawer.Title` accept an optional CSS-typed `fontWeight`.
Omission preserves the default600 and original style object; an explicit value
writes the physical heading property. Base UI `render` styles keep their priority,
and updates preserve the heading node, accessible name and dialog draft.
This does not add an `asChild` API or change `AlertDialog.Title`.

`Dialog.Title` and `Dialog.Description` accept `visuallyHidden` (default false).
The same owner composes the clipped 1px box with its normal styles, including
clearing the title's logical close-control inset. Text, IDs, refs and Base UI
labeling remain present; changing the option preserves the existing node.
Their Title/Description counterparts in `AlertDialog` and Base UI `Drawer` do not
expose this option. All three families share `Header visuallyHidden`, which clips
the entire mounted name block while preserving child IDs, refs and focus across
updates. `Footer` keeps its existing interface. The application's Vaul-backed
`ui/drawer` provides its own opt-in on `DrawerTitle` and
`DrawerDescription`, retaining the Vaul/Radix labeling context and inline styles.

```tsx
<Dialog.Root>
  <Dialog.Trigger render={<Button variant="secondary" />}>Rename</Dialog.Trigger>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>Rename session</Dialog.Title>
      <Dialog.Description>The name shows in the sidebar.</Dialog.Description>
    </Dialog.Header>
    <Input placeholder="Describe the task" />
    <Dialog.Footer>
      <Dialog.Close render={<Button variant="secondary" />}>Cancel</Dialog.Close>
      <Dialog.Close render={<Button onClick={save} />}>Save</Dialog.Close>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
```

An alert dialog's answers are Buttons rather than parts of the component: which
variant an answer takes is the surface's decision, so a footer writes them with
`AlertDialog.Close render={<Button variant="destructive" />}`.

A `Drawer` is that same panel arriving from an edge — and there is deliberately no
`Sheet`. A panel that slides in from an edge promises that it can be sent back,
and on a touch screen a person will try; a dialog pinned to an edge cannot answer
that gesture. Base UI's Drawer lays the panel out inside a viewport instead of
positioning it, which is what leaves the panel's own `transform` free to follow a
finger.

```tsx
<Drawer.Root side="bottom">
  <Drawer.Trigger render={<Button variant="secondary" />}>Filters</Drawer.Trigger>
  <Drawer.Content side="bottom">
    <Drawer.Header>
      <Drawer.Title>Filters</Drawer.Title>
      <Drawer.Description>They apply to the session list.</Drawer.Description>
    </Drawer.Header>
    <Field.Label>
      <Checkbox name="running" defaultChecked />
      Running only
    </Field.Label>
  </Drawer.Content>
</Drawer.Root>
```

`side` is the writing direction's edge — `top`, `bottom`, `start`, `end` — and the
root derives the physical swipe from it, so a drawer on the start edge is swiped
away leftwards in a left-to-right document and rightwards in a right-to-left one.
The edge is stated on both parts because the root needs it for the gesture and the
content for the layout. `inset` is the second axis: a flush drawer meets the
window and squares the two corners that touch it, while an inset one floats at
`dialog.drawerInset` and keeps all four.

A shell that wants the page to recede behind an open drawer wraps its own UI in
`Drawer.Indent` and styles `data-active` itself; that is a decision about a
product's shell rather than about a drawer, so the primitive exposes it and does
not choose.

A popup mounts on the document by default, and a modal panel is the exception. A
surface that owns a focus scope and a scroll lock states its panel once with
`PopupContainerProvider`, and every Select, Combobox, Menu and Popover under it
mounts inside the panel instead of being treated as outside it. `Dialog.Content`,
`AlertDialog.Content` and `Drawer.Content` do this for their own panel, so a
product surface never has to.

A host using another modal implementation can publish `ModalContainerProvider`
(from `@lody/ui/popup-container`) inside its interaction scope. Dialog, AlertDialog
and Drawer inherit that host unless `container` is explicitly provided (including Base UI’s `null`
unmounted state). This context is separate from floating popup containers:
opening another modal must not anchor it to a centered panel's transform.
Legacy Vaul drawers provide their existing boxless no-drag host to both contexts.

A `Tooltip` stands on the floating rung with a menu, a popover and a list: the
raised background under the popover shadow, with the page's own ink, so it is
light in a light palette and dark in a dark one and never inverts. It reads a
`tooltip` group rather than `popup` because its geometry is a chip's — a smaller
corner, tighter padding, the footnote step — and a tooltip is not a place to act
but a label over one.

```tsx
<Tooltip.Provider>
  <Tooltip.Root>
    <Tooltip.Trigger render={<Button variant="ghost" icon aria-label="Rerun" />}>
      <RerunIcon />
    </Tooltip.Trigger>
    <Tooltip.Content>Rerun this turn</Tooltip.Content>
  </Tooltip.Root>
</Tooltip.Provider>
```

A tooltip is visual only. Base UI gives the chip no role and wires no
`aria-describedby`, because a tooltip is reachable by neither touch nor a screen
reader, so **the trigger states its own `aria-label`** — a control whose only name
was its tooltip has no name at all. `Tooltip.Provider` groups them, so once one
has opened the next opens without its delay.

A focus ring marks where keyboard navigation is. `:focus-visible` alone is the
browser's guess from the last input of any kind, so a dialog opened with the
mouse and closed with Escape hands focus back to a control that then lights up.
Install the modality tracker once at the app root:

```ts
import { installFocusModality } from '@lody/ui/focus-modality';

useEffect(() => installFocusModality(), []);
```

Tab and the arrow keys outside a text field make the modality `keyboard`; a
pointer press makes it `pointer`, which zeroes `focus.ringWidth` — the width every
family's ring reads — and publishes `data-focus-modality` on `<html>` for styles
this package does not own. Text fields keep their own 1px ring.

`Tabs`, `Accordion` and `Collapsible` are one family too, and what they share is
the question rather than the shape: a trigger, and the thing it shows. A tab
strip lays the choices side by side and swaps the panel under them; an accordion
stacks them and opens one in place; a collapsible is a single one of those rows
with no list around it.

A strip is a flat tray with one key standing on it. It is not a field's well —
a tab picks what is shown, not what is stored — so the tray has no rim and no
inner shadow, and the pill is the one raised thing. The pill under the
selected tab is one element that slides rather than a fill on each tab, because
the strip is one control, and `Tabs.List` draws it rather than the caller, the
way a submenu's chevron is drawn by its row.

```tsx
<Tabs.Root defaultValue="sync">
  <Tabs.List>
    <Tabs.Tab value="sync">Conversation sync</Tabs.Tab>
    <Tabs.Tab value="worktree">Worktree setup</Tabs.Tab>
  </Tabs.List>
  <Tabs.Panel value="sync">…</Tabs.Panel>
  <Tabs.Panel value="worktree">…</Tabs.Panel>
</Tabs.Root>
```

The size is stated once, on the strip: a tab's height, its corner and its share
of the width all follow from the track's. A strip that should take the width on
offer says `stretch`, which stretches the track _and_ splits it between the tabs
— stating only the first would leave a full-width groove with the choices
huddled at its start. Arrow keys move between tabs without taking one, because a
tab swaps a panel that may be expensive to build; a surface whose panels are
cheap says `activateOnFocus`.

An accordion is that same family stacked. A row has no fill in any state — it is
a line of a list rather than a control on a surface — so the mark between rows is
the separator the rules give a list, and what moves when a row opens is the
chevron the part draws. One row is open at a time unless the root says
`multiple`.

```tsx
<Accordion.Root multiple defaultValue={['bundled']}>
  <Accordion.Item value="bundled">
    <Accordion.Trigger>Bundled assets</Accordion.Trigger>
    <Accordion.Panel>…</Accordion.Panel>
  </Accordion.Item>
</Accordion.Root>
```

A `Collapsible` is one of those rows with no list around it, so it takes neither
the line nor the row: its trigger is Base UI's, unstyled, because a lone
disclosure is opened by whatever the surface already had there — a card header, a
row of a table, a button that also says how many things are under it.

```tsx
<Collapsible.Root>
  <Collapsible.Trigger render={<Button variant="secondary" size="small" />}>
    3 files changed
  </Collapsible.Trigger>
  <Collapsible.Panel>…</Collapsible.Panel>
</Collapsible.Root>
```

**A revealed panel's padding goes on a child of it.** Base UI animates the
panel's height from a size it measures with `scrollHeight`, which counts
padding, so a padded panel is cropped by exactly its own padding under
`border-box` and overshoots by it under `content-box`. `Accordion.Panel` already
holds its prose in such a child; a caller migrating a panel that carried its own
padding moves it inwards.

A `Toggle` is a control that stays pressed, and it is **not** a `Switch`. A
switch stores a value in a form: it takes a name, answers to a `Field.Root`, can
be invalid, and is read as a setting. A toggle says an option is on _right now_
— bold, wrapped lines, this filter — so it has no name, no validity and no
message under it. Off it is a ghost `Button`, because that is what it is; on it
sinks into the well.

That is the family's one real decision, and it is the elevation rules read
carefully rather than literally. The rules give a stored state the accent — but the accent is
what a control that _already sits in a well_ becomes when it is on: a switch's
off state occupies the well, so on has to leave it. A toggle rests on nothing at
all, so the well is still free, and sinking into it is the plainest thing this
system can say about a button that went down and stayed. It also keeps a bar of
eight from reading as eight primary buttons.

```tsx
<Toggle size="small" icon pressed={wordWrap} onPressedChange={setWordWrap} aria-label="Wrap lines">
  <WrapIcon />
</Toggle>
```

A `ToggleGroup` is a set of them answering to one value, and it is **not** a
`Tabs` strip. A strip picks what a person _sees_: it is one control, so it is a
tray with one pill sliding between the choices. A set stores what is
_on_, and two of its members can be pressed at once — which no sliding pill can
say — so it has no track and each member sinks on its own. The size and the
shape are stated once on the set, the way a strip states them for its tabs.

```tsx
<ToggleGroup multiple wrap size="mini" value={visible} onValueChange={setVisible}>
  {properties.map((property) => (
    <Toggle key={property} value={property}>
      {label(property)}
    </Toggle>
  ))}
</ToggleGroup>
```

A `Toolbar` is the bar that holds them, and it draws **nothing at all**: no
fill, no shadow, no radius, not even the line a table draws. It is a row of
controls on whatever surface the product already had there. What it is for is
the keyboard — a row of eight icon buttons is eight tab stops unless something
says otherwise, so the bar is one stop, the arrow keys do the walking, and a
control that cannot be used is stepped over rather than stopped on.

`Toolbar.Button` is Base UI's, unstyled, the way every trigger in this package
is: joining the walk is all it does, and what arrives is whatever the surface
already had there.

```tsx
<Toolbar.Root aria-label="Format selection">
  <Toolbar.Group aria-label="Marks">
    <Toolbar.Button render={<Toggle size="small" icon pressed={bold} aria-label="Bold" />}>
      <BoldIcon />
    </Toolbar.Button>
  </Toolbar.Group>
  <Toolbar.Separator />
  <Toolbar.Button render={<Button variant="ghost" size="small" />}>Quote</Toolbar.Button>
</Toolbar.Root>
```

`Alert`, `Toast`, `Progress`, `Skeleton` and `Spinner` are one family as well,
and what they share is a sentence with two halves: what happened, and that it is
not finished.

An `Alert` and a `Toast` are **one message on two rungs**. An alert stays on the
page it is about, so it takes the card rung; a toast arrives over that page, so
it takes the floating one. Neither is on the modal rung: a message does not have
to be answered.

```tsx
<Alert.Root tone="danger">
  <Alert.Title>Sync failed</Alert.Title>
  <Alert.Description>The machine did not answer in time.</Alert.Description>
  <Alert.Actions>
    <Button size="small" onClick={retry}>
      Retry
    </Button>
  </Alert.Actions>
</Alert.Root>
```

A tone — `neutral`, `success`, `warning`, `danger` — is a tint and a mark, never
a fill, and **the mark is the tone's rather than the caller's**: the point of a
tone is that a person knows what kind of message this is before reading it, and
a glyph a caller chose can put a tick on a failure. The tone also decides how
urgently a screen reader is told: a failure interrupts, a confirmation waits.

A toast is that same message, reported from anywhere:

```tsx
export const toasts = Toast.createManager();

<Toast.Provider manager={toasts} label={t('toast.region', 'Notifications')}>
  <App />
</Toast.Provider>;

toasts.add({ title: 'Sync failed', description: 'No answer.', type: 'danger' });
```

`Toast.Provider` renders the viewport itself, so a surface wraps its app once
rather than keeping a provider, a portal, a viewport and a list in step. The
viewport takes no pointer, so the page under a toast stays usable; each toast
takes it back for its own close button. Each toast also excludes its card from
Electron's native window drag region, so controls remain clickable where the
portalled card overlaps the titlebar; gaps between cards do not claim that region.
Toast presses stay within the notification surface so they do not dismiss a mobile
conversation drawer underneath. Mouse hover pauses auto-dismiss; touch release or
cancellation resumes it, and compatibility mouse events do not count as hover.

The other half is the wait. A `Progress` is a well-rung track with `accent`
running in it, because the rules give that colour to live state and name the
running indicator by name; a bar with **no value** is not a bar at zero but the
same track with a band crossing it. A bar that reports an outcome takes that
tone, and one that measures rather than progresses takes `neutral`:

```tsx
<Progress value={used} max={limit} tone={nearLimit ? 'danger' : 'running'} />
<Progress value={null} label="Indexing the worktree" />
```

A `Skeleton` takes a gray, which is what the rules reserve them for — a thing
with no role yet — and it takes its room as props rather than classes, because a
size passed as a class lands in a specificity fight with the shape's own height.
`width` and `height` are independently optional: numbers are pixels and strings
are CSS lengths. An omitted dimension keeps the shape's default sizing, so a
width-only line keeps its text-line height; an explicit `0` is applied. Updating
either prop replaces that dimension; removing it clears the previous size and
restores the shape's default sizing.

`shape="bar"` keeps the line’s default height and `radius.mini` bottom corners,
with 3px top corners. `shape="tile"` uses 20% corners without a default height or
aspect ratio; the caller states any square-cell constraint. Both use `corner.shape`.
`inline={true}` makes the placeholder an inline block; false or omission adds no
display override. Existing shape, dimension and animation behavior is unchanged.

`shape="ring"` keeps a transparent centre, square aspect ratio and round contour.
Its optional `strokeWidth` accepts pixels or a CSS length; omission uses 2px,
explicit zero removes the contour and removal restores the default. It has no
effect on other shapes. The contour reads the existing feedback Skeleton pigment;
a local override inherits into descendants, so review every child reader before
using it. The group is exported at `@lody/ui/feedback/feedback.tokens.stylex`.

A `Spinner` is drawn in `currentColor`, so the one inside a ghost button takes
the button's ink; it is called a spinner rather than a loading, because it is the
mark and not the state, and where it goes is the surface's decision.
Its `size` selects the named 16/20/24px steps. An optional `diameter` overrides
both dimensions of the turning wrapper: numbers are pixels and strings are CSS
lengths, including expressions that read the host's local spacing variables.
An explicit `0` applies; removing the prop restores the named size. SVG `width`
and `height` attributes still belong to the glyph, which fills that wrapper.

```tsx
<Skeleton shape="circle" width={32} height={32} />
<Skeleton width="60%" />
<Spinner diameter="calc(var(--spacing) * 3.5)" label={null} />
<Button variant="secondary" size="small">
  <Spinner size="small" label={null} />
  Saving
</Button>
```

`Table` and `Pagination` are one family too, and what they share is a list that
did not fit: the rows, and the way to the rows that are not on screen.

A table is **the one part of this package with no surface of its own** — no
background, no shadow, no radius. It is rows on whatever the surface around it
already was, so a card holding one keeps owning its edges, and the one thing it
draws is the edge the rules give a list: `separator`, between one row and the
next. The head takes that line too, because the row after it is the first
record; the last record draws none.

**A column is stated once.** That is the whole design:

```tsx
const columns: TableColumn<Session>[] = [
  { key: 'name', header: t('sessions.name'), cell: (s) => s.name, width: 220 },
  { key: 'agent', header: t('sessions.agent'), cell: (s) => s.agent },
  {
    key: 'turns',
    header: t('sessions.turns'),
    cell: (s) => s.turns,
    numeric: true,
    sortable: true,
  },
];

<Table
  columns={columns}
  rows={sessions}
  rowKey={(session) => session.id}
  sort={sort}
  onSortChange={setSort}
  selected={selected}
  onSelectedChange={setSelected}
  onRowPress={(session) => open(session.id)}
  maxHeight={320}
  empty={t('sessions.none')}
/>;
```

How wide a column is, which way it aligns, whether it holds figures, whether the
table can be ordered by it, what a totals row holds under it — all facts about a
_column_, and a column written twice (a name in the head, a cell in every row) is
a fact that can drift. Both surfaces in this repository that drew a table before
this wrote their column template as a literal `grid-cols-[…]` string in the
header and again in the row, by hand.

Everything else follows from having them in one place:

- **Ordering** is one column at a time, on the root rather than per column, so
  two columns wearing the arrow is a state that cannot be expressed. The arrow
  and `aria-sort` are the part's; the **rows are never reordered** — a server
  sorts, a comparator breaks ties, a page is one slice of many.
- **Selection** is a tick first. `aria-selected` belongs to a row in a grid, so
  the table puts a `Checkbox` in the row — what a person presses and what a
  screen reader is told — and derives the box over that column: none, some
  (`mixed`), or all. A selection reaching past the rows on screen survives a
  select-all.
- **`maxHeight` and a head that stays are one decision**, because a head that
  scrolls out of its own box is not something a surface would ask for. A head
  that stays is no longer a row but a band over them, so it takes the region
  rung; a transparent one has the records painted through the column names.
- **The pointer is answered only where `onRowPress` says something happens.**
  The Radix table this replaces lit every row, and its one caller had to turn
  that off with a class. A pressable row takes the keyboard with it: Enter and
  Space press it, and it rings where the keyboard is.
- **`empty` crosses every column**, including the one the boxes are in — a count
  only the table knows.

**A table too narrow for its columns becomes a list of records**, each a stack of
label-and-value lines, with the label being the head's own words. It asks about
_its own_ width rather than the window's — a table in a 360px side panel on a
27-inch screen is narrow — so it is a container query, and a table whose columns
must stay a grid says `stack={false}`.

The parts are exported for a table that is **not** a list of records — a
two-column list of facts, or markup produced from a Markdown document:

```tsx
<Table.Root size="large">
  <Table.Body>
    <Table.Row>
      <Table.ColumnHeader scope="row">{t('summary.agent')}</Table.ColumnHeader>
      <Table.Cell>{agentName}</Table.Cell>
    </Table.Row>
  </Table.Body>
</Table.Root>
```

`Pagination` is one control rather than a kit of parts, because the part a caller
would otherwise assemble is the one that is easy to get wrong — which pages to
list out of nine thousand, and where to admit the rest are missing:

```tsx
<Pagination page={page} pages={pages} onPageChange={setPage} />
<Pagination layout="compact" jump page={page} pages={9214} onPageChange={setPage} />
```

The window is one width from the first page to the last, so the buttons do not
move out from under the pointer, and a gap is drawn only where it stands for more
than one page. Where the pages are too many to list, `compact` says where you are
instead — and `jump` lets a person type it, committing on Enter or on leaving the
field rather than on every keystroke, since typing 4-5 through a pager that
navigates as you type visits page 4 on the way to page 45. Every word it says is
one `labels` prop, so a surface translates all of them or none.

A `Card` is the elevation ladder's card step made a component, and its parts are
a Dialog's: what separates a panel that owns the window from a block that owns a
region of a page is the rung and the heading step, not what either is made of.
It takes the same `headline` a dialog's title does, because the rules reserve
`title` for a page that is a page.

```tsx
<Card.Root>
  <Card.Header>
    <Card.Title as="h2">Worktree setup</Card.Title>
    <Card.Description>Commands that run once, before the agent starts.</Card.Description>
  </Card.Header>
  <Input placeholder="pnpm install" />
  <Card.Footer>
    <Button variant="ghost" size="small">
      Reset
    </Button>
    <Button size="small" onClick={save}>
      Save
    </Button>
  </Card.Footer>
</Card.Root>
```

A card **does not nest**: two of them one inside the other are the same fill
twice in the light palette, where the card rung and the page are one white. A
block inside a card is the region rung, which a surface lays out. And a card
renders no control of its own — `interactive` marks it as the pressable thing
and answers the pointer with `card.hover`, while the button or the link stays
the caller's, because what a press does is a product decision.

A `Badge` is a standing fact about the thing beside it, and the one part of this
system on **no rung**: it sits on a page, a card, a menu row or a modal panel,
so it takes no background from the ladder. Its tone is a _film_ of that tone
over whatever is underneath — 8% of `label` for neutral, 14% of its own colour
for the rest — **and its word carries that tone as well**, as the tone pulled
halfway to `label`.

The raw tone cannot carry it: `warning` is 2.8:1 on a near-white surface, a
colour for a 16px mark rather than for 11px text. Half the distance to the ink
keeps the hue and gains the contrast — 5.2:1 at the worst, on every rung in both
palettes — and the word is the mark a person actually looks at on a 20px chip.
The four words land 0.097 apart in oklab at the closest in the light palette and
0.048 in the dark, against 0.019 and 0.026 for the films under them. In the dark
palette that is the whole difference: `accent` is a pale peach there and
`warning` an amber, so their films are two brown washes and their words are a
peach and a gold.

A neutral badge has no tone to carry, so its word is `label` — which is also the
ink the other four are pulled toward, and not `secondaryLabel`: the word sits on
the film rather than on the page, where `secondaryLabel` measured 3.4:1.

```tsx
<Badge>Plus</Badge>
<Badge tone="running">Opening Lody Desktop…</Badge>
<Badge tone="danger">Failed</Badge>
<Badge icon={<Laptop className="h-3 w-3" />}>macOS</Badge>
```

The tones are the four a message reports plus `running`, which `Progress` adds
for the same reason: something being reached is live state, which is what
`accent` is for. There is no hover, no focus ring and no filled variant — a chip
a person can press is a `Button`. The leading box is the caller's glyph, the way
a menu row's is, and a badge neither grows nor shrinks: a surface that must cap a
long one caps the badge itself, since a chip that shrank would be clipped by a
tight row rather than by a decision.

A `Separator` is the one line the rules allow: between the rows of a list or a
table, never around a surface — that is a shadow — and never under a header,
which is a gap. It is announced rather than hidden, because a line here is never
decoration, and it carries no margin of its own: where it sits in a stack is the
surface's layout.

```tsx
<Separator />
<Separator orientation="vertical" />
```

An `Avatar` is who this is: a picture, or the letters standing in for one. It
is the second part here on no rung and the one that is not a film — what it
stands in for is opaque, so the fallback takes a **gray**, which is what the
rules reserve the gray ramp for: a thing with no role.

`ThemeRoot` binds the fallback colours to its palette. A custom product palette
scope also applies `avatarPaletteTheme` from `@lody/ui/avatar/avatar.tokens.stylex`
on the scope element so the fallback uses that palette rather than inherited
colours resolved at the document root.

```tsx
<Avatar.Root size="small">
  <Avatar.Image src={user.image} alt={user.name} />
  <Avatar.Fallback>ZX</Avatar.Fallback>
</Avatar.Root>

<Avatar.Root size="large" shape="tile">
  <Avatar.Fallback style={{ backgroundColor: hueFor(workspace.name) }}>L</Avatar.Fallback>
</Avatar.Root>
```

Five rungs — 16, 20, 24, 32 and 64 — and **the rung picks the letters**. That is
the whole reason the size is a prop: the deleted implementation had one size,
and each of its twenty call sites stated the box and the type step separately
(`h-5 w-5 text-[9px]`, `h-7 w-7 text-[11px]`, `h-16 w-16 text-xl`), which is two
facts a surface had to keep in step and eight different answers about what two
letters in a circle means. Two initials want `small` or larger: at `mini` a
circle is a face where an icon would otherwise be, and a picture or a mark is
the better answer — two capitals fit it only just. Which of the image and the fallback is on
screen is Base UI's, read from the image's own loading status, so a surface
writes both and never writes the condition.

A person is a `circle`, a thing is a `tile`: a circle around a logo is a crop,
and the mark inside one was drawn square. The tile's corner follows the rung
from the radius-by-size table rather than a token of its own. A surface with an
identity colour for the thing — a hue derived from a workspace name, so the same
workspace is the same colour everywhere — passes it as a `style`, because which
hue belongs to which name is a product fact and not a token.

A `Kbd` is a key on the keyboard, and a `KbdGroup` is the chord it is pressed
in.

```tsx
<Kbd>esc</Kbd>
<KbdGroup>
  <Kbd>⌘</Kbd>
  <Kbd>K</Kbd>
</KbdGroup>
```

It is a gray for the same reason: a cap stands for a piece of hardware rather
than for anything on the screen. It is never a control — no hover, no focus
ring, no pressed state — and it is not a menu row's shortcut, which the rules
give plain trailing metadata instead, because a column of chips down a menu's
right edge turns a quiet list into a keyboard diagram. A cap is for the surfaces
where the keys are the subject: a command palette, a shortcuts sheet, a tooltip
that teaches one.

A cap standing on a `Tooltip` is the same cap: the tooltip is on the floating
rung, so the cap stands on a raised surface as it does in a command palette, and
nothing re-declares what it is made of.

The state mapping every control in this family shares — rest, placeholder,
focus, invalid, disabled, checked, selected — is in
[token rules](src/tokens/RULES.md#fields).

The intended behavior is specified in [Shared UI primitives](../../specs/ui-primitives.md).
The integration decision is recorded in the
[UI Button migration takeover note](../../.agents/notes/implemented/architecture/2026-09-08-ui-button-migration-takeover.md);
the field family and the Tailwind field concepts it replaces are recorded in the
[UI field primitives note](../../.agents/notes/implemented/feature/2026-09-09-ui-field-primitives.md);
the menu family and the migration still owed to it are recorded in the
[UI menu primitives note](../../.agents/notes/implemented/feature/2026-09-11-ui-menu-primitives.md);
the popover, the modal rung, the tooltip and the migration still owed to them are
recorded in the
[UI overlay primitives note](../../.agents/notes/implemented/feature/2026-09-12-ui-overlay-primitives.md);
the table with no surface, the pager that shares its group, and the two Radix
files they replace are recorded in the
[UI table and pagination note](../../.agents/notes/implemented/feature/2026-09-12-ui-table-pagination.md);
the card rung as a component, the badge that is on no rung, and the one line the
rules allow are recorded in the
[UI card, badge and separator note](../../.agents/notes/implemented/feature/2026-09-12-ui-card-badge-separator.md);
the avatar ladder that picks its own letters, the key cap, and the token group
that carries an inversion across a surface are recorded in the
[UI avatar and kbd note](../../.agents/notes/implemented/feature/2026-09-13-ui-avatar-kbd.md);
the well a pressed control sinks into, the set that is not a strip, and the bar
that draws nothing are recorded in the
[UI toggle and toolbar note](../../.agents/notes/implemented/feature/2026-09-15-ui-toggle-toolbar.md);
the range that clamps itself, the shell an input builds out of its own `render`,
and the two Base UI gaps they close are recorded in the
[UI number and password fields note](../../.agents/notes/implemented/feature/2026-09-20-ui-number-password-fields.md).

The removed bridge's [cascade investigation](../../.agents/notes/implemented/architecture/2026-10-31-stylex-cascade-compatibility.md)
and [font writer investigation](../../.agents/notes/implemented/architecture/2026-11-03-stylex-font-writer-pair.md)
retain historical precedence evidence. They describe a retired adapter, not the
current styling API; present callers compose through the actual owner.

## Scroll area

`ScrollArea` uses Base UI for native wheel/touch scrolling, thumb dragging,
overflow measurement and cleanup. Its transparent track and rounded thumb use
the neutral gray ramp, shared by Menu, Select, Textarea, Table and Drawer native
scroll regions. The component's tokens own width, inset and interaction colors.
Why one native scrollbar treatment and no second scroll controller:
[UI scroll area note](../../.agents/notes/implemented/feature/2026-10-21-ui-scroll-area.md).

```tsx
import { ScrollArea } from '@lody/ui/scroll-area';

<ScrollArea className={panelHeight} viewportRef={scrollViewportRef}>
  {content}
</ScrollArea>
<ScrollArea axis="horizontal" compact visibility="scroll">
  {tabs}
</ScrollArea>
```

`axis` is `vertical` (default), `horizontal` or `both`. `visibility` is `scroll`
(default), `hover` or `always`; bars still require overflow. The track is a 12px
hit area whose thumb widens from 4px to 8px while the track is hovered or dragged. `compact` provides
a narrow track for tab strips. The viewport ref remains the real native scroll
element for virtualization, keyboard handling and scroll restoration. Root and
viewport classes/styles carry caller layout, not thumb appearance.
`contentFullHeight` lets the owned Content box fill the viewport for a full-height
fold layout. It adds no wrapper; callers keep scrolling and measurement on the same
native viewport.

`contentStyle` can constrain the content wrapper's layout, for example to allow
a horizontal tab strip to shrink to the viewport before its contents overflow.
`scrollbarClassName` carries layout or interaction constraints on both tracks,
such as hiding them during a parent frame's animation; track appearance stays token-owned.

`nativeScrollbar` is a StyleX style for existing scroll owners, including native
text controls and the popup lists that own keyboard selection. Product-wide CSS
may use the variables supplied by `scrollbarNativeTheme` from
`@lody/ui/scroll-area/scroll-area.tokens.stylex`; apply it with
`scrollbarPaletteTheme` on the palette scope. `ThemeRoot` includes both.

Native thumbs are transparent until the element carries `data-scrollbar-scrolling`
or `data-scrollbar-hover`. Install the publisher once at the app root, next to the
focus modality tracker:

```ts
import { installScrollbarPresence } from '@lody/ui/scrollbar-presence';

useEffect(() => installScrollbarPresence(), []);
```

It marks a scroll that follows the person's wheel, touch, scroll-key or
scrollbar-press input for 500ms (Base UI's pause), so app-driven scrolls stay
hidden. It also marks an element while the pointer is in its own scrollbar gutter,
which widens the thumb. Rationale: [UI scroll area note](../../.agents/notes/implemented/feature/2026-10-21-ui-scroll-area.md).

Open the gallery with `pnpm storybook` and pick _Design System / UI Gallery_.
It renders each sample once per palette and reads its values back off the
rendered nodes, so a token that changes shows its new value there without the
board being edited. A new token or primitive state lands with its board entry.

Run `pnpm --filter @lody/ui typecheck` and `pnpm --filter @lody/ui test` after
changing a primitive or token.

## Spinner language

Hosts provide translated loading text through `SpinnerLabelContext` from
`@lody/ui/spinner`. Its value updates mounted spinners without changing their
imports. An explicit `label` overrides the context; `label={null}` keeps a
decorative spinner silent. Outside a provider the default remains `Loading`.
Lody supplies `common.loading` through its product `LanguageProvider`.
