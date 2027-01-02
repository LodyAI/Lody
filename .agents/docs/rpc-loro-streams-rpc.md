# Loro Streams Machine RPC map

Internal map for `@lody/loro-streams-rpc`. The package `README.md` is the npm
front page and stays a user-facing document, so this directory index and the
cross-repository seam live here instead. Binding rules stay in
[`packages/loro-streams-rpc/AGENTS.md`](../../packages/loro-streams-rpc/AGENTS.md).

Workspace/machine-level JSON RPC over Loro Streams. Code Collab v2 uses it as
ordinary Machine RPC; the old session-scoped Code Collab Host RPC ingress has
been removed.

`machine/sorbet-control` is available to shared members only in ordinary
workspaces whose target advertises `sorbetRemoteRpc`. It accepts the closed
Sorbet management DTO set, not arbitrary method names. A prepare/execute
handshake seals both DTO and result to one-time `rpc-secret` keys before they enter the
shared streams. Encrypted workspaces continue using the owner-verified E2EE path.

### `rpc-secret`

`rpc-secret` seals Machine RPC secrets that must not sit in plaintext in retained
streams, using an `@lody/e2ee-core/protocol` X-Wing sealed box
(`XWING-HPKE-CHACHA20POLY1305`; wire labels `rpc-secret-*-v2`). The P-256 v1 format
is removed and has no fallback; the layout is documented in
`packages/shared/src/rpc-secret.ts`.

- A daemon advertises `rpcSecretV2` in `MachineMeta.protocolCapabilities`. A client
  calls `requireRpcSecretPeer` before any feature that needs it; a daemon without the
  capability, or a runtime without the X-Wing WebAssembly module, fails with
  `rpc_secret_peer_unsupported` ("Update Lody on that machine") and nothing is sent.
- Caller-generated `responseKey`s are X-Wing keys. Daemon-generated keys (Sorbet
  `prepare`, ACP authentication `start`) are requested with `rpcSecretVersion: 2`; a
  daemon refuses either request without it.
- Encrypted workspaces carry `rpc-secret` only inside `machine/acp-interaction`, whose
  schemas accept v2 alone (`e2eeAcpInteraction` v2); both sides refuse v1. The other
  flows are ordinary-workspace only: `machine/sorbet-control`,
  `session/automation-control`, `ios-simulator/control` and
  `android-emulator/control` viewer URLs, and ACP authorization codes and
  authentication input.
- The automation and preview `responseKey` is part of the intent the hosted backend
  signs, so the hosted backend must accept v2 keys before clients send them.

## File responsibilities

- `src/rpc.ts` — method schemas, request/response stream helpers, client transport,
  Code Collab v2 payload envelope helpers, request TTL/trace context, and typed
  request helpers.
- `src/live-mode-policy.ts` — SSE-first live transport selection with the bounded
  long-poll fallback and its diagnostics.
- `src/machine-rpc-server.ts` — CLI-side request loop and dispatch to machine/session
  handlers.
- `README.md` — package front page: Code Collab v3, encrypted dispatch, deadlines and tests.

## Request scheduling

Ordinary handlers have a shared execution pool (default 16) and bounded admission
(default 128, including active tasks). History writes, including immutable input
acceptance, have four reserved execution slots; control methods have four more.
Each foreground pool admits at most 128 active/queued tasks. Batch intake examines
control and write requests first and acquires handler permits inside tracked tasks.
A full ordinary pool never waits at intake: excess requests get a protocol busy
response through another bounded four-slot pool. At most 128 busy responses are
retained; further overload is logged and left to the caller's timeout/recovery.
No overload result proves the outcome of an earlier duplicate dispatched write.

The plaintext client repeats a request append after a gateway 502/503/504 only
for the pure reads `machine/status`, `machine/ping`, `machine/preview-control`,
and `session/preview-status`, using the shared short
backoff in `@lody/shared/transient-gateway` while the request deadline allows.
Every other method fails at once: a 502/504 can follow an append that was
delivered, and the plaintext server does not deduplicate requests. The backoff
covers a brief gateway fault; a longer outage is left to the caller, as in the
batch update dialog, which retries its status reads for about a minute.

Local Electron history reads instead use their own pool (at most eight active
sessions) in `MessageProcessor`. Writes remain ordered on the session writer lane.
Remote RPC calls the history handlers directly. Stop prevents queued handlers from
starting; already-started raw work retains its task/permit until it settles.
[Incremental recovery and scheduling decision](../notes/implemented/bug-fix/2026-10-16-roost-incremental-history.md)
records boundary tests and limits; none is a live-service latency measurement.

Roost advertises `sessionHistorySubscription`. An owner-encrypted
`session/history-subscribe` sends the initial durable checkpoint and then further
publications on the same reply stream as the owner commits. A lease lasts up to
45 seconds or 64 publications. The client budget is 55 seconds. An idle owner
parks on Native commit observation outside read capacity, SQLite and the writer
lane. Each transport has bounded admission, with 128 active subscriptions
across the daemon. Owner reads serialize per session with eight active sessions
across the daemon. A separate close lane uses
`session/history-unsubscribe` with the original reply stream and read proof.
Owner shutdown aborts active leases.

Each publication rechecks current ordinary history read access before delivery.
A coherent delta up to 16 KiB can accompany the checkpoint. The reader applies it
only at its exact cache base and window. Missing, oversized or unusable deltas
use the existing `readChanges` path, which handles expired checkpoints by staging
a new bounded page, including a new generation with a lower revision. Each reader
adopts an owner-confirmed shared cache checkpoint in its own view before skipping
repeated publications. Reconnection starts at the last cached checkpoint. The
native mobile runtime consumes the reply stream over Streams long-poll. It
withdraws live readiness on subscription failure and restores it once the
owner-confirmed checkpoint is readable in the transcript. Local
Electron uses the same publication contract over `session/history-subscription`
and needs no network grant. See [peer observation](../notes/implemented/bug-fix/2026-10-16-roost-peer-reader-readiness.md).

## History readiness and error provenance

History RPC verifies session identity, owning machine and the persisted Roost backend
before opening storage. Its CLI readiness kernel subscribes and snapshots at one Repo
boundary; missing/partial metadata waits for that session only, with a ten-second
deadline and cancellation on shutdown. Confirmed foreign/deleted owners fail immediately.
This handles metadata and request streams arriving independently without a Repo-wide flush.

History failures projected by the client retain `rpcFailure` provenance, code, request
ID and target machine. It is a client-only field, never part of an encrypted history
result. Request append failures and response timeouts are transport failures with
potentially unknown write outcomes; the renderer does not send users to owner-local
storage logs for them. Owner storage errors keep their existing safe diagnostic string.
Server metadata refusals keep a stable RPC error code and log request-correlated,
content-free ownership context. No failure authorizes replay or backend fallback.

The request stream can replay unexpired requests after server restart. The CLI saves
history precondition refusals in a separate machine-local SQLite store before replying,
then returns that saved refusal on replay even if metadata became ready. Records bind
workspace, machine, request ID and a hash of the complete request; they contain no history
payload or credentials and expire with the original request. A new request ID can retry.
Writable history requires this injected store, and lookup/save failures fail closed.
Identical concurrent history requests share one handler; conflicting reuse of an ID is
rejected. Expiry and server stop are checked again after metadata readiness, before
history handoff. Dispatched write outcomes retain their existing recovery policy.

`sessionInputAcceptance` version 1 adds `accept_input` and the read-only
`inputAcceptance` query. The source keeps the original prepared input and target;
the owner binds its immutable fingerprint to the history mutation atomically.
An absent query result remains unknown, but delivering that identical input
again is safe because the receipt wins over current placement. The CLI searches
retained history generations before accepting it, including receipts for removed
history. Request IDs can change; input IDs and content cannot. This capability
does not grant history access, confirm execution, or permit steer replay.

Ordinary input additionally negotiates `sessionInputDispatch` version 1 for
`accept_input_and_dispatch`. The owner records trusted human provenance, accepts
immutable history and publishes guarded activation in its existing writer queue;
the host wakes its history dispatcher without waiting for Agent execution. The
source uses this receipt for delivery feedback without history readback or another
dispatch request. Recovery repeats the same immutable combined operation, retaining
the existing identity, membership and metadata guards. Plain acceptance and guide
application keep their separate contracts. See the
[owner protocol](../../apps/cli/src/session/README.md#immutable-input-acceptance).

## Versioned Session input

`session/queue-operation` uses a new transport request ID for each RPC. The
operation ID, original target and payload remain stable across recovery. The
[plaintext Rust host](../../apps/cli-rs/README.md#versioned-queue-operations)
checks the local host or connected member against the requested user, machine
and workspace. This route is separate from the verified Session controls below.
The TypeScript receiver refuses the method, including delayed calls after a host
rollback. A protected workspace cannot use this route.

The desktop checks the same response for local IPC and Streams. The caller
matches Session, operation, command and request fingerprint before interpreting
the decision. A missing or mismatched response leaves the local input unconfirmed.

## Ordinary session control

For a Rust host with `verifiedSessionControl: 1`, the CLI sends an ordinary
`session/cancel`, `session/steer` or `session/withdraw-input` envelope with
`params = { intent, requestToken }`. The intent is the exact UTF-8 JSON of the
original envelope, including its parameters. The CLI obtains the existing
session edit proof for that request ID and SHA-256 of the UTF-8 domain
`lody.session-control.v1`, one zero byte, then the intent bytes. Only the
short-lived proof travels over Streams. A proxy would change the signed ID.

For Electron Stop and Steer, main resolves the account and local machine.
It sends a typed command over authenticated local IPC with
`verifiedSessionControl: true`. The Node daemon checks workspace access,
machine capability and ownership, then uses the CLI sender above. Older
daemons reject the extra field. With the local agent disabled or unavailable,
the desktop cannot obtain this proof. Never retry a failed handoff unsigned.
Withdraw remains an invoking-session operation. The desktop has no verified
invoking Session for a human input.

The Rust receiver checks envelope equality, uses local target metadata for
`verify-edit`, and requires the verified CLI issuer and requester to match
the host account and session owner. Withdrawal also binds the invoking
session to the source machine and checks authorship of the queued input.
The host records the claim through proof expiry before dispatch, and checks
the deadline and session again. An unconfirmed result requires observing
session state. E2EE continues through its separate authenticated transport.

Web and mobile clients send the plain parameters without `requestToken`, as the
TS CLI accepts them after its session and machine access check. On a plaintext
workspace the Rust receiver then admits only the machine owner's own live session
on that machine (not deleted or archived, with a root owned by the same user),
before the deadline. A `userId` naming anyone else is refused. Cancel drops
`userId`; steer and withdrawal carry the owner's.

## Remote lifecycle acknowledgements

For accepted restart/upgrade responses, `settleMachineLifecycleResponse` attempts
delivery for at most five seconds before invoking the CLI lifecycle callback.
Delivery failure is logged locally rather than turned into an operation error.
Rejected responses never invoke that callback. The existing CLI process boundary
owns its one-time shutdown guard; the RPC helper does not install or restart inline.
See the [draft ACK contract](../../specs/machine-lifecycle-ack.md).

## Code Collab seam

- Web creates/reuses `LoroStreamsMachineRpcClient` in
  `packages/components/src/providers/create-workspace-runtime.ts`, with one shared
  `LoroStreamsRpcResponseDispatcher` per workspace runtime.
- CLI wires v2 server handlers in `apps/cli/src/lib/message-handler.ts` to
  `apps/cli/src/lib/code-collab/code-collab-v2-service.ts`.
- Legacy v1 guest file operations and `session/code-collab-*` schemas are gone from
  this package. Local UI compatibility stubs live outside this transport.

## Why the live-read watchdog exists

The SDK connect deadline covers the initial SSE fetch. An open body can
stall later. The SDK has its own idle checks, and the JSON adapter also watches
for delivered events. Its default 120-second watchdog uses a plain `AbortError`
so a silent stream can end cleanly. A caller stop or transport switch cancels
the current read independently.

Web readers pass `LoroStreamsLiveModePolicy` as `liveModePolicy` to the
dispatcher. It picks the mode per read and falls back to long-poll on unsupported
SSE, read failures or response starvation. A new subscription retains the
[response retry delay](../notes/implemented/bug-fix/2026-12-17-rpc-response-retries.md)
and the last processed position. While calls await receipts after append, they
share early reads with wake and foreground recovery. Without progress, allow
one early read per ten seconds and one extra per ten seconds if the next read
would leave too little time for delivery. Measure intervals from read start and
server delays from failure. A deadline probe retains the ordinary read and
background retry times, subject to new server delays. Before an early read for
pending calls, recheck that at least one still needs a reply. Idle history watches keep the regular backoff.

Stable shard selection exists for the same kind of reason: a randomly picked
write shard re-runs the cross-origin CORS preflight on every append, while a
stable one reuses the warm connection and the cached preflight.

### Foreground input and control receipt recovery

The browser dispatcher also renews a response read when an appended
`accept_input`/`accept_input_and_dispatch`, `machine/preview-control`,
`machine/automation-control`, or `session/preview-status` has no response after
two seconds, and exposes `wake()` so visibility-wake and `online` events can
proactively abort half-open live reads without dropping pending calls or offsets.
The shared live-mode policy moves SSE to long-poll; a stalled long-poll connection
is renewed too. One timer covers overlapping inputs and each pending input gets
one renewal. Normal replies, request deadlines, owner cancellation and dispatcher
stop remove the timer. Explicit transport pins and static-policy clients retain
their existing behavior; idle history watches do not arm this recovery.

Renewal preserves the response offset, request IDs and original RPC deadlines.
It never re-appends input, confirms delivery or needs a new daemon protocol. A
slow owner still has to produce a real receipt. Two seconds is a recovery trigger,
not a delivery bound or evidence that SSE caused a particular delay. A normal
owner taking longer can also trigger long-poll and its CORS cost for the existing
five-minute SSE cooldown. [Evidence and limits](../notes/implemented/bug-fix/2026-10-18-roost-remote-receipt-latency.md).

## Why `file/preview` sits outside `code-collab/`

Previewing a file must not activate Code Collab on the machine, so File Preview
v3 is its own method — but the requested path and returned bytes are still user
content, so it reuses the owner-session content envelope and owner verification.
The earlier `method.startsWith('code-collab/')` checks silently excluded any new
envelope method, which is why every encrypt/decrypt/error-decode site now goes
through `isOwnerScopedEncryptedRpcMethod`.

`file/list-dir` (capability `sessionDirectoryListing`) is the folder counterpart: one
folder of the session's own workspace, in the same envelope and owner check, so a
listed file is always one `file/preview` can open. `local-project/list-dir` lists the
project's original folder instead, which differs from a worktree conversation's
workspace. Encrypted workspaces serve `file/list-dir` over the encrypted feature
RPC as a machine read (`E2EE_RPC_POLICIES`).

## Project group member probing

`project/probe-local-member` is a read-only workspace/machine method. It carries a registered
localProjectId and requester identity, never a host path. The daemon checks machine/project
access and shares its native probe with local IPC. `requestProjectProbeLocalMember` returns
the shared `ProjectProbeLocalMemberResult`, or null on failure. Local/file URLs are redacted.

`local-project/list-branches` (capability `localProjectBranchListing`) serves paginated and
query-filtered branch selectors (`{ query, limit, cursor }`) without scanning the working tree.
Daemons publish lightweight `(git, defaultBranch, currentBranch)` summaries on Machine Flock
`localProject` rows for immediate UI selection, and encrypted workspaces admit branch queries
only for the verified owner or policy-admitted project writers against identity-verified roots.
