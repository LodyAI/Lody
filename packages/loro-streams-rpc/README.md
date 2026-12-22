# `@lody/loro-streams-rpc`

Machine RPC transport over Loro Streams, built on the JSON-stream adapter from
`@loro-dev/streams-client`.

The package owns:

- Machine RPC request/response stream naming. Requests use
  `<workspaceId>:rpc:req:<machineId>`. New web runtimes share a
  `<workspaceId>:rpc:res:<uuid>` response stream; the legacy
  `<workspaceId>:rpc:res:<machineId>:<uuid>` form remains supported.
- RPC envelope schemas and validation.
- The JSON stream client.
- The web RPC client.
- The CLI RPC server.

## Code Collab v3 reads and saves

The [v3 protocol](../../specs/code-collab-v3.md) limits each request and reply
to 256 KiB including the final encoded envelope. Files and Diff add body reads
to the Browse and DiffList capabilities. E2EE uses one signed frame. Ordinary
Streams requires a verified target, a session grant and a device signature that
also binds the reply stream. The owner-session content key alone cannot
authenticate a caller. The public daemon leaves the ordinary adapter off
without a trusted grant verifier. Encrypted saves require both Files and Save
on the encrypted plane, which only the Rust daemon serves. The owner signs each
operation, including status, and the daemon journals each original. Before delivering a reply, including a cached
save result, the daemon checks the workspace and signer again. A lost commit
reply is reconciled by save ID on that same plane.

An opt-in Node Host injects its own read handler at the ordinary Streams boundary.
It checks the signed device identity and requires HTTPS authorization scoped to
the owner, machine and Session. The shorter of the identity lifetime and 120
seconds limits reuse. Dropped or unauthenticated requests receive no plaintext
error. The registration advertises reads only.

The ordinary renderer borrows the authenticated Session access subscription.
Only the registered machine owner (`canManage: true`) with a matching, valid
`codeCollabV3StreamsContext` selects v3. Machines first seen as shared or on an
older Host retain the existing path. A malformed owner advertisement or subsequent
loss of ownership or v3 blocks fallback for that machine in this workspace runtime.
Changes to the row, login or identity generation invalidate old UI state and replies.
The Host independently checks access to the requested Session and resolved owner.

One admitted workspace and login own a non-exportable Ed25519 device key.
`POST /api/rpc/identity` uses the configured HTTPS Streams token origin.
Its device-bound identity is shared across machines and Sessions until five seconds
before expiry (at most 15 minutes). Issuance is lazy, single-flight and bounded to
ten seconds. Every request signs its own target, owner, intent, deadline and reply
stream. The login token, private key and HTTPS-only 32-byte `replyRootKey` stay
off Streams. Replies use a machine-specific AES-256-GCM key derived by HMAC-SHA256
and authenticate the exact request signature as additional data. Only authenticated
`result` frames complete a read, including business errors. Bare errors and old
owner-derived encryption cannot supply content or refresh capabilities.

## Ordinary Streams v3 saves

Only a writable owner session with both Streams Files and Save at version 1 may
start or resume an upload. Use the same device identity as reads. Each operation,
including status, requires a machine-write-pop-v1 proof and a separate Host
write grant. A read grant cannot authorize a save.

Session participants can open the outer envelope. Encrypt the complete save
parameters with AES-256-GCM before signing. Derive the request key via
HMAC-SHA256 keyed by the machine reply key over UTF-8
`lody.rpc.machine.save.v1\0<requestId>` (a NUL separator). Use a random
12-byte nonce and UTF-8 `code-collab/v3-save` as associated data. Sign the
intent digest of `{sessionId, nonce, ciphertext}` with unpadded base64url
bytes and a trailing 16-byte tag. Authenticate replies as for reads.

Reconcile uncertain outcomes with a fresh status request for the original save ID.
Keep the draft when a receipt cannot be verified. Never retry through legacy writes.

## Encrypted dispatch

The encrypted workspace channel implements `session/dispatch-turn` using the
approved [E2EE foundations](../../specs/e2ee-foundations.md). Native hosts retain
signed purpose-8 requests and purpose-9 receipt ACKs before sending. Bodies and
ACKs are encrypted; only random correlation IDs and ciphertext enter Streams.
Complete sealed frames are limited to 1 MiB, including 175 bytes of overhead.
The resource is `rpc:<base64url(machineId)>`, with strict UTF-8 machine IDs.
Dispatch ACKs and feature replies share `<workspaceId>:e2ee-rpc:res:<requesterDeviceId>`.
The suffix is the 64 lowercase hex digits of the verified request frame's ledger
signer ID ([formats v1 §§11–12](../../specs/e2ee/formats-v1.md#12-realtime-rpc-frames)).
TypeScript also retains the Ed25519 transport key as `requesterDevice` for
authorization, original lookup and interaction binding.

`./e2ee-client` owns portable crypto and the complete-response assembler over an
effectful immutable `E2eeRpcStore`; `./e2ee-native` supplies the existing SQLite
adapter. The fixed DTOs, closed method list and wire bytes are shared;
`./e2ee-streams` owns bounded shared readers and request correlation. Product UI
uses narrow host preparation/response methods and never receives signing keys.
Preparation and ACK verification compare the parsed DTO's JSON wire representation,
so omitted optional fields reuse the saved original without changing its ID/frame.
The exception is a saved original whose epoch the current ledger no longer accepts
(`epoch-mismatch`): preparation seals it again at the current epoch and replaces it.
A dispatch then gets a new request ID; a feature request keeps its ID.
A sender with an Iroh route tries it for at most 800 ms, then sends the same frame
through Streams and waits up to 2.5 seconds for the receipt. The encrypted
history/Meta path delivers the same user turn when no receipt arrives. The CLI's existing
`agent-start:<userTurnId>` journal and current membership authorization decide
whether execution can start. A progress ACK confirms receipt, not execution.

Request appends and CLI response delivery (`makeEncryptedStreamsEnvelopeDelivery`,
which covers response-stream setup too) go through `retryTransientGateway`. When
`webSocketEnabled` is true on `LoroStreamsJsonStreamClient`, `makeEncryptedStreamsChannel`
and `makeEncryptedRpcListener` pass WS `autoCreate` (`application/json`, 86400s TTL) and
skip the upfront HTTP `PUT ensureJsonStream` (falling back to `ensureJsonStream` on 404),
and `makeEncryptedStreamsEnvelopeDelivery` likewise skips upfront `ensureJsonStream` and
recovers on `not_found`/404. `retryTransientGateway` retries an explicit gateway status from
`@lody/shared/transient-gateway` (502/503/504) at most three times, after up to
100, 300 and 800 ms, each shortened by up to half at random. It runs on Effect's clock,
inside the caller's receipt deadline. The client-e2ee cloud client uses the same statuses
and delays; the Electron cloud client uses the same delays without jitter. Other statuses,
refusals and raw network errors are not retried. A duplicate append is harmless
because receivers journal the exact original and requesters settle each request id once.

Scope close aborts and drains raw reads before releasing tokens. One rejected
request does not stop the workspace. Originals and execution evidence are not
automatically collected. See the [implementation decision and validation limits](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-streams-dispatch.md).

The pure codecs in `src/e2ee-wire.ts` also define nested error and presence
bodies; those codecs do not enable additional RPC methods or presence transport
([body codec decision](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-realtime-body-codecs.md)).

A dispatch original has no deadline: its signed expiry must be `0`, so a machine that
was offline for days can still start it once.
Feature RPC signs an 11-minute read deadline or a 25-minute write deadline: the
usual 1/15-minute TTL plus 10 minutes for a slow sender. Admission allows another
10 minutes above that TTL for a fast sender. Thus relative clock offsets up to
±10 minutes preserve the usual minimum lifetime. The receiver uses the original
signed deadline throughout; query work still has its 45-second bound. This widens
the time a delayed unclaimed frame can be admitted; exact originals, current
authorization and at-most-once write claims remain required. Presence body codecs
only bound the sender's issued-to-expiry interval; they do not compare device clocks.

## Request deadlines

Machine RPC streams default to a 30-second connect and JSON append upload
deadline (`DEFAULT_LORO_STREAMS_RPC_CONNECT_TIMEOUT_MS`). A configured
`timeout.connectTimeoutMs` also applies to appends unless
`timeout.uploadTimeoutMs` overrides it. The SDK's longer bulk-document upload
default does not change Machine RPC request deadlines.

The response dispatcher retries a stalled read after 1, 2, 4 seconds and so
on up to 60 seconds, subject to server retry hints. It resumes at the last
processed offset. A transport change preserves the backoff. Without progress,
wake and appended calls awaiting receipts share one early read per ten seconds.
They can share one additional read per ten seconds when a deadline approaches.
Server delays apply to both. Idle history subscriptions do not accelerate
retries. Stop cancels the wait. Each RPC retains its own deadline.
[Response retry ownership](../../.agents/notes/implemented/bug-fix/2026-12-17-rpc-response-retries.md)
explains the SDK retry setting and partial page delivery.

Browser response readers using the live-mode policy renew their connection once
if an appended Roost input has no receipt after two seconds. This retains the
request and its deadline, works with existing daemons, and still requires a real
owner response before confirming delivery. Explicit transport pins disable it.

## Manual latency comparison

The synthetic [loopback benchmark](../../apps/cli/scripts/benchmark-e2ee-rpc.ts)
compares existing ordinary RPC with encrypted dispatch through real Streams,
crypto and SQLite journals. It records every send/append/receive/verify/claim stage.
Its final handler and authorization are fixtures; it does not measure real ACP
startup. Run it against an explicitly started HTTP/1 local dev gateway.

## Development

```bash
pnpm typecheck
pnpm test
pnpm test:watch
```

## Integration tests

The default `pnpm test` command does not start a local Loro Streams development
server. Run the real request/response round trip with:

```bash
pnpm test:integration
```

The integration command starts a local server through `loro dev --db-path ...` and
then runs the transport tests against it.

## Encrypted file and preview features

Encrypted workspaces route Code Collab, restricted file preview and preview controls
through the existing signed workspace RPC domain. The native host retains request
and response originals and validates all result pages before returning a complete DTO;
the renderer shares dispatch's response owner. Audited machine/file reads use that same
codec with read authority and no execution journal. See the
[read boundary](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-read-queries.md). The format,
room boundaries and acceptance limits are recorded in the
[availability decision](../../.agents/notes/implemented/feature/2026-10-28-e2ee-file-preview-availability.md).

`ios-simulator/control` and `android-emulator/control` use this channel as owner-membership writes requiring `e2eeRemoteControl`; agent-control remains local-only. The receiver selects the remote viewer transport under live authority, and replies retain the platform schema and Session binding. Media keeps the existing private viewer transport and its security limits.

`session-read` methods (`session/live-status`, `code-collab/open-diff-manifest`,
`code-collab/read-blob`, `code-collab/v3-diff` and `code-collab/v3-diff-read`) also
permit requests to another member's machine, including
from Guests with a current read grant. Preparation, retained-request reuse and
response verification keep the same target signer. Streams and Iroh receivers share
the actual-session authorization check. Session and project methods in
`E2EE_RPC_POLICIES`, and plugin calls other than `plugin/control` and machine-scoped
ones, may also target another member's machine, but never from a Guest; the receiver
checks that machine's sharing policy. Every other feature method keeps the same-member
machine restriction. Encrypted Roost history syncs directly over `lody-ec` Streams
rather than feature RPC.

The optional personal-device host in [`@lody/e2ee-client`](../e2ee-client/README.md)
uses `ClientRpcOriginalStore`/IndexedDB for the same encrypted RPC implementation.
A sent-original race returns the first winner; changed incoming or response bytes
conflict. Batch response pages commit atomically. Owned copies, native completion
and close/drain remain adapter obligations. No receipt grants execution authority,
and this optional composition does not enable a public cloud connection.
