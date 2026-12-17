# Bot connector and trigger contracts

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only. Parent [automations rules](../AGENTS.md) and [Bot runtime rules](../../bot/AGENTS.md) apply.

## Storage, retention, and secrets

- `schema.ts` owns the connector SQLite schema at `BOT_CONNECTOR_SCHEMA_VERSION = 1` (`PRAGMA user_version = 1`) and rejects newer versions with `BOT_CONNECTOR_DATABASE_VERSION_UNSUPPORTED`. `OrchestrationConnection` enables `PRAGMA foreign_keys = ON`, and child tables declare `FOREIGN KEY (...) ON DELETE CASCADE`; keep `deleteConnectionRecords`'s explicit child-table deletes so pre-v1 databases stay free of orphans.
- Keep every append-only connector table bounded with per-table retention limits via `pruneRowsByLimit`: currently `bot_channel_deliveries` (2,000 per connection), `bot_trigger_turns` (2,000 settled rows), `bot_connector_seen_events` (2,000 per connection, +200 hysteresis), `bot_channel_card_actions` (500 per connection, +100 hysteresis), `bot_channel_inbound_turns` (64 per session), and `bot_connector_pairings` (50 per connection, 10-minute TTL, 5 max attempts). `bot_connector_groups` reads are capped at 64 rows per query (`pairing.ts`); any new connector table or group-discovery write path must remain bounded so recurring traffic cannot grow SQLite without limit.
- `SystemConnectorSecretStore` (`secret-store.ts`) stores credentials exclusively in the OS keyring (`@napi-rs/keyring`, Linux `secret-service`) with a 30-second timeout (`KEYRING_TIMEOUT_MS`) and fails closed when unavailable or locked. Never add a plaintext fallback, and never write connector secrets into SQLite tables, logs, or synced Workspace Flock documents.

## Lifecycle, concurrency, and disposal

- Serialize per-connection runtime mutations (sync, upsert, update, delete) and per-conversation creation with `withKeyedLock` (`dispatch.ts`).
- Track asynchronous handlers and maintenance work through `LifecycleController.track` (`dispatch.ts`). Both `BotTriggerService.dispose()` and `BotConnectionRuntime.dispose()` delegate to memoized `LifecycleController.dispose`, stopping timers and active handles and awaiting `drainInflight()` before closing the SQLite connection (note `dispose()` returns a `Promise<void>`).

## Inbound authorization and fast-ACK

- Enforce fail-closed inbound authorization (`connection-runtime.ts`, `card-actions.ts`):
  - Pairing is DM-only (`p2p`); group messages from unbound senders never issue pairing codes.
  - Unbound group access requires both `hasBoundOwner` (at least one bound identity on the connection) and `config.channel.allowedGroupIds.includes(chatId)`.
  - Interactive card actions require an enabled connection, an existing un-evicted token in `bot_channel_card_actions` (evicted by the 500-row retention cap, prior resolution, or connection cascade), matching owner or allowlisted group authorization, an unresolved `card_group_id`, and a valid non-`client_command` intent (`client_command` stays desktop-only). Before enqueueing a claimed card action, verify the Bot is not archived, the primary Bot session is active (not archived, stopped, or missing runtime), and the context session document is not deleted.
- Enforce the fast-ACK contract so transports with tight ACK deadlines (such as Feishu's 3-second WebSocket ACK) never block on slow LLM or session setup: claim SQLite inbound dedup (`claimInboundEventDedup`) or mark `bot_channel_card_actions.resolved_at` synchronously inside `withImmediate` before returning, then dispatch async processing via `lifecycle.track` (`ctx.trackInflight`). If processing throws before `pushMessageQueue` succeeds (`onEnqueued` has not fired), roll back the claimed dedup keys (and staged `bot_channel_inbound_turns` row) or call `revertClaimedCardAction`.
- Enforce trigger delegation budgets atomically inside `connection.withImmediate` in `service.ts` (`summarize_and_notify` throws `TRIGGER_NOTIFY_ONLY`; `auto_delegate` increments `bot_trigger_turns.dispatched_children` only while within `maxChildrenPerRun`, defaulting to 2).
- Proactive channel deliveries (`delivery.ts`) verify Bot ownership (`rowBelongsToBot`) and enabled connection state, require a paired owner DM chat for owner-DM targets, and claim idempotency atomically in `bot_channel_deliveries` using synthetic `context_session_id = 'trigger-delivery:<connectionId>'` and `assistant_turn_id = idempotencyKey` (`pending` to `sent`, refusing duplicate in-flight or already-sent sends).

## Built-in plugins and Feishu runtime

- Keep Feishu's in-repo implementation (`feishu-proto.ts`, `feishu-format.ts`, `feishu-api.ts`, `feishu-ws.ts`) free of `@larksuiteoapi/node-sdk` (using only Node builtins, `effect`, and the existing `ws` client) so CLI bundling and SEA builds stay small, `fetch`/proxy (`resolveProxyAgentCore`)/WebSocket factories remain injectable for proxy routing and tests, and Card JSON 2.0 plus text/Markdown chunking stay directly controlled.
- `FeishuWsClient` (`feishu-ws.ts`) owns a scoped Effect v4 `ManagedRuntime` and `Scope` so `close()` aborts in-flight handshakes, terminates sockets, and interrupts frame fibers. Keep `sendFrameOnSocket` generation-fenced (`isCurrentSocket(state, generation, socket)`) so stale sockets or delayed ACKs from an earlier connection can never transmit on a newer socket.
- `schedule.ts` is a thin 118-LOC adapter over `@lody/shared`'s `nextScheduleSlot`, `latestScheduleSlot`, `validateScheduleTrigger`, and `SCHEDULE_MISFIRE_GRACE_MS` — separate from `lib/schedules/` (which owns workspace `ScheduleRegistry` and `ScheduleStore`). It stays bound to `botId` rather than `sessionId` (surviving Bot chat resets) and sets `ephemeralContext: true` so each run executes in a fresh hidden `trigger` context archived on settlement.
- Only `feishu`, `schedule`, and `github` are registered in `registry.ts`. `webhook` (along with `linear`, `slack`, and `gmail`) remains `status: 'coming_soon'` in `CONNECTOR_PLUGIN_CATALOG` (`packages/shared/src/bot-triggers.ts`); do not expose runtime webhook execution before an implementation is registered and verified.
