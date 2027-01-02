# Encrypted workspace control route

Ancestor rules apply. `CLAUDE.md` is a symlink to this file.

The reader logic lives in `components/pages/e2ee-workspace-console.tsx`; these rules bind
it in every presentation. Settings renders it as the Encryption and Members tabs of the
open workspace: it keeps that workspace context and owns exactly one reader while mounted.

The route renders it as a full-screen page that clears the workspace context. This page
exists only for a workspace that cannot be opened: the device is not approved, was
revoked, or has no key. It offers what helps there, including restoring from a backup,
and no management: replacing the key needs the current key. When the first settled read
shows a workspace that works (this device holds any retained key, the runtime's own
opening rule), the page replaces itself with Settings, keeping the section an old `tab` link named. Callers that
send a person here because admission failed pass the `blocked` search flag, which
prevents that redirect and so a loop between the two. A pairing join in progress also
holds it. Creating an encrypted workspace never leads here. The route
imports the console relatively because the e2ee-client browser suite replaces every
`@/` import of this bundle with its injected ports.

The component owns its account/workspace reader until actual retirement. A successful
member admission or member-management operation refreshes the verified ledger through that same
reader; it must not increment the reader generation or close/reopen the host.
Management success alone does not supply the displayed role: publish only the
validated host ledger and retain its observed checkpoint. A failed validation
blocks management and preserves prior verified evidence.

Only a mounted console with a native or portable reader owns the optional cloud
ledger-head subscription. Treat its workspace/genesis/checkpoint as an untrusted
change hint, coalesce notifications and fetch suffixes from the reader's verified
position. Cancel the subscription on scope exit; late work cannot ingest or
publish into a replacement scope. Subscription failure preserves local evidence
and manual refresh. A live verified version replaces the team host's ledger poll;
request and key-delivery polling remain separate.

Late management results and ledger reads belong to their captured reader and
route scope. They cannot publish into a replacement account, workspace or reader.
Explicit recovery, reconnect and identity changes retain the existing retirement
and drain rules. Never relax native reader admission or authorization to make a
passive read succeed.

The cloud boundary hands the reader exactly the cloud-api history page; a hosted
backend's extra fields never reach the host's strict capture, and record validation
is never relaxed to admit them. Only an availability failure (untyped transport
errors, or a portable `network`/`closed`) leaves the verified view offline; a typed
validation, local or authorization failure shows its failure instead.

A device waiting for approval has one way out, `E2eeLostAccess`
(`components/pages/e2ee-lost-access.tsx`), behind a quiet link on its first step and guide.
It asks what the person still has, unless only one answer is left. It names every recovery
method that may work there and starts one only when it is pressed. Restore through the
host's `RecoveryPort` is offered unless the plan says the account has no backup. Otherwise it
names who can remove and invite a member again. An Owner, whom nobody can invite back, learns
what a teammate can still save; only the last step, which says that Lody has no copy of the
key, links to deletion through `e2ee-workspace-removal.ts`. Other members cannot leave the
workspace themselves. A device whose own join request was allowed is sent back to its
invitation first (`E2eeFinishJoining`). The listed account role only chooses which one to show; the server's ownership and
billing checks decide. Closing these steps never cancels the request or
touches keys or recovery material. A removal is reported as done only when the
server answers success or both the organization list and encrypted directory omit the
workspace. An unanswered or unreadable result stays unknown with a retry, never failed, and a
late success still lands. Deletion says that encrypted data is erased in the
background; it never claims that erasure finished. Refreshing the list afterwards
cannot undo a confirmed removal.
