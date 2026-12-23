# packages/loro-streams-rpc

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Repo-wide guidelines live in the root `AGENTS.md`.

Machine RPC contracts: [transport map](../../.agents/docs/rpc-loro-streams-rpc.md).

## Invariants

- [Streams v3 saves](README.md#ordinary-streams-v3-saves) require Files and Save capabilities, verified machine write authority and separately encrypted requests.

- `./e2ee-client` is the shared Node-free implementation. Its effectful immutable
  original store retains/readbacks before success; whole response batches are
  atomic. `./e2ee-native` only supplies the SQLite adapter. Keep finite local
  sealing/retention owned through completion and wipe plaintext on failure as well
  as success. Acquire returned plaintext and owned decoded buffers atomically
  with wipe registration; never put remote policy waits under that uninterruptible section.

- Encrypted machine RPC uses one feature DTO/chunk codec and shared complete-response assembler.
  The closed pure-read list uses fresh read authority (execution authority for
  project-scoped reads), never execution journals; other admitted
  Code Collab/preview actions require write authority and execution claims. Only
  `E2EE_RPC_POLICIES` Session, project and session-read work, plus plugin calls except
  `plugin/control` and machine-scoped ones, target other members' machines;
  retain exact originals and explicit size errors without ordinary RPC fallback.
- Encrypted dispatch fails with `e2ee_machine_not_shared` only when `authorizeTarget`
  returns a verified `false`. An unknown policy signs, because senders withhold input
  only for a known withdrawal and the receiving machine decides.
- A fully verified ledger view that no longer contains the requester classifies
  dispatch/read as exact `e2ee_device_revoked` (membership retained) or
  `e2ee_member_removed`; never generic `e2ee_rpc_denied`.
- Encrypted dispatch retains exact frames across retry/fallback. Only an
  `epoch-mismatch` refusal seals a saved original again. Receipt ACK never
  completes the shared execution claim. [Ownership/close](README.md#encrypted-dispatch).
- Encrypted Streams replies use the verified request signer’s ledger device ID.
- Ordinary `getLoroMachineRpcRequestStreamId(workspaceId, machineId)` returns
  `<workspaceId>:rpc:req:<machineId>`.
- Web runtimes share one response stream per workspace. Append `:<uuid>` to
  `getLoroWorkspaceRpcResponseStreamId(workspaceId)` (`<workspaceId>:rpc:res`)
  and send that exact ID in each request’s `replyTo`.
- `getLoroMachineRpcResponseStreamId(workspaceId, machineId)` remains the legacy
  response stream base for direct `LoroStreamsMachineRpcClient` construction and
  old clients. Servers must append to the request's `replyTo` and accept
  both naming schemes.
- Method names live in `src/rpc.ts` `LoroStreamsRpcMethodSchema`; client convenience
  methods are on `LoroStreamsMachineRpcClient`.
- `createLoroStreamsJsonStreamClient` append must select its shard **stably** per stream
  id (`selectStableShardUrl`), never randomly.
- JSON connect/append timeout: `uploadTimeoutMs ?? connectTimeoutMs ?? 30000`; keep
  RPC deadlines independent of bulk uploads.
- `readJsonLive` keeps `liveIdleTimeoutMs` (default 120s; `0` disables) and aborts
  with plain `AbortError`, so `runResponseLoop` / `runLoop` resume saved offsets.
- Pass `LoroStreamsLiveModePolicy` to the web response dispatcher for SSE-first reads
  with bounded long-poll fallback. Keep selection per read and preserve the
  [foreground renewal contract](../../.agents/docs/rpc-loro-streams-rpc.md#foreground-input-and-control-receipt-recovery).
  CLI request reads keep static `'sse'` plus the watchdog.
- Only the response dispatcher owns [response retries](README.md#request-deadlines).
  Retain backoff across transport changes. Bound early reads on wake or while
  awaiting receipts after append. Share deadline probes across pending calls
  and preserve the regular retry schedule when a probe fails.
  Exclude idle subscriptions and honor server retry hints. Advance only after
  handling replies and suppress replayed notifications within a partial page.
- The CLI owns/listens to the request stream via `src/machine-rpc-server.ts`
  `LoroStreamsMachineRpcServer`.
- Handler permits wait inside tracked tasks, never behind ordinary intake. Bound
  ordinary admission (default 128); overload replies are separately bounded.
  History writes and `CONTROL_METHODS` have reserved pools, independent of reads.
  Serialize mutations in their owner service, not the request loop.
  Subscriptions verify owner encryption and current read authorization per frame.
  Bound their separate admission at 128. Checkpoint waits hold no read permit
  and stop on cancellation.
- Control handlers stay fast: `session/dispatch-turn` stashes/wakes, never executes
  an agent inline. Its TTL equals the client deadline, bounding restart replay.
  Stop fences queued handlers; retain started work until its raw completion.
- Ordinary history proofs require both proxy principals; encrypted reads retain exact-session fences through sending. Writes require intent-bound editing proofs and durable claims until proof expiry; uncertain outcomes never replay. Recheck cancellation and deadlines after authorization and persistence.
- Keep precondition refusals until expiry. Conflicting IDs and unavailable request state fail closed. Details: [history readiness](../../.agents/docs/rpc-loro-streams-rpc.md#history-readiness-and-error-provenance).
- Session orchestration authorization uses the source CLI
  token because workspace RPC cannot authenticate a claimed requester identity.
  [Session](../../.agents/docs/rpc-loro-streams-rpc.md#ordinary-session-control) and automation controls require target-verified operation-bound proof.
  `session/live-status` reads the target
  daemon's active-presence controller and must not infer liveness from durable
  `SessionMeta.status` or message pointers.
- Remote lifecycle: [ACK contract](../../specs/machine-lifecycle-ack.md).
  RPC handlers never run installers inline. Accepted work exits via the CLI process
  boundary after a bounded ACK attempt, including delivery failure or timeout.
- `machine/acp-capabilities-refresh` and `machine/acp-binary-install` may append
  `machine/acp-binary-progress` result envelopes before the final response. The
  response dispatcher must call the progress callback and keep the pending request
  open until the final method response or error envelope arrives. Capability refresh
  request/response context and client pending correlation are keyed by `configId`.
- Capability refresh cancellation uses the control-lane
  `machine/acp-capabilities-refresh-cancel` method keyed by the original RPC id. Client
  abort, response timeout, and response-dispatcher stop/owner cancellation all discard
  that exact pending entry and, once the original request was appended, best-effort append
  one cancel request. A pending request must return at its response deadline even if the original
  append POST is still half-open; if that append later succeeds, append the cancel then. The server
  must abort that request's work and suppress all later
  progress/final envelopes; a cancel for one shared CLI probe consumer must not abort other
  consumers of the same launch/config work.
- `machine/acp-authenticate` similarly may append
  `machine/acp-authentication-progress` envelopes before its final response. Progress
  output must not resolve or remove the pending authentication request. Browser-returned
  codes, method/form replies, and other authentication input must never appear in retained
  request JSON: the target server advertises an ephemeral `rpc-secret` public key in progress, the
  client persists only an `rpc-secret` envelope bound to the authentication request and interaction,
  and the server decrypts only in target-process memory. Redact plaintext and encrypted input fields
  from invalid-request logging. Generic interaction keys appear only on the versioned method/form/
  URL-consent progress shapes; built-in code submission keeps its old progress shape so strict older
  clients still accept it. Custom/Registry ACP authentication stays on that same long-running request
  so method selection, URL/form elicitation, cancellation, and timeout all target the temporary ACP
  process that owns the login.
  Version 2 binds every process-launching authentication/capability request to a
  daemon-resolved persisted `configId`. Start requests never carry launch fields;
  cancel/code/form replies carry only the established authentication request and
  interaction ids. Do not reintroduce caller-supplied `customAcp`, `env`, or runtime
  overrides on Workspace Machine RPC: that transport cannot authorize a caller to
  choose a command for the target daemon.
- Code Collab v2 file/LSP methods are ordinary `code-collab/*` Machine RPC methods
  (`open-text`, `refresh-text`, `save-text`, `init-directory`, `open-current-diff`,
  `open-turn-diff`, `lsp-definition`, `lsp-references`). They carry workspace-relative
  paths, never per-file ids.
- Remote Streams transport wraps Code Collab request params, success results, and
  business error `data` in a v2 owner-session content-key envelope. The business
  schemas stay unchanged; `ownerSessionId` is transport metadata and child sessions
  use the parent owner key.
- Before dispatch, compare the envelope owner with the resolved owner of
  `sessionId`. Reject mismatches with `permission_denied`.
- Streams v3 reads require verified targets and device signatures covering
  requests and reply streams. Owner keys cannot prove identity. Only trusted
  sources can refresh capabilities. Keep v3-context local.
  [Read identities](README.md#code-collab-v3-reads-and-saves) stay workspace-scoped. Sign each request separately.
- Keep `file/preview` outside `code-collab/` to avoid activating Code Collab.
  Reuse its envelope and owner checks. Route encryption, decryption and error
  decoding through `isOwnerScopedEncryptedRpcMethod`.
