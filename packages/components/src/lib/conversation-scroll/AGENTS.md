# Conversation scroll engine

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only. Parent rules apply.
Design, invariants I1–I8 and the coverage lemma:
[scroll-engine note](../../../../../.agents/notes/implemented/architecture/2026-09-27-conversation-scroll-engine.md).

- `controller.ts` owns the transaction logic and stays free of React and the DOM; it
  reaches both only through `ScrollHost`. `input-state.ts` owns the explicit
  `InputState`, `TouchAdapterState` and `decideOriginShift` state machines; never
  split touch, momentum, tail or shift ownership back into ad-hoc booleans. The
  adapter is `components/ai-gui/conversation-list/engine-conversation-scroller.tsx`.
- The engine is the viewport's ONLY programmatic `scrollTop` writer and owns the rows
  container's height. Never add another writer, `scrollTo`/`scrollIntoView` on the
  viewport, or a style that lets rows change the scroll range. Consumers go through
  `ConversationListHandle`.
- Every written position is derived from an anchor (`read`, `follow`, `sent`, glide
  frames interpolate `screenY`). Layout compensation in `read` is relative
  (`scrollBy`), navigation absolute.
  On iOS hosts, read compensation during touch scrolling or overscroll shifts the
  content origin (up for growth, down for shrinkage) instead of writing the
  offset. The gesture ends at native `scrollend` or the adapter's bounded idle
  watchdog (150ms without post-lift scroll or without native `scrollend`, 300ms
  after native scroll events on `scrollend` hosts); without native `scrollend`, a
  late first fling frame reopens it within 1s, never from an own-write scroll echo
  or after shift absorption. Absorb the shift once the gesture has ended in bounds,
  on cancellation or navigation, when a new touch or active drag hits physical zero
  in bounds with a positive shift, or when a shrink shift's gap above the first row
  would come within one overscan of `min(sampled, target)`; a follow intent keeps a
  boundary-safe shift mid-gesture ([decision](../../../../../.agents/notes/implemented/architecture/2026-09-27-conversation-scroll-engine.md#explicit-touch-and-shift-state-machines-2026-12-05)).
  `isSettled()` never skips a commit while a pending shift requires absorption, and
  `writePhase` refreshes sampled baselines before requesting a coverage commit.
  Snapshot `contentTop` includes the shift.
  Handle offsets, sizes and `onScroll` use unshifted coordinates; `contentOffset`
  supplies their item origin. Native input checks use physical offsets.
  Relative writes use the raw host offset as their baseline, while anchors and
  movement use bounded offsets; elasticity alone must not cause a write.
- The WebKit DOM adapter commits `overflow-y: hidden` around relative compensation
  and restores the exact inline value and priority in the same task. Content stays
  painted; releasing native ownership may cancel in-flight input or momentum.
- A transaction ends within two passes of at most two supplementary commits;
  `lastObserved` records only covered positions, and `onScroll` fires only for those.
  A React re-render that did not change the list must not start a new cycle (that
  layout-effect `onScroll` → setState loop is React #185). Never add timers, frame
  retries or a hidden/reveal gate; the viewport is never hidden. The touch tail
  only ends input; it never retries layout.
- The synchronous commit budget spans row changes and transaction restarts. Its
  microtask only resets bookkeeping, never retries layout. Exhaustion records
  `update-loop` and throws to the message-list boundary; only explicit retry
  remounts the failed controller. [Decision](../../../../../.agents/notes/implemented/bug-fix/2026-10-13-scroll-update-loop-guard.md).
- Keep the layout contract: viewport `overflow-anchor: none` and
  `scrollbar-gutter: stable`; rows container `overflow-y: clip`; no row may use
  `content-visibility: auto` or size itself from the container or its position. Rows
  outside the fixed rows (`FIXED_ROW_KINDS`) stay at least `ENGINE_MIN_ROW_PX`; a new
  zero-height row kind joins that list.
- A viewport without a layout box (`display: none` tab, collapsed panel) pauses the
  engine through the scroller's `hidden` prop, fed from the host's `isVisible`: no
  transaction, measurement or `onScroll` until shown, then the kept intent is written.
  A host that keeps a stream mounted off screen must pass it. Restored `SavedSizes`
  and pre-hide sizes are warm estimates only: `Geometry` advances its measurement
  epoch on mount, reshow and layout-version changes so mounted rows are synchronously
  re-measured from the live DOM before paint, while `snapshot()` preserves
  version-matching sizes for unmounted offscreen rows.
- Reading anchors are separate from React row keys: resolve through `anchor.ts`
  rules, never by list index. Exact/identity matches (rules 1–3) preserve `offsetPx`
  and `screenY`; fallbacks (rules 4–7 or missing fixed rows) align to `offsetPx: 0`
  and `screenY = 0` so a disappeared disclosure never pushes the fallback row down to
  expose earlier turns. A row rendering several turns lists the others in
  `groupTurnIds`, or a grouped anchor falls back and can loop with hydration
  ([decision](../../../../../.agents/notes/implemented/bug-fix/2026-10-17-grouped-creation-record-anchor.md)).
- Manual disclosures release follow and anchor the clicked header at its screen
  position. Only mobile expansion with entirely invisible details may reveal up
  to 96px. Temporary reply room is bounded by one viewport, persists with `read`
  state (`replyRoom` / `disclosureSpace`) across unmount/remount so commit 0 does
  not clamp upward, stops growing on reader movement, keeps its disclosure tag
  while non-zero so the return FAB remains available, and shrinks as content
  grows or the reader scrolls; layout changes must not re-arm follow.
- Explicit `scrollToBottom()` clears disclosure reply room and jumps to the real
  bottom even while `isSuppressed()` is true, then settles in `read` mode at the
  bottom so subsequent streaming does not pull a suppressed reader. Likewise, a
  `sent` handoff (`needed <= 0` or overflow) releases to `read` at the current
  position instead of following while suppressed.
- Upward conversation touch input releases follow before the first scroll event;
  post-touch momentum is reader input too. Touch listeners run in the capture
  phase, and `touchcancel` after conversation movement ends the drag like
  `touchend`. Taps, pinches, horizontal gestures, cancelled touches without
  movement and nested scrolling must not arm conversation momentum.
  Explicit follow navigation supersedes old momentum even without `scrollend`.
- Automatic follow requires conversation input evidence. Elastic offsets are
  sampled in the valid scroll range and must not trigger correction writes.
  Reaching the exact edge preserves native input; near-edge or stale-bottom
  snapping waits for `scrollend`. Outside focus, pointer input and editing clear
  old conversation evidence. Wheel/key input must be able to scroll the viewport
  in its direction; unconfirmed evidence expires 100ms after its first animation
  callback, using the injected frame clock. Body keys
  release follow only after actual viewport movement confirms their routing.
  This expiry only clears input and must never retry layout or write offsets.
  Rationale:
  [bottom ownership](../../../../../.agents/notes/implemented/bug-fix/2026-10-11-mobile-conversation-bottom-ownership.md).
- `keyed-layout/` came from Lody's removed Virtua fork with its tests; engine
  extensions are marked `Engine:`. It is engine-owned: keep its MIT `LICENSE`.
- Opening or reshowing an unread conversation feeds a render-phase `entryAnchor`
  request (never a `useEffect` jump) that supersedes stale `savedState` intent
  while keeping cached row sizes, aligns the last non-queued user row to
  `contentTop` (`align: 'content-top'`) in `read` mode (or enters `follow` at the
  bottom when `mode: 'follow'`, preserving an existing `read` intent when
  `preserveReadIntent` is set for live-working unread sessions), settles to concrete
  `screenY` once the viewport height is known so short streaming replies do not drift
  upward, and allows one live-sync re-target until any reader input or navigation
  command cancels it.
- Pointer scrollbar drags preserve their recorded gesture if `scrollend` fires before
  release and rearm follow upon pointer release (with `pointermove` `buttons === 0`
  and `window.blur` fallbacks for dropped `pointerup` events).
- Change the transaction logic only with a model test in
  `tests/conversation-scroll-engine.test.ts` (seeded sequences included) and, for
  adapter changes, `tests/engine-conversation-scroller.test.tsx`.
