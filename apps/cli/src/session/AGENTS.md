# apps/cli/src/session

`CLAUDE.md` links here; edit this file.

The 1,570-word ceiling preserves dispatch identity, commit identity precedence, output lifetime,
and the isolation of Roost reads alongside authorization, execution, and handover boundaries.

[Docs](README.md); [worktree rules](worktree/AGENTS.md).

## Authorization and identity

- Authorize target machines via injected access with the source CLI token. MCP delegation
  verifies the frozen Turn requester; Rules:
  [../mcp/AGENTS.md](../mcp/AGENTS.md).
- Never send an untrusted requester through workspace Machine RPC: it authenticates no member identity.
- Live status is a target-daemon Machine RPC read; durable metadata never substitutes for it.
- Require frozen human identity and pre-launch `humanInputReceipts`; recover via receipts,
  never role/author. [Rules](../orchestration/AGENTS.md).
- Host-scope Machine/Provider credentials. Use frozen Turn identity for attribution,
  authorization and commits; trusted conversation owner for GitHub network auth.
- Git: the owner's repository identity, an approved requester, the owner's native config,
  then LodyAI. Only a decided identity is exported as env. Non-owners never read machine config.
  `CloudPort` profiles: 60s deadline, retry failures, reject placeholders.
  Attribution preserves ACP. Owner changes replace ACP before prompt submission.

- Non-owner sessions skip `RYUGI_HOSTS_CONFIG` injection ([spec](../../../../specs/ryugi-feedback-delivery.md)).

## Dispatch

- Metadata reconciliation keeps four global slots and fills each free slot without waiting for siblings.
- [Queue promotion](README.md#queue-promotion) preserves frozen fields and author. Match the source fingerprint before history and removal. Confirm history and activation before removal. Exclude owner revisions, early owner markers and reserved IDs from promotion, RPC, Steer and continuation.
- Queue dispatch uses the same normalized input config as history dispatch. JavaScript-only
  undefined fields must not make an unchanged encrypted original fail equality.
- Encrypted promotion marks the row `queuedInput` and copies the queue item's signed
  `e2eeIntent`; start verifies that signature, never the row's writer, and encrypted rows
  take their resume target from Session metadata. An encrypted start runs only its signed
  input config, never the row's unsigned items. Only the owner principal may name the
  machine account as requester
  ([evidence](../../../../.agents/notes/implemented/architecture/2026-11-10-e2ee-signed-execution-intent.md)).
- Encrypted requesters come from the verified signer; access is decided locally; row
  `userId` is display only ([decision](../../../../.agents/notes/implemented/bug-fix/2026-11-06-e2ee-verified-requester.md)).
- Hold TTL-bounded RPC offers until metadata resolves ownership. Subscribe before
  room join/sync. Never dispatch inside RPC handlers. History remains authoritative.
- [ID-only handoff](README.md#why-the-pointer-write-is-bundled-with-the-history-append) requires original plaintext operations and the frozen human receipt.
- Missing-history recovery never advances `lastHandledUserMsgId`: retain failed IDs in
  `missingHistoryUserMsgIds`, read legacy acknowledgements, and surface `chat_failed`.
- Retire a terminal stale activation into `settledActivationUserMsgId`; never claim the
  marker or rewrite `latestUserMsgId`, and report settled only if none survives.
- Never replay late history; recovery is a new send. Use last row per ID; stop no-progress repairs.
  Honor [Rust completion receipts](README.md#rust-completion-receipts).
- `hasPendingUserTurnActivation` is the ONLY pending-turn predicate; consumers never compare
  pointers.
- Store cancel data in control, pointers in meta (`sessionCancelPolicy` gates durable interrupt).
  Interrupt rechecks queues on release. Stop pauses. Avoid scans and presence writes
  (`../lib/loro/session-active-presence.ts`).
- Bound reconciliation per README (no per-trigger scans/throttles); close
  [dead turns](README.md#dead-turns); ack empty queues only with causal proof.

## Turn execution

- Machine identity recovery seals actual Turn admission before restart. Recheck after
  pre-owner awaits; sealed requests retain pending history and Inbox inputs without
  marking them handled, failed or canceled. Registered Turns block recovery even
  before presence publication.
- Gate LIST writes on user-entry sync (`turn-history-gate.ts`, 60s), including pre-open
  writes, never status/meta. Timeout preserves live metadata creation; disposal aborts it and releases waiters.
- Goals obey [this contract](../../../../specs/session-goal-control.md).
- Stop ends steer and permission waits, preserving the owner fiber. Before Agent reuse,
  drain raw ACP or confirm termination. On release failure, detach the Agent, return the slot and report
  bounded background cleanup; the next input creates a new ACP. [Inbox admission](../orchestration/AGENTS.md); execution IDs stay fixed.
  Assistant ids use `userTurnId`; `invocation` owns source/requester/config; steer replaces it.
- Only dispatch producers publish `latestUserMsgId`, with history in `appendUserTurn`
  or Roost's `accept_input_and_dispatch` writer queue. Save human provenance first;
  guard live history/meta and newer activation; keep producer-specific tombstones.
- Turn execution writes only `processingUserMsgId` and `lastHandledUserMsgId`; no start
  or terminal path may read-await-rewrite the other slots.
- Never steer after cancellation or infer delivery from it. Stop uses
  preserve/discard; paused drafts require explicit resends; Edit & Resend uses preserve/keep,
  access revocation preserve/discard. Limit create/restore fences to initialization.
- Promote only proven non-delivery via `steerTurnStatuses`, never producer pointers.
  Unknown never replays; RPC ACKs never revive history. Encrypted recovery preserves terminal
  decisions and newer pointers, closes partial replies with one notice, and isolates unrelated failures.
- MCP selection or mounted-configuration changes retire ACP between prompts; such steers become new turns.
- Steer fails closed when requested agent, MCP, model, mode, or config options differ from the
  active turn's live config (including after `configPolicy: 'apply'` rejections), promoting the
  message to a new turn; publish deferred steer config side effects only after `applied`.
- Config uses its owner signal; fence mutations after interrupt.
- Resume must REOPEN the in-progress assistant entry, clearing
  `finished`/`endedAt`/`permissionWaitMs` there only; never write `finished=false` from teardown.
- Keep JSON-RPC/transport matching in `acp-error-classification.ts`: disposed/stale `-32603` and
  missing-session `-32002` = `agent_disconnected`, Harness compression mismatch =
  `acp_session_storage_incompatible`.
- Stale ACP: retry once before any event; retire, retain cleanup, keep the turn. Never retry submitted
  Inbox inputs (human-plus-batch too).
- Completion publication follows [notification ownership](../lib/notifications/AGENTS.md).
  `TurnHandle` (`turn-control.ts`) scopes `settleOnCompletion` to the active `turnId`
  (cleared on `advanceTurn` steer), and `pendingCompletionSettles` bridges the
  post-release window into atomic completion `setLastMessageAt`.
- No content: `recordSilentTurnFailure`, not `setDispatchHandled`. Await
  `turnProducedVisibleOutput` before `finalizeTurn`; finalize, advance pointers, fail open.
- Turn summaries and diff content share CLI-local ACP evidence. Git statistics never populate turn history.
  Workspace totals follow [Code Collab rules](../lib/code-collab/AGENTS.md#invariants).

## Lifecycle

- Only committed archive transitions authorize [native synchronization](../../../../.agents/notes/implemented/feature/2026-11-03-agent-session-archive.md).

- Workspace-reading turn results finish before release within one bounded budget; timeout or shutdown cancels remaining statistics and prevents late result writes. Presentation and turn-bound image uploads may follow release with bounded owned waits. Shutdown prioritizes active release receipts; its final second bypasses stuck finalizers with failed Inbox releases and clears live execution IDs. Never force this release during normal operation.
  Every release/shutdown wait comes from `turn-budgets.ts`; keep its tested ordering and Desktop's larger quit grace. A turn frees its slot only through `freeTurnSlot`.

- Keep [standalone Rust turns](README.md#roost-history-paging) read-only. Never dispatch their synthetic entries.
- [Roost](README.md#roost-history-paging): gate owner/backend. Writers forbid keyring/rotation/fallback,
  removed-history revival, uncertain steer replay/retry and log/receipt pruning. Atomic edits/digests/metadata;
  agent v2/renderer v3. Roost `NodeLodyHistory` owns multi-writer input, `adoptPermissionOutcome` and
  `supersede`/`supersedeAndAppend` (rollback unsupported); local causes+RPC stage/code/ID.
  Native proofs gate path reuse/goal read elision; head/watch replaces Loro cursor.
  Scan catch-up receipts outside the writer queue and yield between body pages.
  Verify retained bodies against one checkpoint; shared bounded repair cancels on retirement/shutdown.
  Sync Roost streams via Effect `makeDurableStream` on `{workspaceId}:sh:{sessionId}` (`lody`
  plaintext; `lody-ec` `LSCE v2` `roost-update` under `<encryptedRepositoryDirectory>/roost/`);
  remote-owned reads use read-only partial replicas (`roost-remote-cache.sqlite3` or encrypted `remote-read.sqlite3`).
- `Session.createAgent` gates ACP spawn; failures reject JSON-RPC. Terminals: argv (shell for
  unsplit lines only), direct exit and bounded drain. Managed Codex reused-refresh retries once after process cleanup, delay and live Provider recheck; other auth errors do not.
- Child tabs reuse parent workspace. No per-session paths in `MachineMeta`:
  machines publish `['dotlodyPath']`; frontends derive them.
- `sandbox.spawn` returning OUTPUT requires `captureOutput: true` and a 4 MiB buffer cap;
  ACP stdio does not capture.
- Keep startup stderr: [rules](README.md#start-failures).
- Shutdown: `cleanUp({ keepWorkspaceDocumentOpen: true })`, MessageHandler's final flush,
  then `cleanUp()`; never close the doc first.

## Sagas

- ACP processes and worktrees start at dispatch, never while a draft is typed
  ([decision](../../../../.agents/notes/implemented/simplification/2026-10-16-remove-draft-session-preparation.md)).
- Credentials are runtime leases: a failed creation releases that generation; local has none.
- Nested child Sessions are rejected: ownership resolves one parent hop only.
- Resume/archive use `resolveSessionAcpTargetId` (never `pendingAcpFork`); fork uses `resolveForkableAcpOrigin`, and materialization clears `pendingAcpFork` via `setACPSessionId`. Source runtime config copies only at its user-turn fence.
- Fork commits at `persistPendingChanges()`, never cloud sync. Persist its placeholder
  before ACP; failed commits terminate and durably delete the target. Post-commit
  display projections stay outside compensation.
- Active-turn fork requires advertised `_meta.lody.forkAtTurn = { version: 1 }`; pass adapter
  `_meta.lody.turnId` unchanged as `acpTurnId`, and reuse source Git identity only for an exact requester.
  New-worktree forks require native support, persist target-doc `forkOperation` before return,
  publish target meta only after final commit, clean ACP/worktree/branch with a durable failed
  receipt, and stay idempotent on retry.
- Fork recovery fail-closes via machine-local markers under `withForkOperationLock`; never enumerate rooms or clean unowned docs ([details](README.md#fork-saga-recovery)).
- Edit-and-resend prepares `forkAtTurn` (`session/new` for the first User), cancels the exact
  turn, waits for release, then commits history/meta. Its barrier excludes queue promotion,
  dispatch and steer. Keep the queue, User attribution/config/attachments; use new turn/ACP ids.
  Never replay transcript or roll back files.
- [Mid-session agent switches](README.md#mid-session-agent-switch-handover) use session-agent-switch.ts Effect v4 preparation, runPromptWithHandover, and HandoverWriteFence. Validate targets, sync, and Automation native-session locks before retiring live runtimes; reuse matching live processes on clear_stale_marker; persist switched meta before writing agent_switched notices; and disable stale-ACP auto-retry on handovers or transport_ambiguous. Persist prompt_submitted before prompting, reverting provable non-submission with bounded notSubmittedAcpSessionIds flushes.

## Access

- Never write per-session `sessionLaunchConfig`: the first `session/create` payload is transient,
  and resume and dispatch resolve only from this machine's Agents and the project. Session
  metadata names the Agent; never take launch settings or scripts from it.
- Dispatch access: local policy, then optional-cloud three-state. The owner cache or a member
  allow confirmed <1h ago may allow offline; `remote_missing`/definitive `denied` fail the turn;
  `indeterminate` stays pending behind `verifyMachineAccessWithRetry()`. A throw is never denial.
- Only confirmed backend verdicts write caches (allow refreshes `verifiedAt`, deny clears,
  `indeterminate` nothing). Owner hits recheck with `forceBackendVerification`; member
  entries bind requester, project, CLI account and Machine.
