# Status view

`CLAUDE.md` is a symlink to this file. Parent contracts apply. Behavior:
[Status view](../../../../specs/sidebar-status-view.md) and
[pin sections](../../../../specs/pinned-session-sections.md); design and the
cross-platform contract: [phone note](../../../../.agents/notes/implemented/architecture/2026-11-21-status-view-on-phones.md).

- These modules are copied verbatim into the native clients' shared runtime at a
  pinned commit. They import only each other, `../pinned-sections.ts` and
  `../vendor/loro-fractional-index.ts` (plus type-only `import type { SessionMeta } from '../schema'`
  in `meta.ts`), never runtime `@lody/*`, `../session-relations.ts`, React or the DOM,
  and they never read a clock or a random source: the caller passes `nowMs` and `randomByte`.
- Every surface takes the Pinned area and the Focus, Later and Settled tiers from
  `buildStatusViewLayout`, and plans Status view and pin-section writes with
  `planStatusViewCommand`. A surface must not sort, classify or plan order keys for
  these lists itself; collapse state, "Show all" folding and countdown labels stay
  with the surface.
- A sub-conversation takes its place from its parent, derived in `resolvePlacements`
  and never written; the exceptions are in the
  [Spec](../../../../specs/sidebar-status-view.md#sub-conversations). Rows report it as
  `followsParent`, and the planner refuses to place such a row separately. The Rust
  projection mirrors both in `apps/cli-rs/crates/lody-mobile-projection`. Every grouping ends with Settled, where Archive replaces the Settle shortcut.
- Attached sub-conversations never display unread, including folded groups and
  Tab rollups. Keep their activity and stored watermarks intact. Detaching
  (`parentConversationId: null`) restores independent unread even with an opener.
- The layout, command and write shapes are a JSON contract shared with the native
  runtime (including additive optional `unreadMessageAt: number | null | undefined`
  preserving tri-state `null` vs `undefined` and non-empty `collapsedChildren` on
  folded root nodes). Changing one is coordinated with that runtime and its
  vendored copy.
- `vectors/` is the golden output every consumer runs. `tests/status-view.test.ts`
  regenerates it with `vitest -u`; review the diff as the behavior change. The
  formatter skips the directory so the file stays byte-identical to the generator.
- A command the state cannot satisfy plans no writes rather than a partial set; the
  host still applies its own guard to every write it performs.
