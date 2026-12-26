# E2EE core

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Start at the [reading guide](README.md) ([中文](README.zh.md)): it indexes the
whitepaper, Specs, decisions and this package's docs. Contract:
[foundations Spec](../../specs/e2ee-foundations.md). Rationale for the layout:
[service architecture note](../../.agents/notes/implemented/architecture/2026-10-16-e2ee-core-service-architecture.md).

## Structure

- Entries are exactly `.` (workflows), `./services` (ports), `./protocol`,
  `./host`, `./adapters/node-custody`, `./adapters/browser-crypto`, `./adapters/browser-custody`, `./adapters/indexeddb`, `./adapters/node-sqlite`, `./adapters/loro-streams`, `./cloudflare`
  (bundle-time WebAssembly for workerd) and the unstable `./internal`. Add an export only to the entry whose role it serves.
- Protocol code is pure (Result, plus Effect only for async crypto/verification)
  and imports no service or adapter; [architecture](docs/architecture.md#layers) lists its files
  and the helpers `./protocol` and `./host` re-export from service-importing modules. Workflows depend only on protocol code and
  `services/` tags; never on an adapter, Node API or SQLite. Adapters never decide
  authority. `./host` stays platform-neutral.
- `package.json` declares `"sideEffects": ["./src/cloudflare/index.ts"]` so
  bundlers preserve Cloudflare's bundle-time WASM registration while tree-shaking
  all other modules. Keep synchronous `./protocol` and `./host` helpers in
  internal modules separate from top-level `Effect` runtime and `Schema`
  builders so per-request V8 isolate hosts evaluate them without pulling in
  Effect's top-level `Error.stack` probes.
- Every remote system, platform capability and local store is a port. Do not
  add a workflow input that bypasses one (callbacks, paths, SDK objects).
- Workflows capture ports once with `own()`, declare complete failure unions,
  use `Effect.fn('@lody/e2ee-core/<Service>.<method>')` for public ledger/key workflow methods and
  `Effect.fnUntraced` internally, and never call `Effect.run*`. Only the
  Promise-shaped node custody adapter (to open and close) and recovery identity code (to open) run one,
  each for the device-key signer.
- Close behavior is part of the contract: the admission gate (waits) only where
  native protection is borrowed; the close guard for receive, repair, distribution and
  `WorkspaceControl`. `VerifiedLedger`, `LedgerFeed`, `LedgerSubmission` and `EngineKeyringSync`
  have neither: after close they fail only when a port or store they use refuses.
- `KeyProtector` and `CandidateProtector` stay distinct ports: an unpublished
  rotation key is never protected through the installed-key capability.
- Before changing client custody or installation, read the [client custody Spec](../../specs/e2ee/client-custody.md).
  Its new ports do not enable a host; native bridges stay scoped to protection,
  and installation receipts never grant ledger authority.
  Replacement archives the old receipt atomically without resetting the slot or
  its revision. Client wrapping uses DAG-CBOR text AAD; never expand the ledger
  CBOR subset to encode it. Shared bytes are pinned by `test/client-custody-vector.json`.

Device-local Node SQLite stores (installed keys, ledger pin, ledger feed, receive, repair and
distribution journals, epoch candidates) are pinned by `test/previous-format/state/`, written by
the previous release and opened by its test. Browser/IndexedDB custody is not covered by that
fixture, only by the shared vectors. A change to a covered format either migrates that state, or
regenerates it with `test/previous-format/generate.ts` together with an explicit
compatibility-break note in the PR and owner approval; never edit the fixture or the test to make
it pass silently.

## Documentation

- Every public export, namespace export and service member has JSDoc;
  `docs/surface*.md` lists each entry's exports. Presence is not quality:
  explain ownership, failure and retry semantics when applicable. Update the bilingual
  docs (`README*`, `docs/*`) in the same change as the behavior or surface.
- Port contracts live in their JSDoc and `docs/services.md`; backend rules in
  `docs/backend-guide.md` and `./host`. Keep them in agreement with the code.

## Invariants

Before changing protocol, ledger, custody, keys, persistence or their tests, read
[the core invariants](INVARIANTS.md). Those rules apply throughout this package.

Module rules: [ledger](src/internal/ledger/AGENTS.md), [keys](src/internal/keys/AGENTS.md).

Product content seals prefer installed current keys. Only genuine missing-key
results permit retained published, non-abandoned keys inside the durable fifteen-minute first-observation
budget; uncertain timing fails closed. Membership/device/role checks remain mandatory.
See the [owner tradeoff](../../.agents/notes/implemented/architecture/2026-10-27-e2ee-epoch-receive-barrier.md).

Immutable recovery-package reads borrow independent short-lived master-key copies;
never hold the index mutex across their network waits. Vault close stops new reads
and drains admitted reads before returning; index mutations retain their mutex and CAS.

The reference mailbox limits each sender to 16 non-rejected envelopes per current
slot revision; repairs retain historical originals and rejected-digest entries.

Recovery admission may use the highest authenticated committed epoch and its history,
or the authenticated recovery identity at epoch zero. Report partial key recovery;
never equate restored governance with current-key readiness. New owner transfers
require a successor personal device, and last-personal revocation requires explicit
recovery-loss confirmation in the workflow. Preserve v1 replay rules.

Password unlock reads the eight bounded ciphertext slots through optional
`readEntries`, otherwise with at most four individual reads in flight. It still waits for the complete scan, tests the same two newest
candidates and authenticates the active index and rollback pin before returning.
It does not cache password wraps or reduce Argon2id parameters.
