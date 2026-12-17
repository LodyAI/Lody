# Sidebar Status View

Status: draft
Translation: current

[中文](sidebar-status-view.zh.md)

## Scenario

Users running many parallel Agent conversations lose spatial memory when the
sidebar constantly re-sorts by recency or jumps between live execution buckets
(Needs you / Running / Finished / PR / Idle). Users need a stable manual order
for active work and a clear boundary between what they are actively tracking
and what can wait or has settled.

## Behavior

### Sidebar Status view

- The sidebar's "By status" organize option is unified to **Status**
  (`状态`).
- The **Pinned** area stays at the top of the sidebar with its own Pinned
  Sections; Pinned Sections do not mix into the Status sections below.
- Below Pinned, the Status view organizes non-archived, non-pinned
  conversations into three tiers:
  1. **Focus** (`进行中`): Expanded by default. Ordered manually by
     `SessionMeta.orderKey` (fractional index, shared with Pinned). Users
     reorder Focus rows via pointer drag-and-drop (reusing Pinned's drag
     interaction and settle animation). A newly created conversation is
     written an `orderKey` below every existing key so it opens at the top
     of Focus; a conversation opened by another conversation (or a child
     Tab) gets no key at creation, renders nested under its opener, and
     never reorders that opener row. Conversations without an `orderKey`
     sort after keyed rows by stable ascending `session.id` so ordinary new
     replies never cause them to jump. Keyboard reordering is out of scope.
  2. **Later** (`稍后`): Collapsed by default (showing its count). Contains
     conversations with `snoozedUntil > now`. Sorted by `snoozedUntil`
     ascending (soonest wake-up first) when expanded. Each row displays a
     compact countdown indicator (countdown icon + `3d`, `2h`, `45m`, `<1m`)
     showing when it returns to Focus. Once `now >= snoozedUntil` (on the
     synced server clock), wake-up is derived directly from `snoozedUntil`
     without background CRDT writes: the conversation surfaces in **Focus**,
     floats to the top of Focus (below Pinned),
     and derives unread state and activity time from
     `max(lastMessageAt, snoozedUntil)`. Real `lastMessageAt`, user-reordered
     `orderKey`, and newer re-snoozes are never overwritten by another device.
  3. **Settled** (`已完成`): Collapsed by default (showing its count).
     Contains only conversations someone explicitly settled (`settledAt` with
     no newer message); time alone never settles a conversation. Sorted by
     `settledAt` descending (newest settle first) when expanded. A newer
     message (`lastMessageAt > settledAt`) automatically returns a settled
     conversation to Focus.
- **Idle mark**: a Focus or pinned conversation that has been quiet for 7 days
  (measured from the latest of its activity, an expired snooze and
  `focusRestoredAt`), is not working and is not waiting for permission shows a
  subtle, low-emphasis idle mark ("Idle", "Quiet for 7 days"). The mark is
  display only: it changes no tier, writes nothing, and any status mark
  (waiting, working, failed, unread) replaces it. It shows in every organize
  mode.
- **Logical child sessions (`parentConversationId` / `openedBySessionId`)**: Each
  conversation is classified into its own Status tier based on its own metadata.
  Hierarchy uses one parent rule on every surface and in write planning:
  `parentConversationId` when set, none when it is `null` (explicitly
  standalone), otherwise `openedBySessionId`, with the recorded
  `openedByRootSessionId` standing in only while that opener is unknown. A Tab
  stands for the conversation that owns it, and an archived ancestor is passed
  over for its own parent. When parent
  `A` and child `B` are in the same Status tier, `B` renders indented under `A`
  (capped at one visual indent level). Acting on `B` (Later, Settle, Move to
  Focus) updates only `B`; when `A` and `B` are in different tiers they appear
  independently in their own tiers, and returning to the same tier restores the
  indentation. Each row's menu reflects the tier it is rendered in, and root rows
  offer **Set/Change parent conversation…** and **Detach as standalone**. When an
  opener row is manually collapsed, its trailing status mark aggregates the
  highest-priority status of its hidden children (`Waiting > Working > Failed > Unread`),
  putting counts in the hover title and screen-reader label.

### Settled in every organize mode

- In the desktop sidebar's Workspace and Updated organize modes, and in every
  phone grouping (time, project, and a project's own list), explicitly settled
  conversations leave their normal group and appear in one **Settled** section
  at the end of the list. It is a single section for the whole list, not one per
  group, collapsed by default with its count, ordered newest settle first, and
  each row names its project or workspace context.
- Its rows offer the same actions as Settled in the Status view: **Move to
  Focus**, Later, pin, and Archive in the hover or swipe slot.
- The Pinned area is unaffected: settling a pinned conversation unpins it.
- Conversations that are merely quiet stay in their groups with the idle mark.

### Entry points and actions

- Both the sidebar context menu and the conversation header menu (`…`)
  provide (for users with write permission on non-archived conversations):
  - **Snooze / Later** submenu with quick presets (In 1 hour, In 3 hours,
    Tomorrow morning 9:00, Next week Monday 9:00, Custom date/time) and
    **Move to Focus** when already snoozed.
  - **Settle** when in Focus, Later, or a custom pin section, or **Move to Focus**
    when in Settled.
- On desktop, Focus, Later, and pinned rows in custom pin sections reveal a
  one-click **Settle** action on hover in the slot other organize modes give to
  Archive; Settled rows and the default **Pinned** section keep Archive there.
  Settling a pinned conversation unpins it (clearing `pinSectionId` while
  retaining `orderKey`) and moves it into **Settled**. A Later row's wake-up
  countdown parks at the row's right edge in neutral ink.
- Snoozing or settling a conversation only considers its visible opened
  sub-conversations rendered in the same Status partition (e.g. when the
  conversation is in Focus, only visible Focus sub-conversations; when it has
  none in that partition, Settle or Later applies directly without popping a
  confirmation modal). Moving a conversation back to Focus still asks across
  all active opened sub-conversations — apply to this conversation only, or to
  the whole opened-session tree. Contained Tabs follow their owner's bucket and
  are never written separately, matching the sub-conversation summary the
  Archive confirmation already shows. Dragging a row into Focus restores its
  opened sub-conversations with it without asking; only the dropped row gains
  an `orderKey`.
- Sending a message in a snoozed or settled conversation clears its
  `snoozedUntil` / `settledAt` state so it returns to Focus.
- Dragging a row in Focus materializes real `orderKey`s for any expired-snooze
  rows at the top of Focus so the user's explicit drag placement always wins
  cleanly. Dragging a row from Later, Settled or the Pinned area (which unpins
  it) into Focus restores it at the dropped `orderKey`, and Move to Focus
  restores it in place; its opened sub-conversations follow when included. Placement and
  restore never consume a wake-up; only opening the conversation, sending in it
  or settling it does. A placed or restored row records `focusRestoredAt` and
  keeps an expired `snoozedUntil`, so it stays where it was put and stays unread
  until it is read; a snooze still in the future is cleared on restore. A woken
  row floats to the top of Focus only while its expired `snoozedUntil` is later
  than its `focusRestoredAt`, so a new snooze floats it again when it expires.

### Phones

The phone WebView layout and the native iOS and Android clients show the same
Pinned area and the same three tiers, in the same order, as the desktop sidebar.
All three ship this; the design, its limits and what was verified are in the
[phone note](../.agents/notes/implemented/architecture/2026-11-21-status-view-on-phones.md).

- Every surface derives the list and plans its writes from one shared
  implementation. Native clients render the layout their shared runtime computes
  and never sort or classify these lists themselves.
- A long press opens the full action menu, and moving while still pressed turns
  into a drag: reorder Focus, or drop a Later or Settled row into Focus. Every drag
  outcome is also a menu item and an accessibility action.
- A trailing swipe offers Settle and Later on Focus and Later rows and Archive on
  Settled rows. On iOS and Android, Settled rows also offer Move to Focus.
  Later opens a bottom sheet with the presets and a custom date and time.
  Settle and Later confirm with an Undo notice; Undo is a phone affordance and the
  desktop sidebar has none. The conversation page's "…" sheet carries the same
  status actions.
- The phone WebView matches the desktop sidebar: the menu offers Settle on any
  pinned row (settling unpins it, and Undo restores the pin); the trailing swipe
  offers Settle in custom pin sections while the default Pinned section keeps
  Archive; the menu offers **Set/Change parent conversation…** and **Detach as
  standalone** on root conversations; a folded parent row aggregates its hidden
  children's status (`Waiting > Working > Failed > Unread`) with counts in its
  title and screen-reader label; and a nested row can be dragged on its own.
  Outside the Status grouping, rows other than the Settled section's keep their
  swipe actions only.
- The native clients' previous status grouping (Needs you, Running, Finished, Pull
  requests, Idle) is replaced by these tiers.
- Native clients have no live session presence. They treat a conversation as
  working or waiting for approval from its synced status, so a snoozed or settled
  conversation waiting for approval can sit in a different tier there, and a
  quiet running conversation can show the idle mark, for a short time.
- The native clients run the shared modules at a pinned commit. The explicit-only
  Settled tier, the idle mark, the single parent rule and the Settled section in
  other groupings reach them when that pin and their lists are updated; until
  then they still settle conversations quiet for seven days.

## Data ownership and ordering

- `SessionMeta.pinOrderKey` is renamed to `SessionMeta.orderKey` (canonical
  uppercase hex fractional index via `@loro-dev/fractional-index`). Both
  Pinned and Focus use `orderKey`; unpinning clears `pinSectionId` while
  retaining `orderKey`.
- Three optional fields are added to `SessionMeta` in Meta Flock (shared
  across workspace members; modifying shared status or Focus order requires
  write permission; per-user private status sorting is out of scope for this
  phase):
  - `snoozedUntil?: number` (epoch ms)
  - `settledAt?: number` (epoch ms; written as `max(serverNow, lastMessageAt)`
    to tolerate clock skew)
  - `focusRestoredAt?: number` (epoch ms; a placement or restore into Focus,
    which also restarts the idle mark's 7 quiet days)
  - `unreadMessageAt?: number | null` (epoch ms; drives human unread dots
    independently of `lastMessageAt`, where `null` means quiet Agent-consumed
    output and `undefined` falls back to `lastMessageAt`)
  - `parentConversationId?: SessionId | null` (mutable logical parent; `null`
    detaches as standalone, `undefined` falls back to `openedBySessionId`)
- Conversations waiting on a human permission approval always surface in
  **Focus** regardless of snooze or settle timestamps.
- The idle mark and snooze expiration wake-up are pure derived states computed
  from synced server time and metadata timestamps, avoiding background CRDT
  write storms and multi-device overwrite races.
- No new room or document type is added.

## Compatibility

- All added fields are optional on `SessionMeta`. Older clients ignore them
  and continue rendering conversations normally.
- `pinOrderKey` had not shipped; renaming it to `orderKey` requires no data
  migration.

## Out of scope

- Keyboard reordering of Focus rows.
- MCP owner directory tools (deferred to a separate change).
- Drag-to-reparent sidebar gestures (parent changes use menus and the searchable picker dialog in this phase).
- Per-user private Focus ordering or per-session LoroDoc scratch pads / Today
  outliner (tracked for a later experimental phase).
- Encrypted workspaces on the native iOS and Android clients, which do not open
  encrypted workspaces at all yet. The phone WebView supports them.
- Live session presence on the native clients.

## Evidence

Implementation:

- Shared schema, ordering & unread summary: `packages/shared/src/schema.ts`,
  `packages/shared/src/pinned-sections.ts`,
  `packages/shared/src/live-activity-summary.ts`
- Status layout, write planning, snooze countdown & golden vectors:
  `packages/shared/src/status-view/`
- Read receipts: `packages/components/src/lib/session-read-receipt.ts`
- Parent rule: `resolveStatusViewParentRowId` in
  `packages/shared/src/status-view/opened-by-tree.ts`, used by
  `packages/components/src/lib/session-opened-by-tree.ts`
- Sidebar rendering, DnD, menus & actions:
  `packages/components/src/components/sidebar-updated-session-list.tsx`,
  `packages/components/src/components/sidebar-navigation-model.ts`,
  `packages/components/src/components/sidebar-row-shared.tsx` (idle mark),
  `packages/components/src/lib/sidebar-status-group.ts`,
  `packages/components/src/components/loro-sidebar.tsx`,
  `packages/components/src/components/loro-app-sidebar.tsx`,
  `packages/components/src/components/sessions/session-chat-interface.tsx`,
  `packages/components/src/hooks/use-session-actions.ts`,
  `packages/components/src/atoms/doc-meta.ts`,
  `packages/components/src/atoms/sidebar-state.ts`
- Storybook:
  `packages/components/src/stories/SidebarStatusView.stories.tsx`
- Phones: `packages/components/src/components/mobile/` (WebView); the native
  shared runtime and lists in the `apps/mobile/ios` and `apps/mobile/android`
  submodules.

Executed validation: the golden vectors (13 layout and 39 command cases) in
`packages/shared/tests/status-view.test.ts` and against the desktop and phone
adapters in `packages/components` (the earlier 38 command cases also ran in the
pinned iOS and Android runtime tests); the Storybook
end-to-end suite `packages/components/tests/e2e/sidebar-status-focus-drop.spec.ts`
(7 cases; six pass on a warm Storybook, and the hover end-slot case is flaky at
the base commit as well); the phone WebView in Storybook on the iOS Simulator and the Android
emulator, and with real touch input in Chromium; the native lists with the offline
fixture on the iOS 26.5 and 27.0 Simulators and a Pixel 8 / Android 16 emulator.
Not verified: physical devices, iOS 16.4–17.3 runtimes, a signed-in cloud workspace
on the native clients, the Android `/api/time` read against staging, the desktop app
writing to a real replica, a real encrypted Guest session and the hosted gateway
admitting the encrypted writes, VoiceOver on a device, and the Capacitor-packaged
app. The explicit-only Settled tier, the idle mark, the Settled section in every
organize mode and the phone parity actions were verified with unit tests and
Storybook only, not on a simulator, an emulator or the desktop app. Known gap: on iOS and Android a teammate's local-project conversation offers
no status actions, because the native runtime cannot read whether the project is
shared; desktop offers them when it is. Details: the
[phone note](../.agents/notes/implemented/architecture/2026-11-21-status-view-on-phones.md#verification).
