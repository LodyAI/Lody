# Inbox contracts

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only. Parent [components rules](../AGENTS.md) apply.

## Context separation and external store

- Keep `InboxStoreContext`, `InboxActionsContext`, and `InboxControllerContext` strictly separate in `inbox-context.tsx`.
  - `useRegisterInboxSource` subscribes only to `InboxStoreContext` (the stable `InboxSourceStore` reference) so Inbox UI updates (open/close, filters, focus, peek) never re-render sources or trigger re-registration loops.
  - Command bridges and trigger callers consume `useInboxActions` (`InboxActionsContext`) for referentially stable callbacks without subscribing to item or UI-state updates.
  - Reactive UI surfaces consume `useInbox` or `useOptionalInbox` (`InboxControllerContext`).
- Keep `InboxSourceStore.setSource` (`model.ts`) bailing out without calling listeners or recomputing snapshots when `prev.items === registration.items` or both are empty (`prev.items.length === 0 && registration.items.length === 0`), provided `ready` and `replacesDedupeKeys` match.
- Keep `InboxSourceStore.subscribe` and `InboxSourceStore.getSnapshot` as stable instance arrow functions returning the reference-cached `InboxStoreSnapshot` so `useSyncExternalStore` never resubscribes or loops on unchanged state.

## Imports, decoupling, and code splitting

- Use relative imports inside and into `packages/components/src/inbox` (for example `./inbox-context`, `../inbox-context`, or `../../inbox/...`). `apps/electron/tsconfig.web.json` does not map an `@/inbox` path alias, so `@/inbox/*` imports break Electron renderer typechecking.
- Keep `inbox/` core (`global-inbox-island.tsx`, `inbox-context.tsx`, `model.ts`, `types.ts`) strictly decoupled from domain modules and expressed solely in terms of `InboxItem`. Domain adapters live under `sources/` (Collab, Session, Today, wired together in `workspace-inbox-host.tsx`, gated behind `botModeFeatureEnabledAtom` while Bot mode is beta) so Bot, collaboration, or session internals never leak into `GlobalInboxIsland`. Bot Inbox cards render exclusively in the standalone `BotNeedsYouDeck` (`../components/bot/bot-needs-you-deck.tsx`) backed by `{workspaceId}:bi:{userKey}` via `useBotInboxCards`, never inside `GlobalInboxIsland`; `GlobalInboxIsland` hides its collapsed pill on Bot detail routes via `hideCollapsedPill`. Incoming `pending` collaboration requests appear solely via `BotNeedsYouDeck` (private `draft_ready` review stays in `BotCollabInboxSource`). See the [first-class Bot Inbox decision](../../../../.agents/notes/implemented/feature/2026-12-30-bot-inbox-first-class.md).
- Keep Inbox inline detail views (`sources/offscreen-session-attention-detail-view.tsx` and `sources/collab-inbox-detail-view.tsx`) lazy-loaded via `React.lazy` and `Suspense` inside their source adapters so mounting the workspace Inbox shell does not eagerly pull detail-rendering code or session-doc subscriptions into the base bundle.
