# Share cards (`components/share-card`)

Parent `AGENTS.md` files also apply. `CLAUDE.md` is a symlink; edit this file only.
Intent: [chat image export](../../../../../specs/chat-share-image.md). Rationale:
[the redesign note](../../../../../.agents/notes/implemented/feature/2026-09-14-chat-share-card-fixed-template.md).
WebKit export sharpness: [rendering decision](../../../../../.agents/notes/implemented/bug-fix/2026-10-29-webkit-share-image-sharpness.md).

- `chat-share-card.tsx` is ONE fixed template, not an appearance editor: one gutter
  per band, left-aligned turns, unconditional code wrap, no prose height cap, no QR.
  Size, `mat`, backdrop and palette are the ONLY choices; none changes the layout.
- Screenshots attached to a selected turn render at the card's content width in
  message order at their natural aspect, from resolved data URLs only — the card
  never fetches, never renders a placeholder, and never shows a partial image.
  Resolution, the display-height budget and the memory ceilings live in
  `../../lib/share-card-images.ts` (wired by `../../hooks/use-share-card-images.ts`);
  `use-share-card-images.ts` binds to `sourceRuntime` (never live global workspace
  atoms), and `share-card-images.ts` decodes and validates images directly from
  blobs or `data:` URLs without `fetch('data:...')` (preserving Electron
  `connect-src` CSP) before they enter the DOM; every failure or overflow hides
  that image and keeps the rest of the card.
  Intent: [chat image export](../../../../../specs/chat-share-image.md).
- Pin both the bundled CSS variables and the StyleX product/conversation themes
  on the card's scope. CSS aliases inherited from the app root retain its resolved
  colours. Markdown dark selectors must respect `.light-scope` / `.dark-scope`.
  Rationale: [palette isolation](../../../../../.agents/notes/implemented/bug-fix/2026-10-06-chat-share-palette-isolation.md).
- Size (`chat`/`post`) sets the measure and is asked as where the image goes, never
  as a number; the device only seeds it, and decides nothing else about the image.
- `mat` is the one continuous dimension — a slider, because a live preview answers
  "how much" better than any name — seeded from size. Under `MIN_SIGN_OFF_MAT`, or
  with no backdrop, the sign-off moves into the caption and the drop shadow goes:
  a shadow needs a ground to fall on.
- Every interior dimension lives in `LAYOUT`, never in the markup. The scoped
  `CODE_CSS` carries no `!important`: the app's code styles sit in
  `@layer components`, where a layered important declaration outranks an unlayered
  one, so the wrap and the label clearance both land on the `pre`.
- `../sessions/chat-share-image-dialog.tsx` previews those four controls and two
  actions, shape row then surface row; drawer on a handset, dialog otherwise. It
  completes only on a real copy or save — `exportShareImage` reports `{ saved }`
  so a cancelled file picker closes nothing and clears no selection.
