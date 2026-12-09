# Keep machine pairing recovery bound to its identity and pending session

Status: implemented
Translation: current
PR: [#1945](https://github.com/LodyAI/Lody/pull/1945)

[中文](2026-10-27-e2ee-local-pairing-recovery.zh.md)

## Abstract

Deleting a published machine device original left its access credential at a genesis-only path, so an explicitly approved replacement could not retain its own credential. A second desktop preparation also rotated staged unsigned material before approval. Credential locations now include the signing key, while pending unsigned sessions stay stable until verified admission or original-history settlement. Existing current-format credentials at the former location reopen read-only with strict authenticated binding; no protected format or network protocol changes.

## Decision and ownership

Core custody keeps the existing KEK, authenticated blob format and purpose/genesis/key binding. New credentials publish exclusively at `device-credential-${genesis}-${deviceId}.sealed` (lowercase hex of the formats-v1 §3.2 deviceId; the Ed25519 signing key before the post-quantum key set); exact retries reopen the winner. Corrupt keyed files fail as corrupt. The former genesis-only location was only written by unreleased builds between 2026-10-26 and #1945, before encrypted workspaces reached production, so it is no longer read.

The CLI journal permits replacement of a missing published identity only through a fresh explicit session. The old material, admission and runtime directories remain. Runtime journals and installed-key stores continue to use the signing key in their path, so the replacement does not reopen the previous identity's protected epoch blobs. Published credential paths are distinguished from the unfinished generation, so a transient custody/device-creation failure remains retryable without resetting ownership. A former genesis-only credential is ignored as published evidence only after exact AAD and credential-hash verification, without a keyed file shadowing that read. A creating generation with its own retained credential cannot replace its missing device; same-scope takeover and superseded-generation fencing remain. Missing KEK/selector, unsafe permissions and non-ENOENT device errors remain failures.

Desktop main owns pending approval material and exact signed request originals. Staged unsigned material without admission remains pending across windows, retries and restart. Current exact device state or an exact verified original admission settles unsigned material, including after later revocation. Settlement validates the credential binding and the possession proof for the current member/genesis/device kind/keys before matching current device state or original admission keys and proof; a used key or another member's admission is insufficient. An already admitted device may settle without a new signed request; signed uncertain requests still require their verified original or competing parent. The existing all-null superseded receipt/retirement contract is unchanged. The purpose-limited possession input also carries the existing schema-validated machineId, so settlement preserves the machine-bound proof required by PR19; crypto fields remain explicitly constructed, without raw-material spreading or a decoder fallback. Shared workspace serialization and native Scope release remain the owners; no network call or new cancellation policy is introduced.

## Rule placement

The CLI instruction scope keeps binding rules while their explanations stay with the owning notes. The Fleet PR poller has hosted GitHub ports independent of the workspace cloud port, so disabling that port alone cannot prevent repository/branch disclosure. The catalog sidecar avoids old v1 schemas discarding `contentMode`; caching an unknown mode could otherwise reopen it as plaintext offline. SQLite may roll back a journal or checkpoint WAL before application validation, even for a rejected format. The file-global clock floor can expire new requests across workspaces and restarts until time catches up after a forward jump; the [journal proposal](../../proposed/architecture/2026-10-26-e2ee-realtime-journal.md) retains that accepted limit. This placement changes no product behavior or approval.

## Evidence and limits

Independent combination checks with PR19 exercise pending/reopened sessions, interrupted activation and later revocation; the existing machineId rejection and signature-tampering cases remain strict. The exact machine-admission fixture supplies the same machineId as the approved material. Real crypto, SQLite and file tests cover device-only loss through pairing-required, explicit preparation, admission, mailbox key installation and activation; old credential bytes and runtime evidence remain. Custody tests cover read-only filename compatibility, other-key isolation and corrupt keyed-file fallback rejection. Desktop tests exercise repeated preparation/staging before approval, exact request retry after reopen, genuine settlement and superseded retirement. Ordinary workspaces do not enter these modules. The full CI and desktop smoke gates remain required; synthetic protection does not establish real keychain, packaged app or remote-pairing acceptance.

This corrects the partial-custody rejection in the earlier [pairing note](../../proposed/architecture/2026-10-26-e2ee-machine-pairing-journal.md): rejection still protects unfinished generations, while a published identity can recover with a fresh session and a distinct credential location.
