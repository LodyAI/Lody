# Replace source-stream grants with static publications

Status: implemented
Translation: current

[中文](2026-09-12-static-session-sharing.zh.md)

## Abstract

Live sharing tied recipients to the source document and made workspace encryption
depend on a server being able to read that document. Sharing now uses
client-captured history JSON and copied attachments, with immutable deployment
objects and an atomic publication pointer. The publisher remains accountable through
workspace membership, while the reader receives no workspace capability. The anonymous
JSON reader and human-confirmed MCP publication are wired in this repository; the
hosted service that authorizes and stores publications is outside it.

## Responsibilities and alternatives

The client hydrates and freezes readable history, discovers typed attachment
references, and prepares checksummed objects. The host authenticates publication;
the anonymous client reads only the selected deployment. Settings owns paginated
inventory and reuses the same copy/reset/revoke actions as conversation management.

Exporting a full Loro snapshot would also expose document roots and historical
operations outside the intended transcript, and tie archived shares to future
document migrations. Rebuilding a clean Loro document would avoid some disclosure
but retain that dependency. A thin JSON manifest plus the existing stored-history
format removes it without inventing another message representation. This deliberately
preserves tool and thinking fields; no claim of automatic secret removal is made.

The temporary `SESSION_SHARE_FILE_ATTACHMENTS_ENABLED` product switch is off.
Capture replaces typed file blocks (including input blocks) with localized plain
text before reading attachments; images still copy normally. The upload client
and hosting publication authorization reject inventories containing files. The
capture option alone is not an entitlement. This does not redact opaque tool
payloads, change existing publications, or implement billing; reopening requires
shipping the switch change to client and host, then redeploying omitted files.

Conversation identity must outlive deployment retention. Reusing a removed child's
ID for another child makes an existing deep link silently display different content.
Persistent bounded identity assignments prevent this; garbage collection must not
erase those assignments. Idempotent begin requests must bind initial credentials
and confirmation identity as well as object hashes, or a retry can report success
for a different link credential.

Publication is one human action rather than a prepare-then-confirm pair. Splitting
it made the common case two decisions about the same intent, while the guarantee
that matters — nothing uploads until a human acts on a screen that states the
disclosure — is unaffected: the package is still frozen in full before the first
byte moves, and the frozen copy stays reviewable behind a disclosure, opened
automatically for agent-requested confirmations where the human did not choose the
targets. Progress reporting follows the same honesty rule as the rest of the
protocol: only the object upload has a byte total, so only it shows a percentage,
and auto-copy claims a copied link only after the clipboard write resolves.

MCP responses echo the caller's `requestId` retry key and separately expose the
server's `shareRequestId`; the document ID is never substituted for the retry key.
Upload credentials live only in the open editor. After it closes, unfinished
requests must be abandoned and recreated with a new key; ordinary draft shares
must be revoked before preparing another copy. The UI describes this explicitly
rather than promising resumable uploads or persisting another secret.

## Outcome and verification limits

The share page offers an English Copy Agent Prompt action instead of Fork.
The static client requests a deployment-pinned, short-lived capability;
the host supplies an index of history/image URLs without another stored export.
UI copy stays localized, and failed clipboard writes expose manual copy. This is
reference transfer to an arbitrary HTTP-capable agent, not a workspace fork or
restored runtime. Hosting gates and rate limits remain independent of the UI.

The reader resolves one deployment and independently cancels main/side history
loads; late results cannot replace another conversation. The original tree leading
slot and Markdown omission notice are pure shared presentation components. Ordinary
Markdown and ACP image URI rendering was a second source-read path, outside typed
attachment callbacks; the reader now suppresses those loads, and its host must
independently restrict image origins. Inline bytes remain displayable. This does
not authorize arbitrary URI fetching during publication: typed resources are
copied; unsupported embedded links are counted and disclosed before confirmation.

The format/export tests exercise detached capture, closed object inventories,
attachment remapping and relationship validation. They do not establish hosted
authorization or a complete publishing/reading workflow. The Settings inventory
is wired into desktop and route-based settings. Production-reader browser checks
cover the tree/Tab/side layout and static protocol; native-device acceptance is
separate. No release or migration is asserted by this note.

The [draft Spec](../../../../specs/session-sharing.md) replaces the live-reader
intent in the [earlier sharing record](../../archived/feature/2026-09-09-session-sharing.md).
That record remains historical, not authority for the new protocol.
