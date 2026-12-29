# Architecture

[中文](architecture.zh.md) · [Reading guide](../README.md)

## Layers

```text
            application (Lody desktop, the Lab, your app)
                │ calls workflows, provides ports
┌───────────────▼───────────────────────────────────────────────┐
│ @lody/e2ee-core            workflows (Context.Service + Layer) │
│   VerifiedLedger  LedgerFeed  LedgerSubmission                 │
│   InstalledEpochKeys  InstalledEpochHistory                    │
│   KeyReceiver  KeyRepair  KeyDistributor  EpochPublisher       │
│   EngineKeyringSync  RecoveryVaults  WorkspaceControl          │
│   E2eeWorkspace (facade)                                       │
├───────────────┬───────────────────────────────────────────────┤
│ /protocol     │ /services                                      │
│ pure protocol │ ports: backend, platform, application, storage │
│ (no I/O)      │ (Context.Service tags + typed errors)          │
└───────────────┴───────────────▲───────────────────────────────┘
                                │ implemented by
     /adapters/{node-sqlite,node-custody,loro-streams,indexeddb,
                browser-custody,browser-crypto}       your own adapters
     /host  (backend contract: rules + wire schemas, for servers)
```

Dependency rules, visible in the imports (no lint rule checks them):

- `internal/foundation`, `internal/crypto`, `internal/ledger` (except
  `verified-ledger`, `ledger-feed`, `epoch-write-grace` and `join`) and
  `internal/keys/{envelope,envelope-auth,history,staging,staging-core,staging-effect,reports}`
  are the **protocol**: synchronous `Result` functions, plus Effect functions
  only where signing, HPKE or cooperative verification is asynchronous. They
  never import services or adapters. `/protocol` and `/host` also re-export a few
  helpers whose modules do import `services/`, such as `epochDeliveryId` from
  `keys/delivery` and `admitStreamsSnapshotEffect` from `content/streams`.
- **Workflows** (`internal/**` files that define a `Context.Service` with a
  `layer`) depend on protocol code and `services/` tags only, never on an
  adapter, Node API or SQLite. Only the unstable `./internal` entry and
  `internal/testing` import the SQLite adapter, for tests and the Lab.
- **Adapters** implement ports. They may use Node APIs and protocol helpers,
  but never decide authority.
- **`/host`** is platform-neutral. A non-Node backend runtime can import it.

## Code map

```text
src/
  index.ts            "."            workflows, errors, results
  workflows.ts                       E2eeWorkflows composition
  services/           "./services"   ports and port errors
  protocol/           "./protocol"   protocol barrel
  host/               "./host"       backend contract
  adapters/
    node-sqlite/      "./adapters/node-sqlite"
    node-custody/     "./adapters/node-custody"
    loro-streams/     "./adapters/loro-streams"
    indexeddb/        "./adapters/indexeddb"
    browser-custody/  "./adapters/browser-custody"
    browser-crypto/   "./adapters/browser-crypto"
  cloudflare/         "./cloudflare" bundle-time WebAssembly for workerd
  internal/           "./internal"   unstable re-exports for tests and the Lab
    foundation/       bytes, CBOR, identifiers, signatures, content format
    crypto/           content AEAD, epoch HPKE, device keys, composite and P-384 signatures
    ledger/           records, replay, policy, snapshots, admission, feed pages
                      + VerifiedLedger, LedgerFeed
    keys/             envelope, history, staging, reports, delivery
                      + InstalledEpochKeys, InstalledEpochHistory, KeyReceiver,
                        KeyRepair, KeyDistributor, EpochPublisher, EngineKeyringSync
    submission/       LedgerSubmission
    content/          document keys, sealed documents, Streams content codec
    recovery/         recovery identity, vault-v1, workspace recovery + RecoveryVaults
    workspace/        E2eeWorkspace facade, WorkspaceControl, key round, creation check
    pairing/          device pairing codes, requests and approvals
    machine-sharing*.ts  sharing policy codec, generation evidence, execution gate
    testing/          test-only helpers
    lifecycle.ts      admission gate, close guard, own()
```

## Lifecycle

Workflows are **finite** and **scoped**:

- Nothing runs in the background. The application decides when to call
  `resume`, `flushReports`, `reconcileCurrentEpoch` and the rest (at startup,
  on ledger change, on reconnect). Paged calls process one bounded page and
  return a `next` cursor hint; other calls finish one bounded operation.
- Each workflow Layer lives in the application's `Scope`. Two closing behaviors
  refuse new calls when the Scope closes, chosen per workflow:
  - **Admission gate** (`InstalledEpochKeys`, `InstalledEpochHistory`,
    `EpochPublisher`): close waits for admitted calls, because they borrow
    native protection that must settle before buffers are wiped and resources
    released.
  - **Close guard** (`KeyReceiver`, `KeyRepair`, `KeyDistributor`,
    `WorkspaceControl`): close does not wait. In-flight work fails at its next
    guard, so closing never waits on a remote call.

  `VerifiedLedger`, `LedgerFeed`, `LedgerSubmission` and `EngineKeyringSync` have
  neither. After close they fail only when a port or store they use refuses.
  `RecoveryVaults` sessions and `E2eeWorkspace` stop new work and wait for
  admitted operations.

- Each workflow captures its ports once at construction (`own()`), so mutating
  a provided object later cannot swap a capability under in-flight work.
- Native calls are uninterruptible. Interrupting a caller waits until the call
  settles and its plaintext is wiped.
- Workflows never call `Effect.run*`; applications run programs at their entry
  points. Two Promise-shaped owners run the device-key signer's Effect with
  `Effect.runPromise`: the node custody adapter (to open and close it) and recovery
  identity (to open it).

## Trust and durability

- **One rollback guard.** Key workflows obtain ledger state only through
  `VerifiedLedger.current()`. It rejects views that are not genuine, belong
  to another workspace, do not extend what this process saw, or do not contain
  the durable `LedgerPinStore` checkpoint. A genuine newer view is remembered
  in memory even when persisting the pin fails.
- **Originals before network.** Every durable workflow saves its exact
  original bytes (signed record, envelope, report, repair id) before the first
  network step, and retries those bytes. Nothing is re-signed or re-encrypted
  on retry.
- **Results stay until acknowledged.** Ended tasks remain listed by `results`
  until `acknowledge`. Nothing is consumed implicitly.
- **Hints are not authority.** Mailbox statuses, revisions, cursors and server
  lists only schedule work. Only a genuine ledger change ends a task as
  `Obsolete` or `Revoked`.
- **Local tampering** (editing the SQLite files, OS compromise) is outside the
  threat model. Stores verify their own writes and bindings to catch bugs and
  partial failures, not a hostile OS.

## Effect conventions

- **Services**: `Context.Service` classes. Workflows expose `static layer`.
  Ports are plain tags plus JSDoc contracts.
- **Errors**: workflow errors generally use `Schema.TaggedError` with a `reason`
  literal
  (`ReceiveError`, `LocalStoreError`, …). Protocol errors from older modules
  (including `LedgerError`, `ContentError`, `ValidationError`, `LedgerFeedError`,
  `EpochStagingError`, `EpochKeyError`, `PairingError` and `RecoveryVaultError`) keep `Data.TaggedError` with `code`,
  because their codes are part of tested protocol behavior. Each workflow
  declares its complete failure union (`ReceiveFailure`,
  `DistributionFailure`, `EpochPublishFailure`, `SubmissionFailure`). No
  core ledger/key workflow method returns `unknown` errors; some `WorkspaceControl`,
  `RecoveryVaults` and `E2eeWorkspace` methods do, because they pass on application
  and platform failures. Application view
  sources use `LedgerViewSourceError`; protocol failures retain their typed unions.
- **Functions**: public ledger/key workflow methods (including queries and
  acknowledgements) are `Effect.fn('@lody/e2ee-core/<Service>.<method>')`,
  so they appear as spans when the application installs a tracer. Port adapters
  may choose their own tracing boundaries. The library installs no exporter
  and adds no key, plaintext or argument attributes to spans. Internal
  helpers and protocol functions use `Effect.fnUntraced`. Pure checks return
  `Result` and are lifted with `Effect.fromResult`. A function that only wraps
  `Effect.gen` is written as `Effect.fnUntraced` instead.
- **Resources**: `Effect.acquireUseRelease` for every epoch key copy
  (`disposeEpochKey`) and plaintext buffer (`fill(0)`).

## Rationale

Decisions behind this structure: the owning note
[2026-10-16 e2ee-core service architecture](../../../.agents/notes/implemented/architecture/2026-10-16-e2ee-core-service-architecture.md).
Earlier protocol and durability decisions:
[current decisions](../../../.agents/notes/implemented/architecture/2026-10-15-e2ee-current-decisions.md).

## Browser curves and ownership

The opt-in browser adapter imports the Ed25519 transport seed and the X-Wing (`0x647A`)
seed. It supplies the transport public key, a purpose-limited seed handoff to the native
transport, and an encryption capability matching the fixed epoch HPKE suite/domain/AAD;
it does not sign or verify. The transport public key comes from the `wasm/pq-signature`
module; epoch HPKE uses the Rust→WASM X-Wing module
(`wasm/xwing-hpke`, `hpke 0.15` + `XWingRejectNonContrib`) exclusively. Neither has a
pure-JS fallback (clients without WebAssembly, such as iOS Lockdown Mode, fail
closed with guidance; `isWebAssemblyCryptoAvailable()` reports availability).

Raw private key material must not escape behind the `CryptoKeyPair` type.
Core keeps each X-Wing seed in a private WeakMap and exposes frozen metadata handles.
A borrowed HPKE lease keeps the owner's secret alive
through actual crypto settlement, including interruption. Close fences new leases
and transport-seed handoffs before waiting for the bounded set of admitted operations, then wipes
both secrets. Cloned, mixed and closed handles fail.
These handles do not provide native non-extractability or protection against trusted
application code. The platform still owns persistent KEK protection and admission.

All supported Node versions provide global WebCrypto;
missing browser WebCrypto fails instead of importing Node.
`test:browser-crypto` builds for Safari 16.4 with no external imports and executes
in Chromium/WebKit both with native curves disabled (WASM enabled, verifying
end-to-end X-Wing HPKE) and with WebAssembly disabled (verifying fail-closed
rejection while public-key parsing still works). Its separate CI job
installs both engines; normal unit tests need no browser. This is desktop engine
compatibility evidence, not minimum-OS real-device or custody acceptance.

## IndexedDB ownership

The opt-in IDB adapter owns one scoped connection and short native transactions,
not a second verification cache. The account/workspace/genesis database survives
identity replacement; local pairing slots add the device/installation binding.
Retained origins are opaque until the existing ledger workflow qualifies them.
Strict durability is requested, while completion is the observable commit boundary.
Close fences new calls before draining the actual transaction promises, and late
open callbacks cannot revive a closed owner. No transaction waits on crypto or
network. The [service guide](services.md#browser-ledger-and-original-stores)
explains routing, CAS and original retention; the owning architecture note records
the rejected per-device database reset.

## Browser persistent protection

The optional browser-custody Layer provides a scope-wide finite writer, persistent
nonextractable AES-GCM protection and read-only identity originals. The host enters
exclusion before allocation and releases it before network waits; closing drains
actual admitted calls, including native work that outlives cancellation. Short IDB
callbacks retain intent/nonce before crypto and exact ciphertext after it. Two
stable database layouts separate ledger/originals from installation, KEK metadata,
key and snapshot journals without erasing either on replacement. These are local
concurrency/recovery evidence, never another ledger or approval cache.
See [custody and installation](services.md#browser-custody-and-installation).
