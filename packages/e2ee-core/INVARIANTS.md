# E2EE core invariants

- Preserve wire algorithms, domains and versions. Expected malformed input
  returns typed errors; never silently repair or downgrade bytes. The ledger v1 baseline
  (records v2, formats-v1 Part A) freezes at the first production creation; after that it
  stays verifiable forever and the independent `test/ledger-v2-vector.json` is never
  regenerated. Evolve only by
  [capability declaration or a new ledger](../../specs/e2ee-foundations.md#format-compatibility).
  Ledger records carry composite ML-DSA-65 + ECDSA-P384 signatures and name devices by
  deviceId; replay verifies them synchronously (WebAssembly ML-DSA, Node `node:crypto`
  OpenSSL when available or `@noble/curves` P-384 after the shared strict pre-checks).
  Possession evidence stays off the ledger.
  Other formats are current-only: no legacy import, conversion or downgrade.
- Enforce CBOR limits before full expansion or copying; charge shared values by
  expanded size and reject cycles without unbounded traversal.
- Trusted genesis, resource, epoch, purpose and signer come from independently
  verified context; frame metadata is unverified. A valid signature establishes
  neither permission nor AEAD validity.
- Ed25519 transport public keys require canonical nonzero prime-subgroup A
  (`zip215: false`); private exact caches keep these shape checks. Browser
  private handles stay opaque and cannot cross isolates. Their owner stops
  admission and drains HPKE and transport handoffs before wiping private bytes;
  shape-compatible objects never become valid handles.
  Epoch HPKE uses fixed Base X-Wing (`0x647A`, ML-KEM-768 + X25519) / HKDF-SHA256 /
  ChaCha20Poly1305 (`lody-e2ee/hpke-epoch/v2\0`, outer signature `lody-e2ee/epoch-env/v3\0`)
  exclusively via `wasm/xwing-hpke` (rebuilt only by its `build.mjs`, using
  `XWingRejectNonContrib`). There is no pure-JS fallback for X-Wing private-key
  operations; without WebAssembly, X-Wing operations fail closed (`isWebAssemblyCryptoAvailable()`
  reports `false`, `test/xwing-hpke-wasm.test.ts`). Rationale:
  [X-Wing HPKE decision](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-xwing-hpke.md).
  Post-quantum signature primitives (used by custody to derive every device key bundle
  and deviceId: local-device v2, client custody and recovery package v2) derive ML-DSA-65 ξ, both
  P-384 scalars and the Ed25519 transport key only inside `wasm/pq-signature` (rebuilt only
  by its `build.mjs`); JavaScript never computes on secret scalars and has no private-key
  fallback. P-384 private keys enter WebCrypto as non-extractable PKCS#8 that includes the
  public key. Every P-384 verifier first requires a 97-byte on-curve point with coordinates
  below p and a 96-byte `r||s` with 1 ≤ r < n, 1 ≤ s ≤ (n−1)/2; signers emit low-S
  (`test/pq-signature.test.ts`).
  Asynchronous composite verification takes its own copy of key, ctx, message and
  signature at entry; ML-DSA, P-384 and the success cache all use that copy. The
  synchronous form reads its input without suspending and never writes the cache. Only a complete
  asynchronous verification (WebAssembly ML-DSA plus WebCrypto ECDSA after the strict
  pre-checks) adds an exact tuple to the bounded success cache that synchronous replay
  consults. A cache hit proves the mathematics only, never permission or authority.
  Separately, `wasm/pq-signature` keeps the last 8 expanded ML-DSA-65 public keys, matched by
  their full bytes. It caches keys, not results, and every signature is still verified.
  `test/pq-signature-vector.json` comes from an independent Python generator
  (cryptography + dilithium-py) written from the byte layouts; never regenerate it
  from this code.
- Byte wrappers own copies. Epoch keys have no public byte export; private keys
  stay with the platform. The single exception is `EngineKeyringSync`: it copies verified epoch
  keys and admitted public keys only into the local native engine connection of
  the same installation, through `EngineKeyringSink` and its binary install
  frames, and wipes every copy on every exit. The platform installs its own
  derived P-384 device signing key; the library never sees it. The engine exposes content sealing and
  opening only: it never signs ledger or governance records, never returns key
  material and never becomes ledger authority. Every key copy and plaintext buffer is disposed with
  `acquireUseRelease`; native calls are uninterruptible.
- Ledger authority starts only at caller-pinned genesis plus expected head/count,
  or a module-created view. `VerifiedLedger` is the only source of ledger state
  for the key workflows (install, receive, repair, distribute, publish, engine keyring);
  it remembers genuine views even when the pin write fails. New workflows must use it too.
- Historical attribution and epoch packets come only from verified views.
  Revocation keeps old author identity but grants no current write permission;
  Recovery and Guest never write; active writer devices may seal a retained published,
  non-abandoned epoch. With `writeEpoch: 'current'` the Streams binding does so only within the
  fifteen-minute budget.
  rotationRequired only advises administrators and must not block new seals.
- Documents: current write checks precede encryption and repeat after
  signing; historical signature evidence is neither permission nor AEAD validity.
  Streams snapshot and update reads authenticate historically admitted authors;
  revocation does not invalidate their signatures. Never-admitted keys fail closed.
  Host admission (header 3 batches, position-bound header 4 snapshots) checks the
  genuine current writer, submitting signer, resource/model/epoch and the complete
  original before forwarding. Snapshot publication keeps exact signer/offset/digest
  identities; uncertain native outcomes stay Pending; one owner serializes writes.
- Realtime content primitives compose only content purposes 7/8/9/11. Their
  resource and expected signer come from independently trusted caller context;
  opaque payload authentication grants no membership, freshness or execution
  authority. Keep application body codecs, target binding and send/rotation gates
  in the authorized integration; never expand `sealDocument` for these purposes.
- Machine-sharing policies remain independent of ledger records. Execution by
  another member requires the current machine owner's historically admitted personal-device signature on the latest
  service-accepted v4 policy (composite-signed with signer key bundle);
  the owner's own membership needs no policy. Signer revocation prompts review without withdrawing its grants.
  New seals/commits still require an active owner device. Local high-water pins reject rollback and
  same-revision forks; parent digests order server CAS writes, not client history proofs. Generation evidence qualifies
  the current machine from its verified ledger state (`generationId`); removal
  starts a new signed resource, while atomic replacement preserves its root.
  Hosts own latest-head freshness,
  resource-bound durable pins and actual local-project resolution. See the
  [sharing proposal](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-machine-sharing.md).
- Apart from history packets, which carry the base epoch key encrypted under the new key
  in the ledger, an epoch key leaves a device only as an epoch envelope from `prepareEpochEnvelope`:
  rotation staging (tags 7, 8, 11, 12, 16), redistribution, join and account-pairing
  deliveries all reach it, and its recipient must be a current device of a genuine
  `LedgerView` at the current epoch (for rotation staging, the verified view that the
  signed candidate record produces). Cloud machines (tags 14–16) are never devices:
  they receive no epoch key and sign no record, including tag 13. No genuine view (replay, snapshot or retained
  restore) contains or passes an unsupported capability declaration: each stops with
  `upgrade-required`. Therefore a device admitted after such a declaration (for
  example a future capability 3 kind) never receives an epoch key from this code, and
  a host whose refresh fails with `upgrade-required` sends nothing. Recovery only
  receives envelopes addressed to R and installs keys on its own host. Never add a
  path that picks recipients from storage, a server list or caller input instead of
  that view (`test/keys/distribution.test.ts`, `test/keys/epoch-rotation.test.ts`).
- Authorization halt (formats-v1 §4.5): once a host sees `upgrade-required`, the durable
  `LedgerPinStore.upgradeRequired` halt (position and hash of the record or snapshot head
  that stopped verification) makes `VerifiedLedger.current()` refuse, even for an older
  verified view, across restarts and for every instance over the same store (each
  authorization reads the persisted value). For a continuously replayed ledger, only a view
  that verified that exact record at that position clears it; a different, longer history
  never does. This guarantee does not cover checkpoint joins yet.
  Clearing removes only that exact halt: a later halt recorded meanwhile is kept.
  A higher snapshot, manifest or retained-state version is `upgrade-required` too. Hosts then authorize no execution intent or schedule, serve no
  machine RPC, accept no new content frame and deliver no key. Outbound they seal or
  publish no content frame or snapshot (drafts stay local), sign no execution intent,
  send no RPC request, `rpc-secret` envelope or session-share delivery, and stop running
  turns. They may show content already verified and stored, and prompt for an update.
  Never clear it from remote input. Content writers and machine-execution requesters
  are allowlisted device kinds; an unknown kind is refused.
- Key rounds attempt receive and distribution independently; report each outcome
  and retain the failed phase's retry cursor. Unknown senders request ledger refresh.
- Durable workflows persist exact originals before any network step, retry
  those bytes, never re-sign, and keep results until explicit acknowledgement.
  Remote hints never end a task; only genuine ledger changes do.
- Local store mutations are atomic, verify their own write and binding in the
  same transaction, and never become authority. No transaction spans crypto or
  network I/O.
- IndexedDB routing stays stable across device replacement: one account/workspace/genesis
  database retains pins and originals. Pairing rows additionally bind the local device,
  installation, session and purpose. No receipt or stored state grants approval.
  Mutations resolve only on transaction completion; close fences new calls and drains
  admitted native transactions. Missing/corrupt existing storage never resets a pin.
  Rebase validates the entire contiguous suffix, record shape and count/byte totals
  before deleting covered rows in the same transaction.
- Client hosts enter `ClientCustodyWriter.run` before allocating an identity and
  hold it through finite local protection/storage work, releasing before network.
  `ClientIdentityOriginals` supplies retained wrappers, never approval; authenticate
  keys before ready. Read the adapter rules for [custody](src/adapters/browser-custody/AGENTS.md)
  and [IndexedDB](src/adapters/indexeddb/AGENTS.md) before changing those boundaries.
- Tests use fixed synthetic vectors, real SQLite and crypto, explicit signals;
  never captured transcripts, real keychains or private designs.
- TypeScript Worker fixtures preload `test/worker-loader.mjs` to register tsx
  inside the worker; `--import tsx` alone does not resolve their imports on Node 22.
