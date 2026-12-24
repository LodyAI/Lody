# Bot UI contracts

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only. Parent [components rules](../AGENTS.md), [Inbox rules](../../inbox/AGENTS.md), and [CLI Bot rules](../../../../../apps/cli/src/bot/AGENTS.md) apply.

## Identity, visibility, and safety

- Gate every Bot-related UI entry point behind `botModeFeatureEnabledAtom` (`developerModeEnabledAtom && botModeBetaEnabledAtom`, defaulting to `false` in `atoms/settings.ts`): sidebar entries and dialogs (`loro-app-sidebar.tsx`), Bot routes (`/bots/new`, `/bots/$botId`, `/settings/bot`, plus redirects in `settings.tsx` and `use-open-settings.ts`), `LodyMemorySection` and Lody Memory creation options (`memory-setting.tsx`), `@Bot` mentions (`useBotMentionItems` in `mention-bot-source.ts`), Bot OS completion notifications (`electron-session-completion-notifier.tsx`), and the floating Inbox host/shortcut (`WorkspaceInboxProvider`, `keyboard-shortcuts-setting.tsx`).
- Read `currentUserId` exclusively from `useWorkspaceLocalAccountId()` (`@/lib/e2ee-account`) across `bot/` views and hooks; never mix parallel user-identity sources.
- Map `draft_ready` to `running` via `toRequesterVisibleCollabStatus` on every requester-visible surface (`bot-collab-request-card.tsx`, `bot-task-board.tsx`) so requesters never see unpublished review drafts.
- Gate cross-member colleague Primary Bot features (outgoing/incoming request listings, `botMentionScope="all"`, and leading `@Colleague` interception) through `isOwnPrimaryBotSession` (`bot-collab-shared.tsx`), requiring the caller's own active `primary` Bot; ordinary Sessions and non-primary Bot chats use `botMentionScope="direct"` (own Bots + workspace-shared Team Bots only).
- Keep `BotDetail` (`bot-detail.tsx`) fail-closed when `bot === null` or archived: derive `isOwner`, `canDiscoverBot`, and `canDirectChatBot` as `false`, leave `activeSession` undefined, and render `BotAccessGate` (after catalog and metadata caches finish loading) for missing, revoked, archived, or non-owner colleague Primary Bots.
- Keep empty Bot conversations unlocked for agent switching (`allowEmptyAgentSelection: true` in `bot-chat-surface.tsx`), and seed `lastReadAt` on `resetBotConversation` (`bot-session-lifecycle.ts`) while bounding `BotCollabInboxSource` by `max(lastReadAt, createdAt)` (`resolvePrimaryBotCollabReadWatermark`) so resetting a Bot never re-marks historical settled collaboration messages as unread.
- Restrict `BotExternalRef` URIs to `http:` or `https:` (via `new URL(uri)` protocol inspection, as in `isSafeExternalUrl` in `bot-task-board-model.ts`) before rendering clickable links or opening external URLs.

## Stream routing, presence, and shared primitives

- Route cross-member `bot_collab_request` cards as `assistant`-role turns (`bot_collab_request:<requestId>`) containing `{ type: 'system_notice', name: 'bot_collab_request', meta }` (`bot-collab-request-send.ts`). Keep `bot-stream-model.ts` projecting them as `kind: 'bot_notice'` and `bot-message-stream.tsx` rendering `BotCollabRequestCard`.
- Hide non-human incoming trigger turns (`author.kind` of `'agent'`, `'external'`, or `'system'`) and synthetic daemon wake prompts (watchdog and collaboration-result wakes) from Bot conversation streams, reactions, card superseding, and Bot search using `isHiddenBotUserTurn` (`bot-stream-model.ts`) / `isHumanOrLegacyMessageAuthor` rather than ad-hoc string matching.
- Read live session execution state from `sessionLiveStatusesAtom` (`@/atoms/presence`) or fresh presence entries (`findFreshSessionPresenceState`); never fall back to persisted `session.status`.
- Reuse `Tooltip` from `@/ui/armed-overlays` and `writeTextToClipboard` from `@/lib/clipboard` instead of raw browser clipboard calls or un-armed tooltip wrappers.

## Styling, bundle structure, and React hygiene

- Use StyleX exclusively for `bot/` styling. Compose shared tints and surface utilities via `stylex.props(botSurface.*)` from `bot-surface.ts`; never import raw string constants from non-`*.stylex.ts` files inside another file's `stylex.create(...)`.
- Keep heavy or shared leaves split rather than pulling them back into monoliths: keep `bot-icon-svg.tsx`, `connector-brand-logo.tsx`, `bot-stream-model.ts`, and `bot-task-board-model.ts` (including shared `formatTaskNumber`) as focused modules, and keep `BotObservabilityHeaderButton` (`bot-observability-panel.tsx`) lazy-loaded in `bot-chat-surface.tsx`.
- Keep client-side caches and `localStorage` entries bounded (`bot-composer-draft.ts` caps in-memory maps at 100 entries; `bot-read-bubbles.ts` caps at 100 sessions and 1,000 bubble keys; `bot-collab-shared.tsx` caps dismissed colleague cards at 50 Bots and 500 request IDs; `sidebar-specialist-bots-section.tsx` persists collapse booleans). Register every rebuildable `lody:*` `localStorage` cache key or prefix in `../../lib/clear-local-cache.ts` (`LOCAL_STORAGE_CACHE_KEYS` or `localStorageCacheKeyPrefixes`) so local cache clears purge stale entries.
- Keep `useOneShotBotLottie` (`bot-bubble-avatar.tsx`) `StrictMode`-safe using `lastPlaybackKeyRef` plus effect cancellation and cleanup, and never perform side effects inside render, `useState` initializers, or `useMemo`.
