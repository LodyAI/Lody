# @lody/e2ee-core — reading guide

[中文导读](README.zh.md)

End-to-end encryption for collaborative documents synced over an untrusted
backend. A **signed membership ledger** decides who belongs to a workspace and
which **epoch key** is current. Devices deliver that key to each other through
an untrusted mailbox. Documents are sealed with keys derived from it. The
backend stores ciphertext and relays messages, but cannot read content, forge
membership or roll a device back.

The library is not tied to Lody or to Convex. Every remote system, platform
capability and local store is a service you provide, so it fits any app that
syncs through Loro / Durable Streams or a comparable append-only log.

## Availability

The service architecture is reusable, but this is currently a private workspace
package (`private: true`, version `0.0.0`), not a published SDK. Cloud composition
wires these services for desktop, CLI and mobile. The public OSS desktop stays
local-only. New encrypted-workspace creation stays behind the developer preference.
[Bootstrap](../../.agents/docs/e2ee-workspace-bootstrap.md). Node SQLite, Loro Streams and opt-in browser ledger/original IndexedDB adapters
are provided, together with opt-in browser custody and key/snapshot journals. Platform qualification remains a host responsibility. Backend ports and
`/host` define what another backend must implement; they do not deploy a server.

Web/mobile custody has an [approved contract](../../specs/e2ee/client-custody.md) and
opt-in client protection/installation ports in the services entry. Optional adapters implement browser protection; no product host or native implementation is enabled by those declarations. The opt-in browser crypto
adapter imports independent raw Ed25519 and X-Wing 32-byte seeds into Scope-owned capabilities;
it supplies no persistent protection or host admission. The IndexedDB adapter retains
ledger origins/suffixes, pins, submission results and pairing/approval/claim originals.
A separate client database retains installation and key/snapshot journals; browser-custody supplies nonextractable AES-GCM protection. Approval verification and network orchestration remain host responsibilities.

### Private conversations (opt in)

A trusted host can bind an installed `PrivateSessions` keyring to a Streams
document. Keep the borrowed reading keys alive until their bindings close,
then dispose the keys. Publish only after explicit owner approval. Retain original
envelopes before sending. Install a new cut only after verifying and persisting
the change. Until then, existing writers continue using their local cut. An
offline writer can still send data readable by a former recipient.
This API does not enable private mode in existing clients or protect copies
outside the bound stream. See the [wire format](src/internal/private-session/README.md).

## Start here

| You want to… | Read |
| --- | --- |
| understand the protocol and its guarantees | [whitepaper](../../specs/e2ee/whitepaper.md) ([中文](../../specs/e2ee/whitepaper.zh.md)) |
| integrate E2EE into an app | [services](docs/services.md) → [workflows](docs/workflows.md) (start from `E2eeWorkspace`) → [surface](docs/surface.md) |
| implement a backend (mailbox, staging, ledger log) | [backend guide](docs/backend-guide.md) and `@lody/e2ee-core/host` |
| implement key custody on a platform | [`DeviceIdentity`, `KeyProtector`, `CandidateProtector`](docs/services.md#platform-ports) |
| store state somewhere other than SQLite | [local storage ports](docs/services.md#local-storage-ports) |
| review or change this package | [architecture](docs/architecture.md), then [AGENTS.md](AGENTS.md) |
| see everything working with real faults | the E2EE Lab, [`packages/e2ee-lab`](../e2ee-lab/README.md) |

## Entries

The protocol entry includes `sealPresenceContent` / `openPresenceContent`,
`sealRpcRequestContent` / `openRpcRequestContent` and `sealRpcResponseContent` /
`openRpcResponseContent`. They compose content frame v1 cryptography for
purposes 7/8/9 over opaque payload bytes. Callers supply trusted resource scope,
installed epoch key and expected signer; the helpers own and dispose their derived
leaf. They do not validate an RPC body, request/result correlation, presence TTL,
machine binding, ledger permissions or freshness. Keep those gates in the trusted
host before enabling a channel. Retain the returned original frame for retries;
running a seal again creates a new encryption.

The protocol entry also provides an owner-signed complete machine-sharing codec,
resource binding, version verification and pure execution gate.
Policies use current-only v4, with independent read-only session grants. Clients verify
only the latest service-accepted original and its historically admitted owner-personal signer.
Revoking that signer leaves grants effective and prompts nonblocking review/re-sign;
new seals/commits still require an active device. This trusts commit-time service admission. Local high-water
pins reject lower revisions and differing digests at the same revision; missing older
policy revisions do not block reads. Parent digests remain server CAS metadata. The backend
entry admits opaque owner frames; platform/cloud-api define the matching CAS
DTOs. See the [sharing note](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-machine-sharing.md).

The signed sharing format is current-only v4. Every scope includes a generation:
the initial machine admission's deviceId of its uninterrupted atomic-replacement chain.
`verifyMachineSharingGeneration` reads that generation from the verified ledger state;
when you also pass the optional `admissionChain`, it checks every original admission
record at its genuine ledger position. Supply its opaque `machineGeneration` evidence
to seal/open/admission/execution calls. Removal/readmission starts a new
resource at revision 1 with private defaults; atomic replacement retains the root.
A supplied chain needs a view that verified those positions; a compact view without
them refuses it. Server hints or removed-policy high waters are never a substitute.

| Import | Contents | Stability |
| --- | --- | --- |
| `@lody/e2ee-core` | workflows (`KeyReceiver`, `EpochPublisher`, …), their errors and results, `E2eeWorkflows` | public |
| `@lody/e2ee-core/services` | ports to implement or provide, port errors | public |
| `@lody/e2ee-core/protocol` | the pure protocol: bytes, CBOR, ledger verification, envelopes, content format | public |
| `@lody/e2ee-core/host` | what a backend must enforce, staging wire schemas (no Node APIs) | public |
| `@lody/e2ee-core/adapters/browser-crypto` | Scope-owned Ed25519 transport public key and opaque X-Wing handles; no signing, storage or host enablement | public |
| `@lody/e2ee-core/adapters/indexeddb` | scoped ledger/original stores, installation and key/snapshot journals | public |
| `@lody/e2ee-core/adapters/browser-custody` | single-writer, nonextractable AES-GCM KEK and wrapped originals; no host approval | public |
| `@lody/e2ee-core/adapters/node-custody` | Node device keys, access credentials and key protection under a host-supplied KEK wrapper | public |
| `@lody/e2ee-core/adapters/node-sqlite` | SQLite implementation of the ledger, key, submission and recovery local stores, reference mailbox backend and snapshot journal | public |
| `@lody/e2ee-core/adapters/loro-streams` | `LedgerLog` / `LedgerFeedSource` over a Loro / Durable Streams control stream | public |
| `@lody/e2ee-core/cloudflare` | Imported once in a Cloudflare Worker so X-Wing HPKE and the post-quantum signature-key module run in WebAssembly (workerd forbids runtime compilation; neither has a JS fallback); other runtimes need nothing ([X-Wing decision](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-xwing-hpke.md)) | public |
| `@lody/e2ee-core/internal` | internals for this repository's tests and the Lab | **unstable** |

## A composition in one screen

```ts
import { Effect, Layer } from 'effect';
import { E2eeWorkflows, KeyReceiver, LedgerFeed } from '@lody/e2ee-core';
import { DeviceIdentity, KeyProtector, CandidateProtector, WorkspaceScope } from '@lody/e2ee-core/services';
import { sqliteLocalStores } from '@lody/e2ee-core/adapters/node-sqlite';
import { streamsLedgerLog } from '@lody/e2ee-core/adapters/loro-streams';

const app = E2eeWorkflows.pipe(
  Layer.provideMerge(LedgerFeed.viewSource),
  Layer.provideMerge(LedgerFeed.layer({ origin: { kind: 'genesis', record }, expected, budget })),
  Layer.provideMerge(
    Layer.mergeAll(
      sqliteLocalStores({ directory, mode: 'create-or-open' }),
      streamsLedgerLog({ stream, checkpoint, budget }),
      myKeyMailbox,        // your KeyMailbox adapter
      myStagingStore,      // your EpochStagingStore adapter
      myPublicationSource, // EpochPublicationSource
      KeyProtector.layerFromPromises(nativeInstalledKeyProtection),
      CandidateProtector.layerFromPromises(nativeCandidateProtection),
    )
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(WorkspaceScope, { genesis }),
      Layer.succeed(DeviceIdentity, { signer, ledgerSigner, encryptionKeyPair }),
    )
  )
);

// Finite steps; the application decides when to run them.
const onStartup = Effect.gen(function* () {
  const receiver = yield* KeyReceiver;
  yield* receiver.resume();
  yield* receiver.fetchAndInstall();
  yield* receiver.flushReports();
});
```

## Code map

```text
src/
  index.ts, workflows.ts   "."        workflows and composition
  services/                "/services" ports
  protocol/                "/protocol" pure protocol barrel
  host/                    "/host"     backend contract
  cloudflare/              "/cloudflare" bundle-time WebAssembly for workerd
  adapters/browser-crypto/ Transport public key and X-Wing handles from raw seeds
  adapters/indexeddb/      Browser ledger/original, installation, key/snapshot journals
  adapters/browser-custody/ Scoped Web Locks and persistent AES-GCM protection
  adapters/node-custody/   Node device originals, credentials, KEK protection
  adapters/node-sqlite/    SQLite stores, reference mailbox backend, snapshot journal
  adapters/loro-streams/   Streams ledger log and feed source
  internal/                implementation: foundation, crypto, ledger, keys, submission,
                           content, recovery, workspace, pairing, machine sharing
test/                      behavior suites (real SQLite, real crypto, child processes)
scripts/check-public-docs.ts  JSDoc and surface documentation check
docs/                      architecture, services, workflows, surface, backend guide
```

Module notes for protocol internals: [ledger](src/internal/ledger/README.md),
[keys](src/internal/keys/README.md),
[Streams adapter](src/adapters/loro-streams/README.md),
[documents](src/internal/content/README.md).

## Documents to read

- **Protocol**: [whitepaper](../../specs/e2ee/whitepaper.md), the
  [E2EE spec index](../../specs/e2ee/README.md),
  [foundations spec](../../specs/e2ee-foundations.md),
  [atomic removal](../../specs/e2ee/atomic-removal.md),
  [publisher key recoverability](../../specs/e2ee/publisher-key-recoverability.md).
- **Decisions**: [current decisions](../../.agents/notes/implemented/architecture/2026-10-15-e2ee-current-decisions.md),
  [open contracts](../../.agents/notes/proposed/architecture/2026-10-15-e2ee-open-contracts.md),
  [service architecture](../../.agents/notes/implemented/architecture/2026-10-16-e2ee-core-service-architecture.md).
- **This package**: [architecture](docs/architecture.md),
  [services](docs/services.md), [workflows](docs/workflows.md),
  [surface](docs/surface.md), [backend guide](docs/backend-guide.md).

## Questions

**Do I need Convex or Lody Cloud?** No. You need a ledger log with conditional
append (Loro / Durable Streams works out of the box), a key mailbox and a
staging store. Implement them on any stack: [backend guide](docs/backend-guide.md).

**What can the server see?** Metadata only: identifiers, epochs, sizes, timing and
the plaintext signed ledger (members, roles, devices and public keys). Never keys or
document plaintext. See [the full list](../../specs/e2ee/whitepaper.md#13-metadata-visible-to-the-service).

**How does a new device get the key?** It is admitted by a signed ledger
record. Existing devices see it in the ledger and `KeyDistributor` sends it an
envelope through the mailbox. The new device runs `KeyReceiver.fetchAndInstall`.

**How do I encrypt a document?** For Loro over Streams, use
`streamsDocumentBinding` as the document's payload protection. Otherwise use
`sealDocument` / `openDocument`. See [workflows](docs/workflows.md#documents).

**How do I rotate the key or remove a member?** `EpochPublisher.publish()` /
`publishRemoving(membershipId)`, or `publishRevokingDevice(deviceId)` for another device
of your own membership. Removal and rotation are one signed record, and the new epoch
key is never sent to the removed member or device, so they cannot read content sealed
with it. For at most 15 minutes after it first verifies the new epoch, a writer that does
not have the new key yet may still seal with the newest earlier key it holds; a writer that has not seen the record also still uses
the old key. Holders of the old key can decrypt those frames if they obtain them. An unknown CAS
resumes a matching retained submission instead of staging again
([pending publication recovery](../../.agents/notes/implemented/bug-fix/2026-10-28-e2ee-pending-publication-recovery.md)).

**What if a device crashes mid-operation?** Every durable workflow saves the exact
originals it sends before sending them. Call `resume` / `flush…` after restart; the
same bytes are retried and nothing is re-signed.

**How is rollback prevented?** `VerifiedLedger` pins the newest verified
checkpoint durably and refuses any view that does not contain it.

**Where are keys stored?** `InstalledEpochKeys` holds installed key material; unpublished
rotation keys stay behind `CandidateProtector` in `EpochPublisher`, and `EngineKeyringSync`
copies installed keys only into the local native engine. Installed-key blobs are protected by your `KeyProtector` and stored by `InstalledKeyStore`;
callers receive opaque keys they must dispose.

**What if all devices are lost?** A recovery device whose keys live in an
encrypted vault (recovery file, passkey or password) admits a new personal device:
`E2eeWorkspace.restoreFromRecovery`. See [workflows](docs/workflows.md#recovery).

**Is there a background loop?** No. Every operation is finite, and paged ones return
a `next` hint; the application schedules calls.

**What errors can a call return?** Method signatures name their typed errors;
JSDoc explains the behavior and ownership contract. Each workflow exports its
full union (`ReceiveFailure`, …). Branch on the documented tag, `reason` or
protocol `code`. Some errors retain an opaque adapter `cause` for local
diagnostics; never display or export it raw.

**How do I test my integration?** Use the SQLite adapters, the reference
mailbox (`makeSqliteKeyMailbox` + `referenceKeyMailbox`) and the suites in
`test/` as examples. The Lab reproduces protocol attacks end to end.

## Checks

```sh
pnpm --filter @lody/e2ee-core typecheck
pnpm --filter @lody/e2ee-core test        # includes the public-docs test
pnpm --filter @lody/e2ee-core check:docs  # exports, namespaces and service members
```

Tests use fixed synthetic vectors, real SQLite, real P-384, ML-DSA-65 and X-Wing HPKE and child
processes. The `test/generate-*.py` scripts regenerate synthetic vectors, except that
`ledger-v2-vector.json` is never regenerated after the [ledger freeze](INVARIANTS.md).
`ledger-rejections-v1-vector.json` extends that chain with records that each break one rule of
formats-v1 §2–§4; add a case there when a ledger rule is added, and copy the file to loro-repo,
whose Rust tests run the same bytes. `pq-boundary-vector.json` holds published ML-DSA-65,
ML-KEM-768 and P-384 boundary cases chosen by `test/select-pq-boundary-vectors.py`.


Streams adapters and the Lab use the workspace catalog version. Node hosts can share
[KEK custody](docs/surface.md#lodye2ee-coreadaptersnode-custody) while supplying their own OS wrapper.


```sh
pnpm --filter @lody/e2ee-core test:browser-custody
```

The optional [`@lody/e2ee-client`](../e2ee-client/README.md) package composes personal
device approval/open/key delivery/management/RPC over these ports. Its paged
public approval evidence and encrypted RPC originals use the stable client
layout; stores still grant no permission. This does not enable product runtime
assembly or native mobile custody.

Owner personal devices can recover a stranded epoch from a held base key using `EpochPublisher.publishAbandoning(baseEpoch)` after declaring capability 2. See [control-plane availability](../../specs/e2ee/control-plane-availability.md).
