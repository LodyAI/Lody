# E2EE architecture and protocol

- [Security whitepaper](whitepaper.md) · [中文](whitepaper.zh.md): version 0.21, approved on 2026-12-04 ([approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#post-quantum-signatures-and-checkpointed-ledger-whitepaper-021)).
- [Permission ledger and interactions (Chinese)](permission-ledger.zh.md)
- [Public foundation contract](../e2ee-foundations.md) · [中文](../e2ee-foundations.zh.md): formats including the approved 0.21 post-quantum revision.
- [v1 wire and persisted formats](formats-v1.md) · [中文](formats-v1.zh.md): exact byte layouts, canonical CBOR schemas, domain strings, and validation rules for the 0.21 post-quantum revision.
- [Web/mobile custody](client-custody.md) · [中文](client-custody.zh.md): platform trust, installation and original-byte ownership; not product activation.
- [Machine sharing](machine-sharing.md) · [中文](machine-sharing.zh.md): owner-only, per-project sharing of a member's machine (approved 0.21 revision).
- [Team isolation](team-isolation.md) · [中文](team-isolation.zh.md): each team inside an Org is its own key domain, with the Org ledger unchanged, and sharing a computer confirms its scope without blocking conversations from outside the team (draft, not implemented; [proposal](../../.agents/notes/proposed/architecture/2026-12-25-e2ee-team-isolation.md)).
- [Execution freshness during a backend outage](execution-freshness-outage.md) · [中文](execution-freshness-outage.zh.md): longer local windows when the latest ledger read gets no answer (approved; implemented in the Node CLI and the optional Rust daemon; desktop/mobile UI notice deferred Post-GA).
- [Invitation trust](invitation-trust.md) · [中文](invitation-trust.zh.md): email invitations trust the server until verified; self-delivered links carry a secret the server never sees (approved 0.21 revision; the link secret and authentication code are implemented, the rest is deferred Post-GA; GA requires explicit approval for email and link invitations).
- [One-line machine install and pairing](one-line-machine-install.md) · [中文](one-line-machine-install.zh.md): one installer command pairs a server into an encrypted workspace and runs it as the managed service after one approval by the generating device (draft; owner decisions of 2026-12-11 and 2026-12-12 recorded, no questions open).
- [Device notes](device-notes.md) · [中文](device-notes.zh.md): readable device names and approval times in encrypted workspace content, never in the ledger or on the server (owner decision 2026-12-10, approved).
- [Control-plane availability](control-plane-availability.md) · [中文](control-plane-availability.zh.md): Owner abandons unusable epochs, byte-based self-service quota, low-order key rejection (approved 0.21 revision).
- [Post-quantum signatures and checkpointed ledger](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md) · [中文](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md): approved and implemented proposal to move control-plane signatures to composite ML-DSA-65 + ECDSA-P384, device signatures to ECDSA-P384, and the ledger to checkpoints with a hot segment. Whitepaper 0.21 and the companion Specs were revised and approved with it.

These Specs describe intended architecture and retain explicit unresolved decisions.
They do not enable product E2EE or approve unfinished protocol formats.

Recovery: [recovery vault](recovery-vault.md), approved. [Checkpoint joins](snapshot-join.md): approved, including the later revision that adds a snapshot read interface. [Atomic removal](atomic-removal.md), [desktop custody](desktop-custody.md) and the [permission ledger](permission-ledger.zh.md) carry approved 0.21 revisions.
