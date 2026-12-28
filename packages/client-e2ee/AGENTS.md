# Personal cloud client composition

`CLAUDE.md` is a symlink to this file. Root rules apply.

- This package owns the shared authenticated network DTO adapters and IndexedDB
  composition for Web and mobile. Public cryptography, verification, custody
  contracts, writer coordination and workflows remain in the core and client packages.
- `personalCloudHostPorts` constructs only lazy Layers. The application owns
  acquisition, executors, retained incomplete-close owners and final retirement.
  Required `drainOld` must settle all overlapping old readers; never supply a
  product no-op or add a global gate that blocks independent bindings.
- Wrappers select a fixed `web` or `mobile` namespace. Web names preserve the
  original `lody-e2ee:web:v1:` format. Never take a namespace from preferences,
  recovery state or server input to bypass an existing identity. Missing keys or
  unknown installation state require the public recovery/desktop approval path.
- The shared factory owns ledger/pins, installation/approval/pairing originals,
  submission partitions, key journals, RPC originals, Web Locks and cloud grants.
  Wrappers inject only `protection` and the public custody Layer contract, keeping
  the account/workspace/genesis checks and exact original retry behavior intact.
- An approved incarnation's submission partition may first be created on a later
  app launch. Its control store uses `create-or-open`; ledger and custody main
  databases retain the caller's mode, and opening never creates a new identity.
- Web owns its deployment rollout; mobile owns native capability/version gating,
  OS custody and its application owner. Neither platform imports the other app.
  Machine sharing is the shared `@lody/e2ee-machine-sharing` host, never a fabricated
  capability: core verifies policy signatures, pins and generations as on desktop. Its
  IndexedDB store is named per installation under the fixed namespace, its transport is
  the device-authenticated relay, and generations come only from the verified local ledger state.
- Tests use synthetic identities and intercepted I/O.

- `personalEntry` is the sole application registry. Keep its Scope, executor
  dependency and complete incomplete-close owners until actual retirement; factory
  calls stay synchronous and acquire nothing during React render.
- Creation uses a private `creation-<requestId>` routing scope in native custody,
  never the final workspace ID before the server names it. `recordCreated` rewraps
  the same device/epoch material into the real workspace binding, writes the
  initial request and approval originals, and only then marks the entry pin ready.
  Retrying an intent whose genesis was returned never signs another; an incomplete
  preparation never returned may be signed again.
- A retained, unconfirmed login opens only `ready` pins. Network calls await the live login,
  bounded ([offline open](README.md#offline-open)).
- Entry pins route an exact desktop offer; they grant no approval. Never clear a
  ready/pending pin to bypass replacement or missing native protection.
  Only `seal` and `openContent` may use `reuse-active`; all other entry calls
  reconcile pins, and teardown closes the cached pin `IDBDatabase`.
- Access loss (`e2ee_device_revoked`/`e2ee_member_removed`) comes only from
  `E2eeAccessRefusal` (credential-bound, same account), runtime verified-ledger
  `revoked`, exact plain `Error(code)`, or a status missing this device. Confirmed
  under a definite same-account session and matching ready/cancelled pin (or pending
  during a restore), it cancels that pin (keeping offer/genesis) and retires the entry.
  Refusal and exact `Error(code)` also [delete its KEK](README.md#key-deletion-after-confirmed-access-loss). A credential
  `e2ee_device_revoked` history or snapshot read fails with that refusal and is never
  re-read under the account login (specs/e2ee/snapshot-join.md). Cloud calls
  time out at 30 s as retryable `unavailable` (never access loss), retrying only
  gateway 502/503/504 thrice with Effect sleep and account guards.
- Content calls snapshot the complete caller DTO before lazy account/pin I/O.
  Seal owns cleanup of its plaintext copy even if admission or the executor fails.
  Public runtime copies retain their own native-call lifetime; never wipe borrowed
  buffers early or move capture behind host acquisition.

- Account pairing maps a named `workspace` to its `workspaceId` only after it matches the
  requester list's ID and genesis (`pairing-tampered` otherwise), and cancellation keeps
  its `expectedLookupId`. The relay parses the backend's exact reply DTOs; as on desktop, only
  `e2ee_account_pairing_{disabled,rate_limited}` become typed `pairing-*` codes, and
  `_conflict` for an approver-shown code becomes `pairing-used`; all else stays retryable. The approver offers every `ready` pin of the account (`listReady`),
  opening unopened ones on demand; display names are best effort. Requester methods
  exist only when the host passes `requester`.
- Every approval session comes from `approvalSession`: acquisition and operations
  pass `project`, and open/refresh apply the status rule (including `status`
  exact-loss refusals via `failureLoss`; other failures prove nothing) so exact
  loss retires that pin. Approvers skip workspaces whose session fails.
- Hosts build pairing cloud ports with `makePersonalCloudAccountPairingPorts`, which fences
  each attempt on the original signed-in account and bounds the whole call. `personalEntry`
  bounds append, list and history again on its executor's clock, since one unanswered
  call blocks every later serial pairing operation. A timeout is retryable, never access loss.

- Forward `irohReady`, `irohCall` and `irohPath` only when the wrapper passes `iroh`.
  Hosts without the port keep encrypted Streams RPC. `irohPath` must reach the
  existing portable session without opening an endpoint. See [transport composition](README.md#transport-composition).

- `personalEntryRecovery` borrows content's registry/runtime, never a second host. It exposes
  only setup, restore, old-recovery-device revocation, abandonment and a verified device
  list, releases only its own reader and marks pins ready only after a verified committed
  restore, [partial ones included](README.md#partial-restore). A restore never routes to a
  cancelled pin's offer. Exact loss of a retained identity during restore cancels its
  pin; for `e2ee_device_revoked` the engine retries once with the account offer.
- `makeClientRecovery` and `makeRecoveryWorkspaces` bound remote Convex RPCs at 90 s
  including retry delays, so a dead WebSocket releases `commands` and `active`.
  File/passkey ceremonies stay uncapped. `makeRecoveryWorkspaces` unlocks the vault
  once for the selected workspaces and reports each separately. Only a
  committed, verified setup is recoverable. A timed-out 30 s wait is unconfirmed: it
  does not cancel the producer, journal, or submission. The pin database is
  `lody-e2ee:<platform>:v1:entry-pins` from the caller's fixed `web` or `mobile`
  platform, never from preferences or server input. Wrappers inject passkey and
  commands. Secrets keep their existing wipe paths; this engine adds no persistence.
- Recovery files carry and require the signed-in site's `recoveryServiceLocator`. Web may
  default to its HTTP(S) page origin; other wrappers pass the site URL, never an account ID
  or backend URL. No locator refuses as `disabled`.
- `recoveryWorkspacesPort` serves the console's recovery port from that engine. It picks
  the file before any await, wipes it after the command, returns outcomes only, and
  answers once each workspace has a result, `Unconfirmed` included. Restore rows carry
  workspace IDs and partial key markers and stream to `onResult` until the call returns
  or its observation signal aborts.

- Account pairing and recovery history use the same bounded public-history DTO
  projection as ordinary history reads. Strip backend advisory fields at the network boundary
  before passing pages to the portable host, whose strict capture, signature,
  scope and checkpoint verification stay unchanged.
  Ledger append skips genesis prefetch; backend verification and parent-tail CAS remain authoritative.
  Only the backend's `e2ee_self_service_rate_limited` refusal with a non-negative integer
  `retryAt` becomes core's `self-service-rate-limited` ledger reason; every other append
  failure, including that code without a valid `retryAt`, stays an unconfirmed outcome.
  Inline history is single-use, scoped to this ledger/account and the next feed position. Bootstrap requires a decoded genesis matching the scope hash.
  Otherwise read history; LedgerFeed verifies and persists originals before advancing.

- Staging reads project committed epoch locators with `ownEpochStagedGroupKey`
  before Convex serialization. The locator's signing-key object stays local;
  only genesis, epoch, commitment and recordHash belong on the wire.
