# E2EE architecture and protocol drafts

- [Security whitepaper](whitepaper.md) · [中文](whitepaper.zh.md): version 0.21, approved on 2026-12-04 ([approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#post-quantum-signatures-and-checkpointed-ledger-whitepaper-021)).
- [Permission ledger and interactions (Chinese)](permission-ledger.zh.md)
- [Public foundation contract](../e2ee-foundations.md) · [中文](../e2ee-foundations.zh.md): implemented formats and the approved 0.21 post-quantum revision.
- [v1 wire and persisted formats (draft)](formats-v1.md) · [中文](formats-v1.zh.md): exact byte layouts, canonical CBOR schemas, domain strings, and validation rules for the 0.21 post-quantum revision.
- [Web/mobile custody](client-custody.md) · [中文](client-custody.zh.md): platform trust, installation and original-byte ownership; not product activation.
- [Machine sharing](machine-sharing.md) · [中文](machine-sharing.zh.md): owner-only, per-project sharing of a member's machine (approved 0.21 revision).
- [Execution freshness during a backend outage](execution-freshness-outage.md) · [中文](execution-freshness-outage.zh.md): longer local windows when the latest ledger read gets no answer (approved, CLI implemented; desktop/mobile UI notice deferred Post-GA).
- [Invitation trust](invitation-trust.md) · [中文](invitation-trust.zh.md): email invitations trust the server until verified; self-delivered links carry a secret the server never sees (approved 0.21 revision, deferred Post-GA; GA requires explicit approval for email invitations).
- [One-line machine install and pairing](one-line-machine-install.md) · [中文](one-line-machine-install.zh.md): one installer command pairs a server into an encrypted workspace and runs it as the managed service after one approval by the generating device (draft; owner decisions of 2026-12-11 and 2026-12-12 recorded, no questions open).
- [Device notes](device-notes.md) · [中文](device-notes.zh.md): readable device names and approval times in encrypted workspace content, never in the ledger or on the server (draft; owner decision 2026-12-10).
- [Control-plane availability](control-plane-availability.md) · [中文](control-plane-availability.zh.md): Owner abandons unusable epochs, byte-based self-service quota, low-order key rejection (approved 0.21 revision).
- [Post-quantum signatures and checkpointed ledger](../../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md) · [中文](../../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md): approved proposal, not yet implemented, to move control-plane signatures to composite ML-DSA-65 + ECDSA-P384, device signatures to ECDSA-P384, and the ledger to checkpoints with a hot segment. Whitepaper 0.21 and the companion Specs were revised and approved with it; the code still uses Ed25519 until the implementation phases land.
- [Scoped cloud machines (v1 base ledger registry + delegated grants)](../../.agents/notes/proposed/architecture/2026-12-04-e2ee-scoped-cloud-machines.md) · [中文](../../.agents/notes/proposed/architecture/2026-12-04-e2ee-scoped-cloud-machines.zh.md): owner-decided pre-GA v1 base format design (`(i)-refined`) adding a dedicated `cloudMachines` registry table (`tags 14–16`, `cloudMachinesRoot`, 23-element `SnapshotV7`, no `capability 3`) with default zero permissions, zero `K_e` delivery, one-way execution control, and explicit per-session delegated grants; v1 base format ships before E2EE opens while the cloud-machine runtime is gated separately.
- [Migration ownership and validation](../../.agents/docs/e2ee-migration.md) · [中文](../../.agents/docs/e2ee-migration.zh.md)

These Specs describe intended architecture and retain explicit unresolved decisions.
They do not enable product E2EE or approve unfinished protocol formats.

Recovery: [recovery vault](recovery-vault.md), approved. [Checkpoint joins](snapshot-join.md), [atomic removal](atomic-removal.md), [desktop custody](desktop-custody.md) and the [permission ledger](permission-ledger.zh.md) carry approved 0.21 revisions.
