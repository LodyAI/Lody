# E2EE architecture and protocol drafts

- [Security whitepaper](whitepaper.md) · [中文](whitepaper.zh.md)
- [Permission ledger and interactions (Chinese)](permission-ledger.zh.md)
- [Public foundation contract](../e2ee-foundations.md) · [中文](../e2ee-foundations.zh.md): implemented formats, with the 0.21 post-quantum revision as a draft.
- [v1 wire and persisted formats (draft)](formats-v1.md) · [中文](formats-v1.zh.md): exact byte layouts, canonical CBOR schemas, domain strings, and validation rules for the 0.21 post-quantum revision.
- [Web/mobile custody](client-custody.md) · [中文](client-custody.zh.md): platform trust, installation and original-byte ownership; not product activation.
- [Machine sharing](machine-sharing.md) · [中文](machine-sharing.zh.md): owner-only, per-project sharing of a member's machine (draft 0.21 revision of an approved baseline).
- [Execution freshness during a backend outage](execution-freshness-outage.md) · [中文](execution-freshness-outage.zh.md): longer local windows when the latest ledger read gets no answer (approved, CLI implemented; desktop/mobile UI notice deferred Post-GA).
- [Invitation trust](invitation-trust.md) · [中文](invitation-trust.zh.md): email invitations trust the server until verified; self-delivered links carry a secret the server never sees (draft, deferred Post-GA; GA requires explicit approval for email invitations).
- [Control-plane availability](control-plane-availability.md) · [中文](control-plane-availability.zh.md): Owner abandons unusable epochs, byte-based self-service quota, low-order key rejection (draft 0.21 revision of an approved baseline).
- [Post-quantum signatures and checkpointed ledger](../../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md) · [中文](../../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md): proposal under review to move control-plane signatures to composite ML-DSA-65 + ECDSA-P384, device signatures to ECDSA-P384, and the ledger to checkpoints with a hot segment. Whitepaper 0.21 and the companion Specs are revised with it; those previously approved return to draft until the owner approves the revision, and the code still uses Ed25519.
- [Migration ownership and validation](../../.agents/docs/e2ee-migration.md) · [中文](../../.agents/docs/e2ee-migration.zh.md)

These Specs describe intended architecture and retain explicit unresolved decisions.
They do not enable product E2EE or approve unfinished protocol formats.

Recovery: [recovery vault](recovery-vault.md), a draft revision of an approved baseline. [Checkpoint joins](snapshot-join.md), [atomic removal](atomic-removal.md) and [desktop custody](desktop-custody.md) are also draft 0.21 revisions of approved baselines. The [permission ledger](permission-ledger.zh.md) had a limited approval scope and is now a draft 0.21 revision.
