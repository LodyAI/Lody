# Static conversation sharing

Status: approved · [approval](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#implemented-state-as-of-2026-12-23)
Translation: current

[中文](session-sharing.zh.md)

A workspace writer publishes a selected conversation and related conversations
as an independent readable copy. Later source edits do not change that copy.
"Update deployment" captures a new copy and atomically replaces the current
deployment without changing the complete share link. A failed or competing
deployment must leave the current copy intact.

## Publication boundary

The readable client hydrates all selected conversations, then synchronously
detaches their stored history before attachment I/O. It preserves the existing
history JSON, including thinking, tool inputs/outputs, system entries and unknown
content fields. Capture omits live terminal handles, tool permission requests,
read/user/runtime-turn identifiers, file-diff bookkeeping, and send/resume/Role
configuration. `inputConfig.inputBlocks` remains for historical attachments;
the message's `role` and visible actor attribution remain. Terminal commands remain,
but typed terminal output blocks are omitted completely, including exit status.
A tool title identical to its first terminal command is omitted on the wire;
readers restore the missing title from that command. Other titles remain unchanged.
Opaque tool payloads are not heuristically rewritten. It does not export Loro
operation history or the surrounding document's runtime configuration, queued
messages, agent sessions or workspace credentials.
History itself can contain sensitive text: publication is disclosure, not
automatic sanitization.

Task-proposal notices are the exception: capture removes their complete display
blocks and metadata before attachment reads, and readers reject unfiltered proposals.
Subagent execution records and opaque tool/text content remain unchanged, except
that capture replaces known `#access=v1.<64 lowercase hex>` capability fragments
with `#access=omitted`, including in tool outputs. Live history and the URL returned
to an agent remain intact. This prevents later exports from republishing prior
share credentials; it is not general secret detection.

A versioned manifest describes conversations, their relationships, immutable
history objects and copied attachments. The rollout switch
`SESSION_SHARE_FILE_ATTACHMENTS_ENABLED` defaults to false: typed `file` blocks
are replaced with a localized ordinary text notice before any attachment reads;
only typed images/image groups are copied. File names, source IDs and paths from
those blocks are omitted too. Publication rejects file inventories independently
of the client. This is not a sanitizer for opaque tool payloads or text, and does
not alter already published versions. Reopening requires a new deployment to add
previously omitted files; future paid entitlements are outside this change.
Every object has an exact ID, byte length
and SHA-256 checksum. Sharing never authorizes access to a source workspace,
inherited attachment namespace, original Stream or agent runtime. Unavailable
attachments must block capture or be explicitly disclosed as unavailable; they
must never silently fall back to source access.

In an encrypted workspace, the publishing client asks for explicit confirmation
before capture or upload: sharing publishes a decrypted copy outside E2EE that
the server can read, and revocation cannot recall content already viewed or copied.
Cancel does not publish. After confirmation the client prepares and publishes the
same plaintext package; ordinary workspaces keep their existing flow. The share
bearer is an access credential, not a decryption key. No sharing E2EE format,
encryption envelope, or key escrow is part of this version. The
[consent decision](../.agents/notes/implemented/feature/2026-10-28-e2ee-share-plaintext-consent.md)
records the chosen boundary.

Version 2 may store each history object as Zstd when it reduces size. The manifest
binds the encoded byte length/checksum, explicit `contentEncoding: zstd`, and
`decodedSizeBytes`. Version 1 and uncompressed objects remain readable. A decoder
must bound the frame window and decoded size before allocation, reject extra
frames, and enforce the decoded byte limit. Images are not recompressed. Browser
reads verify encoded bytes before decoding; Agent history URLs still return JSON.

## Permissions and management

A workspace writer may publish content they can read, under their authenticated
publisher identity. A publisher can update, reset or revoke their own share.
Administrators and owners can inspect the workspace's share inventory and revoke
others' shares, but cannot obtain others' link secrets or take over publication.
Source metadata is not an author-identity certificate.

The conversation header states publication where the consequence is: one control
carries both team visibility and the published link, and a conversation with an
active share rooted at it reads as shared whether or not it is private. It
reports only that share, so a conversation published inside someone else's
share still reads as unshared, and it never claims "not shared" before the
control plane answers. Publication still starts only from the editor.

Settings → General → Shared links lists successfully published shares, not unfinished
uploads. Ordinary members see their own shares; administrators see the workspace
inventory. The list is paginated and shows title, status, conversation count and
last update. Source removal does not remove the published copy or its management
entry. Updating requires the sources to remain readable; reset and revoke do not.

Shares remain readable after source deletion. Removing the publisher's membership
or deleting their account or workspace disables access. A replacement membership
does not revive an old share. Reset does not rebind ownership or membership.

The link is `/s/<shareId>#access=v1.<secret>`, using a random 32-byte bearer.
The control plane stores its hash and, for approved MCP delivery, recipient-encrypted
ciphertext. It never receives the raw secret. The raw credential travels to the
share API only in an Authorization header and to the requesting agent after local
decryption. An update preserves it.
Reset rotates it; revoke disables every deployment. Neither operation can recall
bytes already downloaded.

Sharing errors identify the failed operation and offer a next step. Known permission,
quota, stale-revision, missing-credential, content-limit and source-loading failures
use specific localized messages with applicable numeric size/count ceilings. Unknown failures retain the operation context;
raw exceptions, conversation content and credentials never become error copy.
A lost publish/reset/revoke response is an uncertain outcome, not proof that the
operation failed. Retrying publication preserves the frozen package and request
identity. Manual clipboard failure leaves the link available for manual copying.

New and updated shares allow at most 64 images, each at most 20 MB (20,000,000 bytes).
This image policy is independent of the 32 MiB conversation-history limit. Already
published packages remain readable under the previous format bounds.

## Deployment consistency

A client freezes the complete package before upload, and only a human action in
the authenticated app starts that publication. There is no publication preview:
confirmation approves the selected scope, then freezes and uploads. Upload authority is limited to one immutable inventory and
cannot publish. Only the authenticated app commits
a sealed deployment. Publication uses the expected share revision; begin retries
bind the complete request identity, including credentials and confirmation
request, rather than silently accepting changed parameters.

Document acquisition, attachment copying, history encoding and object uploads use
bounded concurrency. Completion order cannot change conversation/attachment IDs.
Failure stops new work, cancels sibling I/O and drains started work before source
leases are released. Sealing waits for every object; no partial package is published.
Export and upload remain separate because upload admission binds the complete
immutable inventory. Per-conversation streaming admission and multipart uploads
are outside this version.

For a new link, the client durably saves and verifies the reader credential using
the begin response's share ID/version before upload and again before committing.
Storage failure stops publication and preserves the same deployment for retry.
Closing during the final commit cannot discard the credential; reopening resolves
server status and reconstructs the link. Upload secrets are not persisted.

Readers resolve the current deployment once, then pin all history and attachments
to that deployment. A retired deployment has a bounded grace interval; no read
mixes object versions. Reset and revoke override that grace interval.
Conversation identity assignments survive removal and old-object collection:
an old child link must never open a different conversation.

Private object storage has no public bucket URLs. Every object read is authorized.
HTTP responses are no-store and have a bounded lifetime. Old deployments and
abandoned uploads require quota-accounted, fenced garbage collection.

## Reader and agent interactions

The share page has no login entry, including for anonymous visitors. The header
identity slot is empty unless the host supplies an established viewer identity.

The share page preserves the application's layout for what a reader needs:
independent child conversations appear in the left conversation tree and child
Tabs in the main tab bar. It has no right pane, so a side-panel child appears in
that same tab bar rather than being hidden; published content is never
unreachable. Relationships come from the manifest, not hidden references in
history. Navigation never expands the manifest. A conversation the visitor has
already opened reappears without a second fetch: completed reads of the pinned
deployment stay in memory for the life of the page, and no part of a share is
written to durable storage.

Markdown is generated only when requested, using the existing conversation-copy
builder, range selection, budget rules and result notices. It is a readable
export, not a lossless serialization of every stored tool field. It does not
include original workspace or agent identities in added export metadata.

MCP may request publication but may not approve it. The authenticated app shows
the agent's purpose, exact conversation set, content disclosure and the fact that
the **complete bearer URL is returned to the requesting agent, which can use or
forward it**. One approval on this card starts capture, upload and publication;
there is no second dialog or copy step. A tool flag or history text is not approval.
Each request creates an independent share; it never updates or rotates an existing
link, including when approval comes from a different device. Settings manages all
these links. The header selects the latest active share before an unfinished draft.

MCP delivery is same-account only: the CLI credential owner, active Turn's human
requester and authenticated approver must be the same user. The service rejects
cross-account intent even if both accounts are workspace writers; the CLI must not
substitute its owner for the active user. Same-account approval from another device
remains supported. A Turn running on somebody else's signed-in machine must use
manual app sharing or a machine signed in to the requesting user's account.
Existing cross-account intents cannot be approved, resumed, published or retrieved.
This authenticates the recipient account, not an independently attested Session/Turn;
cross-account delegation requires a separately designed, verifiable consent contract.

The requesting CLI durably creates a private recipient key before submitting intent.
The app encrypts the reader secret to that request's public key, binding the request
record and share origin. Begin binds this envelope to the immutable deployment;
the control plane releases it only after publication to the original authorized
submitter and requesting session, with both original memberships still valid.
The CLI decrypts locally and returns the complete URL. No plaintext credential,
private key, source data or approval travels through the result mailbox.

The tool echoes `requestId`; `shareRequestId` is the distinct server record identity.
Retries preserve purpose, targets and recipient key; a later turn in the same
authorized session can resume. Each call waits a bounded interval and reports
pending/confirmed when necessary; the agent repeats the same request without
another user click. Cancellation and expiry are terminal. Approval renews the
upload window to 24 hours; successful publication starts a 24-hour result window.
The publication receipt survives retirement and garbage collection of its initial
deployment. Reset, revoke or membership loss fences result reads.
The recipient key survives MCP process restarts. Loss of that local key cannot
be repaired by the server. Upload secrets remain client-local and ephemeral;
closing before publication requires abandoning the unfinished deployment and
issuing a new request. Failures leave the card available for retry or abandonment.
Legacy intents without delivery consent data expire closed. Query failures remain
scoped to the card and cannot take down the conversation.

Fork is out of scope for version one. A future fork may import displayable history
and attachments into the visitor's workspace; a new agent receives Markdown in a
new context, never a restored source agent thread or runtime session.

The reader instead offers **Copy Agent Prompt** beside Markdown copy. A deliberate
click obtains a short-lived read-only link pinned to the displayed deployment and
selected conversation; the prompt follows the reader's current i18n language. Its index
lists the existing conversation relations, history URLs and image URLs. Recipients
need HTTP access, not a Lody account or MCP. No workspace import or agent dispatch
occurs. Recipients can save downloaded content; the visible disclosure must say
that the prompt grants access to the shared conversations and images.

Agent access expires within 24 hours and cannot outlive the version's readable
lifetime or share revocation/reset. It cannot renew itself, publish, upload or read
source resources. Files remain excluded from the agent resource API. Hosting must
rate-limit issuance and reads by IP and share, omit capability URLs from logs, and
keep responses private/no-store. This is burst protection, not a billing quota.
Clipboard denial exposes the generated prompt for manual copying; access links
are issued only from published deployments.

## Implementation status and evidence

The portable package/export/client and management surfaces are implemented.
The anonymous reader now pins a deployment, reads JSON without a Loro subscription,
and presents the opened-by tree, child Tabs and side conversations. Markdown uses
the existing copy builder on demand; the app and reader share omission notices.
Raw remote images do not load in the reader. Typed attachments use the manifest;
unmapped resource references are inert rather than source download authority.
MCP confirmation is wired through a nullable cloud port: the CLI submits intent,
the app displays canonical requests, and final confirmation locks the selected
set. Confirmed unfinished deployments remain visible and can be abandoned.
Typed resources are copied; arbitrary Markdown/ACP resource URIs remain text and
are disclosed before confirmation, never fetched with workspace authority.
Reader production-build browser checks cover layout, pinned deployments,
credential changes, revocation and inert media. Service integration is validated
separately. Hosted sharing is live in production (owner-confirmed on 2026-12-23);
no native-device acceptance is asserted here.

The conversation header reads the same management row read-only to state
publication; it is capability-gated, so a local build makes no such request.

[Package](../packages/shared/src/session-share-package.ts),
[exporter](../packages/shared/src/session-share-export.ts),
[management DTOs](../packages/cloud-api/src/session-sharing.ts),
[Settings surface](../packages/components/src/components/settings/share-management-setting.tsx).
Shares are static copies rather than grants on the source stream
([decision](../.agents/notes/implemented/architecture/2026-09-12-static-session-sharing.md)).
Service authorization cannot be verified from this public repository alone.
