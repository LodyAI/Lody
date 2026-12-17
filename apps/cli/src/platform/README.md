# apps/cli/src/platform

CLI-specific Effect platform pieces. The process layer they build on is
`@lody/shared/node/process` (`packages/shared/src/node/process.ts`). Rules:
[AGENTS.md](AGENTS.md).

| File                          | Responsibility                                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `logger.ts`                   | Routes `Effect.log*`, allowlisted annotations and Cause categories into the existing daemon logger; trace follows its opt-in sink policy and `logPrefix` adds the owner label. |
| `presence.ts`                 | Supplies presence host capabilities and the published native SDK transport, projecting safe stage diagnostics into the existing logger.                                        |
| `process-options.ts`          | Composes the official process service, injected OS boundary and CLI logger; performs no process execution or Promise conversion.                                               |
| `sandbox/types.ts`            | `ProcessContainer` contract, resource types, termination policies.                                                                                                             |
| `sandbox/noop-container.ts`   | Container without limits; tracks groups until they are empty, including after the leader exits.                                                                                |
| `sandbox/cgroup-container.ts` | Linux cgroup v2 container: limits, accounting, limit-violation detection, `cgroup.kill`.                                                                                       |

`sandbox/process-tree-registry.ts` shares group tracking between containers. It
keeps failed trees available for retry and removes only groups proven empty.
Successful command Scopes close after setup, whole-group exit and drained stdio,
so a reused Session does not retain completed commands and their output buffers.
Cgroup attachment errors fail spawn; unreadable membership fails termination.
Cleanup retains resources whose release could not be confirmed.

The pinned streams-crdt patch retains Effect's HTTP response wrapper with each
ephemeral body lease. Collecting that wrapper aborts the underlying request, so
keeping only the raw `Response` can cancel an active presence SSE connection.
The lease releases both together at EOF or confirmed cleanup.

Streams WS defaults off; cloud CLI builds can bake a default with
`LODY_LORO_STREAMS_WS_ENABLED=true` or `1` (used by nightly CLI/SEA releases),
while runtime `LODY_LORO_STREAMS_WS_ENABLED` overrides that compiled default and
explicit `webSocketEnabled` overrides the environment. The same resolved switch
covers presence, machine monitor, prompt suggestions, Machine RPC, and the
daemon's durable workspace transport (`lib/loro/streams-transport.ts`): live
reads and appends of meta, Session, Flock, ephemeral, and ordinary RPC streams
share one gateway WebSocket per workspace (`workspaceId`), while E2EE `rpcOnly`
streams use a separate `${workspaceId}:e2ee-rpc:${devicePublicKey}` pool key so
their narrowed `e2ee-rpc:` token never collides with workspace content, presence
rooms, or an older device identity (and use WS `autoCreate` instead of upfront
HTTP `PUT` stream creation when WS is enabled).
Bootstrap, catch-up and snapshots stay on HTTP and each room falls back to HTTP
on any WS failure. The native engine's encrypted rooms keep the engine's
WebSocket default unless the runtime variable is set off, which selects SSE
(`isNativeLoroStreamsWebSocketEnabled`). Short-lived CLI
commands using `withMachineRpcClient` first try the running local daemon's
`/machine-rpc-proxy` IPC route (verifying requester user/machine identity,
handling local-machine RPCs in-process, and proxying remote-machine RPCs over
the daemon's shared workspace WebSocket and response dispatcher) before falling
back to a direct client.
The main gateway and workspace pool key are separate from the retained presence
HTTP shard.
`presence-legacy.ts:createPresenceWebSocketAuthLegacy` delegates to the shared
`createLoroStreamsWebSocketAuth` bridge: `reauth` maps to `unauthorized`,
proactive `renew` forces an `unauthorized` refresh whenever the cached token
still equals `previousToken` (or the last issued token), other reasons map to
`request`, and `previousToken` survives for exact rejected-token eviction. The
actual token callback has no `status` parameter. Provider failures reject the
callback and an absent token is an error, never an anonymous connection.

The pinned `@loro-dev/streams-client` 0.17.2, `@loro-dev/streams-crdt` 0.26.2,
and `loro-repo` 0.29.2 packages implement `webSocket.url`, Repo forwarding,
per-lease WS pool auth failover, startup/outage WS recovery, wake liveness
probing (`verifyLive`), and ephemeral error self-healing; enabling the flag
remains a separate rollout step. Physical connection reuse still needs
acceptance against a live WS gateway.

### Streams request attribution

Cloud Streams HTTP requests carry optional, untrusted `X-Loro-Client` and
`X-Loro-Context` diagnostics. The shared adapter limits these to the configured
gateway and shards. Use `runtime` for the process and `entry` for the caller.
The MCP router scopes the action to the active tool. Work that survives its
return becomes background sync. An in-memory random `instance` identifies
the running JS context across rooms. Each room or adapter has its own random
`sync`. Both rotate together every 15 minutes. Workers have independent IDs.
`attempt` counts HTTP sends within that scope, including auth retries.
`cursor` describes a known reason for bootstrap. Missing fields are unknown.
Never use these headers for access decisions or add user, room or device IDs.

Local composition and usage-sharing opt-out omit the entire context header.
The stable client declaration carries only the product, runtime, platform and
versions. The CLI observes the shared preference file and checks the two
environment overrides at send time. An unreferenced file stat every 500 ms
backs up the directory watcher if the filesystem drops a change notification.
The renderer propagates preference changes to active cloud prefetch workers.
Re-enabling starts a new correlation window.
GET of the latest snapshot omits both headers so fetch can follow the 307
without passing diagnostic fields to the redirect destination.

Node can declare the stable client on WS upgrade. Browsers can only tag the
HTTP probe and subsequent HTTP reads. The local SDK patches distinguish WS
catch-up from ordinary replay without altering v1/v1.1 frames or URLs.
The installing pnpm workspace must apply the three pinned patches in
`patches/` for streams-client, streams-crdt and loro-repo until upstream
packages expose the same hooks.
