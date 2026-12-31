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
     of Focus; a sub-conversation (or a child Tab) gets no key at creation and
     never reorders its parent's row. Conversations without an `orderKey`, their own
     or their parent's, sort after keyed rows by stable ascending `session.id` so
     ordinary new replies never cause them to jump. Keyboard reordering is out of scope.
  2. **Later** (`稍后`): Collapsed by default (showing its count). Contains
     conversations with `snoozedUntil > now`. Sorted by `snoozedUntil`
     ascending (soonest wake-up first) when expanded. Each row displays a
     compact countdown indicator (countdown icon + `3d`, `2h`, `45m`, `<1m`)
     showing when it returns to Focus. Once `now >= snoozedUntil` (on the synced
     server clock), wake-up is derived directly from `snoozedUntil` without
     background CRDT writes: the conversation returns quietly to **Focus** at
     its own `orderKey` position (never floating to the top) and to its real
     `lastMessageAt` position in other groupings, **without marking unread** or
     bumping displayed activity time. Instead it shows a quiet amber alarm-clock
     mark (no left border), yielding to higher-priority active states (waiting,
     working, failed, real unread) and outranking the 7-day idle moon. On
     desktop, the hover info card explains "Returned from snooze" with its
     relative wake-up time while keeping the real last-message time in the
     corner. The alarm mark clears when opened (`lastReadAt >= snoozedUntil`),
     manually moved/restored, re-snoozed, or settled, and otherwise fades
     automatically after 24 hours. Real `lastMessageAt` and user-reordered
     `orderKey` are never overwritten by another device.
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

### Sub-conversations

A parent and the conversations under it are one unit of work, so the parent alone
decides where they are listed. The place is derived when the list is computed and
never stored on the sub-conversation; Later, pin and section values an earlier
version stored on one no longer place it.

- A sub-conversation is listed under its parent (one visual indent level) in
  whatever place the parent has: Focus, Later, Pinned or a named section.
- **Settled is the exception, on either side.** A settled sub-conversation is in
  Settled while its parent stays where it is. The desktop sidebar lists it there
  under a dimmed placeholder of that parent, so it still reads as the parent's. The
  placeholder is not a conversation of the section: it is not counted, archived or
  reached by keyboard navigation, shows the real conversation's info card on hover with a line
  saying it is not settled, and opens the real conversation. Phones (WebView, iOS and Android) render the same dimmed placeholder row and keep those settled siblings together under it (excluded from counts, batch archive, Mark all as read, swipes, menus, and drag). When the parent is settled and the
  sub-conversation is not, the sub-conversation is an ordinary Focus row. Until it
  is given an order of its own it sorts where its parent stood.
- **An approval request is never hidden by Later.** When the parent is in Later and
  the sub-conversation waits for permission, that row stands in Focus until it is
  answered, then returns.
- A sub-conversation placed by its parent offers Settle but no Later, Pin, section
  or reordering. **Detach as standalone** gives it a place of its own. A settled one
  offers Move to Focus, which returns it to its parent.
- Every surface and write planning use one parent rule: `parentConversationId` when
  set, none when it is `null` (explicitly standalone), otherwise
  `openedBySessionId`, with the recorded `openedByRootSessionId` standing in only
  while that opener is unknown. A Tab stands for the conversation that owns it, and
  an archived ancestor is passed over for its own parent. A sub-conversation whose
  parent is not in the list places itself.
- Root rows offer **Set/Change parent conversation…** and **Detach as standalone**. A
  collapsed parent's trailing status mark aggregates the highest-priority status of
  its hidden children (`Waiting > Working > Failed > Unread`), with counts in the
  hover title and screen-reader label.

### Later and Settled in every organize mode

- In the desktop sidebar's Workspace and Updated organize modes, and in every
  phone grouping (time, project, and a project's own list), snoozed
  conversations leave their normal group and appear in one **Later** section
  (only while non-empty, collapsed by default with its count, ordered soonest
  wake-up first, with countdown and clock/timer icon on placed rows only),
  immediately before one **Settled** section at the end of the list. Explicitly
  settled conversations appear in **Settled**, a single section for the whole
  list, not one per group, collapsed by default with its count, ordered newest
  settle first. Both sections name each row's project or workspace context
  (except in a single-project list).
- Their rows offer the same actions as **Later** and **Settled** in the Status
  view: **Move to Focus**, **Later**, **Settle** (on Later rows), pin, and
  Archive in the hover or swipe slot (Archive shortcut in Settled only).
- Keep one Settled header even at zero. Settling or snoozing removes any
  previous section placement.
- Conversations that are merely quiet stay in their groups with the idle mark.

### Entry points and actions

- Both the sidebar context menu and the conversation header menu (`…`)
  provide (for users with write permission on non-archived conversations):
  - **Snooze / Later** submenu with quick presets (In 1 hour, In 3 hours,
    Tomorrow morning 9:00, Next week Monday 9:00, Custom date/time) and
    **Move to Focus** when already snoozed.
  - **Settle** on every active row, or **Move to Focus**
    when in Settled.
- In every grouping, desktop hover and phone swipe offer **Settle** on writable active rows, including Pinned and named sections. Only Settled offers the **Archive** shortcut. Archive remains available in the context menu.
- Settling a conversation that shows sub-conversations asks whether to settle them
  too, because each settles on its own. Later and Move to Focus ask only about
  settled sub-conversations; the others follow without a question or a write.
  Contained Tabs follow their owner and are never written separately. Dragging into
  Focus restores only the dropped row and what follows it.
- Sending a message in a snoozed or settled conversation clears its
  `snoozedUntil` / `settledAt` state so it returns to Focus.
- Dragging a row in Focus leaves untouched expired-snooze rows in place
  without rewriting their keys or snooze fields. Dragging a row from Later,
  Settled or the Pinned area (which unpins it) into Focus restores it at the
  dropped `orderKey`, and Move to Focus restores it in place. Dragging a woken
  row, Move to Focus, opening the conversation, sending in it or settling it
  clears its `snoozedUntil` (or advances `lastReadAt`) and records
  `focusRestoredAt`, immediately dismissing the woken alarm mark and resetting
  the 7-day idle grace.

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
  Settled rows. Across WebView, iOS and Android, Settled rows also offer Move to Focus.
  On every platform, Pinned sections (default and named), active Time buckets, and Project buckets preview 5 top-level roots behind incremental "Show more" / "Show less" (Desktop Updated flat list and Settled preview 20 top-level roots; Focus, Later, and Search never cap). Active section headers on mobile WebView, iOS, and Android expose a ⋯ menu matching Desktop (Mark all as read scoped to the full section, New chat on Project/Chats buckets, Archive older than 30/7 days or all on Settled and Archive chats on Project buckets with confirmation, plus Pinned section management).
  Later opens a bottom sheet with the presets and a custom date and time.
  Settle and Later confirm with an Undo notice; Undo is a phone affordance and the
  desktop sidebar has none. The conversation page's "…" sheet carries the same
  status actions.
- The phone WebView matches the desktop sidebar: the menu offers Settle on any
  pinned row (settling unpins it, and Undo restores the pin); the trailing swipe
  offers Settle in every active section and Archive in Settled. The menu offers **Set/Change parent conversation…** and **Detach as
  standalone** on root conversations; a folded parent row aggregates its hidden
  children's status (`Waiting > Working > Failed > Unread`) with counts in its
  title and screen-reader label. A nested row cannot be dragged away from its parent.
  Outside the Status grouping, rows other than the Settled section's keep their
  swipe actions only.
- The native clients' previous status grouping (Needs you, Running, Finished, Pull
  requests, Idle) is replaced by these tiers.
- Native clients have no live session presence. They treat a conversation as
  working or waiting for approval from its synced status, so a snoozed or settled
  conversation waiting for approval can sit in a different tier there, and a
  quiet running conversation can show the idle mark, for a short time.
- The native clients use the same versioned layout and command vectors.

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
- Encrypted workspaces on the native iOS and Android clients. The phone WebView supports them.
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

Executed validation: the golden vectors (16 layout and 49 command cases) in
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
