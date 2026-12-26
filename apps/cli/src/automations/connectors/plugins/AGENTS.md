# Channel connector plugins

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only. Parent [connector rules](../AGENTS.md) apply.

## Shared plugin boundary

- Keep every bidirectional IM channel implementation self-contained under `plugins/<pluginId>/` and registered through `../registry.ts` as a `ChannelConnectorPlugin` (`kind: 'channel'`). Core (`connection-runtime.ts`, `delivery.ts`, `card-actions.ts`, `pairing.ts`) and UI (`channel-connector-ui.tsx`) consume plugins exclusively through `ChannelConnectorPlugin`, `ConnectorMessenger` (`send({ target, ... })` + explicit `chatId` on every operation, implemented directly by API clients without `.bind()` wrapper shells), `ChannelConnectorPluginManifest`, and plugin-authored media error hints (`ConnectorMediaError.userHint` / `formatMediaPermissionHint`). Temporary API clients created inside `testConnection` must always be disposed in `finally`.
- Keep in-repo channel plugins free of heavy third-party platform SDKs (`@larksuiteoapi/node-sdk`, `discord.js`) so `fetchImpl`, `createWebSocket`, `now`, proxy routing (`resolveProxyAgentCore`), framing, rate limits, and `dispose()` teardown stay injectable and deterministically testable.
- Share only deep transport/media primitives under `plugins/shared/` — never a monolithic REST or formatter base class:
  - `plugins/shared/ws-supervisor.ts` owns the scoped Effect v4 `ManagedRuntime` + `Scope` supervisor, `ClientLifecycle` serialization, `terminateManagedSocket` (invariant: `removeAllListeners()` MUST immediately attach a permanent no-op `'error'` listener before `terminate()`), and `(generation, socket)` fencing across both `handshaking` and `connected` states (`isCurrentManagedSocket`).
  - `plugins/shared/http-media.ts` owns `BoundedTtlCache`, `fetchWithAbortAndTimeout`, `readResponseBytesWithLimit` (invariant: pre-check `Content-Length` AND cancel `response.body` / `reader` on cap breach so oversized responses never leak sockets), and `inspectDownloadedImage`.

## Feishu (`plugins/feishu/`)

- Control Card JSON 2.0 rendering, chunking, `pbbp2` binary framing, and binary transfers (`resources/:key?type=image|file`, `POST /im/v1/images`, `POST /im/v1/files`) directly in `proto.ts`, `format.ts`, `api.ts`, and `ws.ts`.
- Cap inbound images at 5 MB (magic-byte verified) and files/videos/audio at 100 MB (max 8 each per message) via `BotChannelMediaStore`, streaming `200 OK` downloads once under `maxBytes` before inspecting small JSON error envelopes; expand `merge_forward` child text with `attachments: []`.
- Upload outbound images (10 MB max; larger images downgrade to `file` stream) and files/videos/audio (30 MB max) via `im:resource`, keying file caches by `${fileType}:${sha256}` so `media`/`audio` to `file` fallbacks never reuse rejected keys, blocking reply-to-chat retry on `isNonFallbackableMediaError`, and wiring `FeishuApiClient.dispose()` so shutdown aborts in-flight work.
- `createFeishuConnectorPlugin.startConnection` (`plugins/feishu/index.ts`) populates `remoteBotOpenId` and starts `wsClient.start()` asynchronously without blocking startup or save RPCs (`sender_type !== 'user'` drops bot echoes beforehand, and connect failures surface via `onStatusChange` and `getRuntimeStatus()`).

## Discord (`plugins/discord/`)

- `DiscordGatewayClient` (`plugins/discord/ws.ts`) resolves `/gateway/bot`, runs jittered `OP 10 Hello` heartbeats with `OP 11` ACK liveness checks (terminating zombie sockets), prefers `OP 6 Resume` over `resume_gateway_url` on recoverable disconnects and `OP 7 Reconnect`, resets session state on `OP 9 Invalid Session (false)`, and stops immediately in `error` state on fatal close codes (`4004`, `4010`-`4014`) to avoid Cloudflare invalid-request bans.
- `DiscordApiClient` (`plugins/discord/api.ts`) enforces per-route bucket rate limits and bounded `429` backoff (never retrying `401`/`403`), attaches SHA-256 `nonce` + `enforce_nonce: true` on outbound messages, chunks text under 2,000 characters with balanced code fences, renders `ConnectorOutboundRichCard` as Embeds + ActionRow Buttons (`lody_act:<token>`, answered within 3 seconds via `UPDATE_MESSAGE` or `EPHEMERAL`), caps outbound multipart uploads at 10 MiB (`403` -> `permission_denied`, `413` -> `too_large`), and caches/refreshes inbound attachment CDN URLs.
- Inbound routing (`plugins/discord/index.ts`) enforces strict structural mention-gating (`mentions` containing `remoteBotId`, dropping bot and webhook authors), isolates threads via `groupSessionScope` (default `per_thread`), and inherits parent-channel allowlists via `authScopeIds: [threadId, parentChannelId]` and `groupScopeId: parentChannelId`.
