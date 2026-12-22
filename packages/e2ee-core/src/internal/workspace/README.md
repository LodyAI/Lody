# Workspace consumer

`E2eeWorkspace` (exported from `@lody/e2ee-core`) is the platform-neutral
composition facade over the workflows; see [workflows](../../../docs/workflows.md#e2eeworkspace).

Provide an explicit `WorkspacePlatform` Effect Layer. Its scoped acquisition returns
the workspace's ports (`WorkspacePorts`: Streams log and feed sync, staging/mailbox,
stores, protectors, identity), recovery configuration and model storage; the facade
builds `E2eeWorkflows` and `WorkspaceControl` from them. `create` initializes these supplied
workspace resources. The Lab creation adapter first reads back its protected initial
key, then resumes the original signed-genesis journal over authenticated HTTP;
remote creation remains an explicit platform capability.
`open` reopens retained originals and independently selected pins. The static recovery entry invokes the real vault workflow, closes its temporary R
scope, and rechecks newly admitted personal C before opening C resources. Owned
opaque recovered keys transfer into C’s protected store; all temporary copies are
disposed. Pending/Conflict return no workspace. A Committed result also reports
`partialEpochKey` when only an earlier epoch key could be recovered. Known gap: the entry reads
every epoch from zero to the recovered one, so it fails after the admission commits when an
abandoning publication skipped an epoch whose key recovery does not return.

The facade owns common close, command serialization, finite key rounds, installed
history and content bindings. A receive failure still permits reconciliation and
delivery. `WorkspaceKeyRoundFailure` retains both phase results and their independent
retry cursors. Unknown sender rows request ledger refresh without digest rejection;
only verified retired identities can supply deterministic retirement diagnostics. `execute` returns the
`LedgerSubmission` outcome `Committed` or `Conflict` and never silently re-signs; an unknown
outcome fails with `SubmissionError` reason `unconfirmed` and keeps the original for `resume`.
`rotate`/`removeMember` use `EpochPublisher`; its staging, publication and protection ports are
required parts of `WorkspacePorts`. `document` returns
seal/open/position-bound snapshot plus the platform's native document owner.

`rotationStatus()` returns `rotationRequired`, `epoch` and `mayRotate` from the
current verified view. Only an active Owner/Admin personal device has `mayRotate`;
this reports permission, not whether a publisher adapter was configured. Refresh
explicitly to observe remote changes. The query never signs or publishes. Lab's
`rotateIfRequired` refreshes, reads this signal and invokes the same publisher only
when rotation is needed and permitted; explicit manual rotation stays available.

`recovery.setup/test/status` use the explicitly configured recovery workflow.
`recovery.skip` requires explicit recovery-loss confirmation, while
`recovery.replace` resumes the same durable replacement workflow. Product callers
can reach these choices through the facade without opening a second recovery owner.
Without it `setup`, `skip`, `replace` and `test` fail `recovery-unavailable` and `status` reports
paired/envelope/recoverable false;
that is not an installed vault. The Lab's full session consumes this same facade,
with concrete native HTTP, SQLite, Loro and Flock adapters.

`close` rejects new work, stops native admission, joins active operations, then
closes owners. It publishes no Streams EOF and deletes no journal or installed key.
Failed acquisition also closes its child scope. One cached close completion is
shared by explicit callers and parent release.

Joins use tag 13 checkpoints ([Spec](../../../../../specs/e2ee/snapshot-join.md)). Retained
suffixes are still verified one by one. To learn its revocation, a revoked bound device may read only
the control data in the Spec's [read authorization](../../../../../specs/e2ee/snapshot-join.md#read-authorization) table.
