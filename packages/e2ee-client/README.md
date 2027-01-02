# Personal-device client host

[中文](README.zh.md)

`@lody/e2ee-client` is opt-in, platform-neutral product composition over
`@lody/e2ee-core`. It contains no Node, Electron, filesystem, SQLite, default
account or cloud endpoint. Desktop consumes the shared pairing codecs,
full-history verifier and finite key-maintenance owner; its existing native
storage and product assembly remain in place.

## Acquire and own

Build `makeOwnedPersonalDeviceHost(ports)` in a consumer Scope. `ports` is a
resource-owning Layer providing `PersonalHostPlatform`, `PersonalHostRemote`,
`ClientInstallationStore`, `ClientCustodyWriter` and `ClientPairingOriginalStore`.
It acquires those ports and the scoped host in an independently retained Scope. Capture one account/workspace/independently pinned
genesis. A capability captures the same complete binding; another account's login
or a response label never chooses it. Missing support fails explicitly.

The platform supplies persistent custody, ledger ports, key stores/backends,
public approval evidence and optional immutable RPC originals. Browser composition
can use the existing browser-crypto/browser-custody and IndexedDB adapters;
mobile supplies the same narrow custody shape with real native lifetime handling.
Factories receive a borrowed credential valid only in their owning Scope. Their
finalizers must abort/drain actual calls before release. They cannot replace the
host's fixed identity, verifier or installed/candidate protectors through extra
Layer outputs. The host returns neither private keys nor a generic signing
capability. Its `deviceCredential()` and the session's `accountApproval.access()` hand
the device credential to trusted cloud and pairing composition only; no product
runtime method returns it.

- `prepare(offer)` explicitly retains one identity/request before network;
  `begin`, `claim` and `cancel` exchange that exact original. Pending, admitting,
  timeout and generic failure preserve it. Only an exact typed terminal result
  permits a fresh session, preserving the same usable identity and immutable pin.
- `open(offer)` reopens actual wrappers and re-verifies approval and self admission.
  Login, a ready receipt and possession proofs alone never start key reception.
- A session exposes verified ledger reads/refresh, finite key rounds, status,
  document protection, ordinary ledger commands and explicit resume/ACK,
  rotation and closed product RPC preparation/response verification. Commands do
  not silently reconcile a different intent or re-sign an unknown submission.
- `close()` fences admission, interrupts/joins operations, then releases key,
  credential and database owners. Close/logout/cache cleanup never delete identity.
  Replacing an identity the verified ledger shows removed deletes its KEK.
  The composition creates no timer, document Repo or ordinary transport.

## Private conversation bootstrap

An admitted personal host with the optional `privateKeys` port can call
`initializePrivateSessions()` for first use or to receive an approved delivery.
It retains a self-encrypted original per version. Call
`deliverPrivateKeys(version, recipientDeviceId, kind)` separately for an approved
personal device or trusted machine. Retry an unknown outcome with the same target.
An existing owner version with no delivery for this device remains pending.

`privateConversation(version, machineDeviceId, sessionId)` opens the initial cut
from the local installation. It never waits for delivery or requests a head.
The caller must pin those identifiers independently. Ordinary `document()`
bindings are separate. The product uses preparePrivateConversation to reserve
a ps1_ ID on a capable machine. Both control and history resolve through
document. Control uses a distinct non-shareable key. Read-only clients use
privateRole to verify the history grant before mounting the reader.

The privateDirectory result is a discovery hint. The background job coalesces
workspace reads and retries delivery to eligible devices. setPrivateSharing
checks the expected request, commits a signed snapshot and only then releases
the historical cuts. After an interrupted publication, reload privateSharing
and resubmit the same audience to resume. Writers continue on their installed
cut until a signed replacement is available locally.

## Sealing epoch

New document/Meta/Flock seals select the current verified epoch inside core.
An old caller epoch is only a hint. Only when the current key is genuinely missing may
core seal with the newest installed, non-abandoned earlier key, and only within its durable
fifteen-minute budget after this device first observes the new epoch; after that, or
without a budget record, the seal fails for retry (`key-update-required`). Already sealed old frames
and historical reads remain valid. A future epoch hint fails until verified catch-up.

## Bounded retirement

Owned host and session `close()` fence new work immediately and share a five-second
budget per actual drain. Timeout reports `PersonalCloseIncomplete` with a narrow
`owner`; retain that complete failure until `owner.awaitSettled()` confirms actual
cleanup. `owner.settled()` reports drain termination, including failure, rather
than proving successful close. No timeout releases a Web Lock, wipes a buffer still
borrowed by native work, deletes identity or permits a replacement handoff.

The caller's Scope uses the same bounded close. The retained owner holds the full
port Layer, native operations and resource Scopes past that caller's lifetime.
Concurrent callers share one drain; metadata creation is serialized separately
from native work. Replacement drains every matching owned reader before invoking
the supplied external-owner drain and the existing atomic identity switch. A closed handle never revives. Successful late settlement lets
a subsequent `close()` confirm cleanup. Keep a runtime entry for that binding
until confirmed close; do not replace it merely because a waiter timed out.

`makePersonalDeviceHost()` remains the lower-level scoped actual-drain constructor.
Product/runtime and mobile-native composition must use the owned constructor;
borrowed external ports must outlive confirmed retirement. The shared runtime below consumes this owner. This package does not select a product
composition or qualify a native mobile implementation.

## Shared platform runtime

`makePersonalWorkspaceRuntime(options)` returns the existing platform
`E2eeWorkspaceRuntime` for one pinned account/workspace/genesis. Construct it inside
an application Scope with the complete resource-owning host Layer, a live account
reader, locally retained offer/original-row readers and the application's Effect
executor. It contains no internal `Effect.run*`, default backend or product selector.
The host checks the same scope independently. The optional creation callback must
be a real creation host; pairing-only composition reports it unsupported.

Runtime open is a control reader lease: it only reopens a ready retained identity,
replays approval and reports verified key availability. It cannot prepare a missing
identity. Shared `RuntimeProvider` opens protected content only when `hasCurrentKey`
or an admitted `writeEpoch` exists; a later retained key can wake that same admission
path. Tokens and content/RPC operations retain their actual core permission/epoch
checks. Ledger status/export stays usable under independent key failure. Exported
local original hashes and absolute positions must occur in the genuine view;
relay pages can only confirm the existing verified feed, never replace its cursor.

`PersonalHostPlatform.contentToken` runs inside the approved session with its
captured device credential and full binding. Product callers receive only dedicated
short-lived content/attachment grants. Rejected tokens and
RPC-only requests are forwarded exactly. RPC methods exist only with the real RPC
original store. Optional `machineSharing` builds a `PersonalMachineSharing` policy
Layer with the fixed identity/scope, verified ledger source and installed-key history;
its real policy owner remains responsible for canonical crypto, durable originals,
generation pins and freshness. Absence omits both sharing methods. No empty handler
advertises personal/member/machine approval or other unsupported product channels.
Ordinary ledger management uses the existing submit/refresh/ACK workflows.
Owner removal publishes the next epoch atomically and immediately starts background
mailbox delivery to remaining devices on the publishing session. Administrator
removal leaves rotation to a separate key update. Rotation resumes retained candidates.

Each open returns an ephemeral `readerOwner`; releasing it spares other readers.
The optional `readerLeases: 'preallocated-v1'` contract accepts a unique caller label
as open's fourth argument, so the provider can fence its pending cold open before
native acquisition returns. A closed queued label cannot publish; closing it cannot
retire another opener or an existing reader. Older desktop hosts keep their current
open/close API and do not advertise this optional contract.
The last reader fences its session immediately. Concurrent close calls share the
owned drain; incomplete close keeps the entry and complete recovery failure, and
reopen confirms actual retirement first. Closing during initial acquisition retires
the whole bound host. Observing a different live account also permanently retires
that assembly; restoring the account cannot revive its handles. The application
creates a fresh assembly only after confirmed retirement of its old owner.
Scope close retains unfinished work through the owned host's bounded close.
Plaintext capture owns cleanup before executor entry, including disposed executors
and failed application Layers. Entry transfers cleanup to the program; rejecting
its caller does not wipe a buffer still borrowed by actual native work. Delayed
execution of a capture already released by its caller is refused.

The shared content bridge has one implementation (`createE2eeContent`, with the
existing desktop import retained). Provider retirement starts renderer cleanup and
native fencing together, preserves failed leases for explicit retry, and cannot
hide a native close timeout by first waiting on the same content operation.
Retirement waits apply only to overlapping custody bindings or Repo namespaces;
an independent ordinary workspace remains usable. Changing device identity still
waits on the same account/workspace/genesis physical writer. Six
security boundaries and browser/React evidence are recorded in the PR; no Web or
mobile product entry is enabled here. [#2075](https://github.com/LodyAI/Lody/issues/2075)
tracks the owned close and bridge adoption together.

## Approval, replacement and failures

Checkpoint approval joins from the pinned anchor
([Spec](../../specs/e2ee/snapshot-join.md)). Full history replays every signature from the independently pinned
genesis. A vault restore retains a third kind, `retained`: the ledger state this device
verified during the restore, bound to its head, length and state digest. Reopening checks
that digest and does not replay its signatures again. All must admit the exact personal
signing/encryption keys and member.
The protected credential packet also authenticates immutable offer pins. Raw
approval pages and their checksums remain evidence to replay, never authority.

Control-page continuity checks use the genuine ledger view, including its verified
prefix hashes. Runtime exports merge retained approval originals with the local suffix;
each absolute position is checked against the host's genuine view. When complete
originals are available, the renderer replays them against the same exported head and
state digest when an endorsed snapshot lacks older hashes. Sparse exports
do not invent a prefix. Reset history position only clears renderer
observations; it neither supplies missing proof nor removes the host's durable pin.

`personalLedgerControl({ approval })` composes a persistent `LedgerFeed` over
injected `LedgerFeedStore`, `LedgerPinStore`, `SubmissionJournal`, `LedgerLog`,
`LedgerFeedSource` and `WorkspaceScope`. Keep the feed/pins in a stable database;
use a separate submission slot per incarnation. Refresh is bounded and verifies
every suffix before persisting its position. An installed approval can
reopen offline when the locally re-verified feed already contains its checkpoint.
A valid older prefix must refresh; a conflicting prefix is rejected. The feed receives
both independent pins and the source so an old or corrupt cache can be rebuilt only
after full replay proves its highest checkpoint. Identity, pins and pending journals
are preserved; a cache reset never grants admission.

Explicit `prepare(offer, true)` prepares a wrapped replacement candidate while the
old pointer remains current. A second unresolved candidate is refused. Replacement
opening requires the candidate's own new approval of any kind above and successful pin/origin
qualification, then actual `drainOld` and the approved atomic retired archive/current
switch. A cached old label or lost KEK cannot confer trust.
Missing or indeterminate originals require fresh approval, never KEK recreation.

Key acquisition is lazy and independent of ledger ownership. Temporary key/repair
failures remain retryable without sealing the ledger. Status and document sends
may select a valid admitted retained epoch when the current key is missing, within the
[sealing budget](#sealing-epoch);
rotation advice does not block permitted sends. Revocation, a changed local
incarnation, rollback or wrong scope still blocks key/RPC/content operations.
For a missing committed epoch, the host first attempts the original staged group
through the core receiver; unavailable staging still permits mailbox reception.
An endorsed snapshot without the publication original uses mailbox/history.
Core retains and verifies receive/report/distribution originals; the shared finite
maintenance owner acknowledges only observed terminal results, including a
successful sibling when another phase failed. There is no plaintext fallback.

Management rotation checks the locally installed current key before receiving.
It confirms and installs the staged publication before returning; mailbox distribution
runs afterwards under the existing session, reports failures, and cannot reopen a
closed reader. Automatic pairing borrows its own temporary reader when activation
has already closed, then releases only that reader after checking or receiving keys.

A joining device can switch to another invitation while its earlier request still waits
for approval. `cancelPendingMemberJoin(workspaceId, expectedRequestId)` refuses with
`conflict` unless the retained request is the one the page observed, then asks the relay
to retire it with `cancelPending`. Only a `cancelled` reply writes the terminal claim
receipt, so the next invitation prepares a replacement identity; an `admitting` or
`committed` reply is returned unchanged and the earlier join continues.

After confirmed member removal, a new invitation prepares a separate device without
retiring the approved request at the relay. Its originals remain intact. The new
request survives retries and requires its own verified admission before activation.

## Post-quantum identities and possession evidence

A client identity holds four wrapped originals: the 32-byte signature seed, the Ed25519
transport seed, the X-Wing seed and the device credential. Creation and pairing draw the
signature seed and derive the deviceId (formats-v1 §3.2); the custody binding carries
both the transport key and the deviceId, and wrapping AAD binds the deviceId. Opening an
identity unwraps the seed into a scoped `ledgerSigner` (`openLedgerSigner`) that signs
ledger records and possession evidence; it is wiped when the session Scope closes.

Ledger records name devices by deviceId. Credential bindings are v2 (formats-v1 §15): the
device signs them with its P-384 device key and they name its deviceId. Hosts
map between transport keys and deviceIds only through the verified view (`deviceTransportKey`, or a current
device entry's `deviceId`).

Member invitations are already `version: 2` (formats-v1 §18.1): `endorser` is the inviting
device's deviceId and the composite control signature covers `MemberOfferBodyV2`, including
the inviter's latest verified checkpoint. `verifyMemberOffer` checks it against the control key
the verified ledger holds for that deviceId. Shared links carry neither the signature nor the
genesis record; a joining device takes the record from the relay's invitation preview and uses
it only through `memberOfferWithGenesis`, which requires its record hash to equal the link's
`genesisHash`. The credential binding and the ledger origin use that checked record.

Every admission carries the joining device's off-ledger evidence (formats-v1 §5) instead
of an inline proof:

- A personal pairing request and remote machine material carry `deviceId` and the
  `possess/v3` evidence; `verifyDevicePossession` checks both signatures and that the
  bundle's deviceId, transport and encryption keys equal the ones named.
- Account pairing request rows are `[genesis, possessionEvidence, credentialHash]`
  (formats-v1 §17.1). The approving session verifies each row against its own
  membership before signing; the approval names `approverDeviceId` and binds each
  row's v2 admission record hash as `[genesis, admissionRecordHash]` (formats-v1
  §17.2). No snapshot invitation is carried: the new device installs every approved
  workspace from its verified full history or a checkpoint join that proves that admission
  record. The approver reports a row only when that exact
  record is on its verified chain and its device is still a current personal device of
  the signer's membership. When the row's device is already admitted (an expired or
  replaced request for the same keys), the approver verifies the row's evidence and
  delivers the admission still in force (`originalAccountAdmission`) instead of signing
  again; the row then names that record and its signer. Before installing anything, the
  new device requires the first row's admission record to be signed by `approverDeviceId`,
  and remembers that check for the exact approval while the request lives, so later
  rounds for the remaining rows do not need the first workspace again. Before each
  install, the record must be a current personal tag 4 admitting this request row's key
  bundle, which must be this device's retained key bundle, into this account's membership;
  the row's own evidence must verify for that membership.
- A member key package is `version: 2`, one JSON object without an outer hex layer,
  carrying `join-evidence/v1` evidence (formats-v1 §18.1).

The admission append receives the row's exact evidence.

## Account-wide pairing workflow

Upgraded hosts use one batch ledger append, one relay publication with locally
prepared outbox envelopes, and one claim with live mailbox previews. The new device
then reads the histories in one batch. With stable heads and
single-page histories, that is four workflow requests for 1–64 workspaces, or five when
the approver must first refresh its ledgers. Opening a workspace may send more.
Long histories, conflicts and retries retain ordinary pagination and may need more
requests. Advisory checkpoint equality skips a refresh without advancing a pin.
Verified request bytes are cached in memory, bounded and expiry-checked; every
signature still rechecks their MAC. The approver also publishes the admission originals
inline, but the new device does not use them: it takes each admission from its verified
ledger by the MAC-authenticated record hash. KeyReceiver verifies each preview frame and installs the actual key.
Absent capabilities, unusable previews and older relays retain ordinary reads and
idempotent original delivery. No key material is added to the relay.

`@lody/e2ee-client/account-pairing` is the shared account-wide personal device pairing
workflow ([foundations Spec](../../specs/e2ee-foundations.md#account-wide-personal-device-pairing-owner-approved-2026-11-01)).
It owns the tag and expiry checks, the single-signature admission journal and local
terminal states. Hosts supply four things:

- an `AccountPairingStore` for durable state, which holds no secret and no private key;
- the relay;
- the per-workspace ports;
- optional `diagnostics`.

The pairing secret stays in memory. The desktop uses a SQLite store; the browser store
is below. Identity protection is a per-workspace port decision, never this
workflow's.

`@lody/e2ee-client/account-pairing/browser` adds the browser pieces:

- `makeIndexedDbAccountPairingStore` keeps one account database. Each mutation resolves
  only after its transaction completes, and an abort or quota error advances nothing.
- `makeAccountPairingTabOwnership` with `withAccountPairingTabOwnership` lets only one
  tab own the account's pairing, through Web Locks, because the secret lives only in
  that tab's memory. Other tabs get `pairing-elsewhere`, and a closed tab releases the
  lock.

`@lody/e2ee-client/account-requester` is the portable new-device side:

- **`AccountPairingIdentityHost`** is the per-workspace host port. It prepares or reuses
  this workspace's identity for a genesis record and membership, reports an
  unfinished per-workspace join, installs from verified full history
  (`acceptAccountHistory`) or optionally from a checkpoint join
  (`acceptAccountCheckpoint`), and can optionally activate the workspace. A host with
  `joinSource` needs `acceptAccountCheckpoint`: a history that does not fit one complete
  prefetched page is installed only that way, and fails as `unsupported` without it.
- **`makePortableAccountPairingRequester`** turns such hosts into the shared workflow's
  requester ports:
  - Before requesting, it verifies the full history, or with `joinSource` a checkpoint
    join, and finds this account's single membership. With `joinSource` and no retained
    identity it may instead take the membership from the server's hint or the genesis
    founder, after checking only the genesis hash. A wrong hint only makes the possession
    proof fail; it is never pinned.
  - On accept, it always verifies the ledger. It takes the endorser from the signer of the
    admission record whose ledger hash the approval tag authenticated.
  - It reports an unrelated pending join as `pairing-journal-busy`, which the workflow
    shows as `blocked`. The portable host never reports one today: its
    `pendingPersonalJoin` always returns `null`.
- **`makePortableAccountPairingApprover`** is the approver side. A device with an
  open, admitted session in a workspace (`session.accountApproval`) can approve there:
  - it signs the personal `AdmitDevice` locally, with no network;
  - it appends the journaled original with the new device's credential hash through
    the injected account-authenticated `appendRecord`, then settles the outcome from
    the verified ledger (committed, lost, or not yet decided);
  - after the admission commits, it starts the session's existing key round in the
    background (`deliverKeys`) so the new device receives the current epoch key.
    The approval waits for first attempts for at most 400 ms before it publishes and never
    fails on them. When the relay supports it, the approver instead publishes a prepared
    envelope with the approval and starts `deliverKeys` only if that was not delivered. Each attempt ends
    with mailbox evidence (`keyDeliveryEvidence`); anything short of `delivered` is
    retried on a bounded backoff, and a retry first refreshes the ledger, for at most
    30 seconds, because the mailbox refuses a sender behind it. Each attempt acquires the session, releases it when
    done (so no reader stays open across the backoff), and ends if the session
    belongs to another device (another account); the journal stores the same envelope
    id and bytes. The workflow releases the sessions it listed when it finishes. `onKeyDelivery` reports `running`,
    `retrying`, `delivered` or `ended`;
  - its device access for the relay stays inside this composition.
- **`makeAccountE2eeRuntime`** routes an account's `E2eeWorkspaceRuntime` calls to
  per-workspace runtimes. Only listed methods exist, so capability-by-presence stays
  accurate.

Identity protection comes from each host's platform (`PersonalHostPlatform.protection`).

## Automatic pairing by code

`./automatic-pairing` owns a ten-minute request opened from one workspace. It asks for
every workspace the account lists, naming the opened one as primary; after an
`upgrade-required` request from another workspace it asks for the opened one only. The new device asks
its host for a `requester-shows` account pairing request with that deadline and no
pairing string, so the host draws the 128-bit secret and journals the request before
any network step; the page shows the resulting code, and a computer also shows it as the
ordinary `lody://pair/…` QR code. It then announces the request (account, workspace,
genesis, device name, deadline) to the account's other devices. The announcement is
discovery only and never carries the code.

Settings can approve the code without opening the inbox. Once the host reports the
opened workspace joined under the original `lookupId`, the requester marks its own
announcement approved in the background. Key reception continues even if the notice
fails and the announcement stays visible until expiry.

Opening one workspace does not end a partial request. An omitted workspace may
have been unticked or its admission may still be retried. The coordinator checks
with backoff until the original deadline and installs only verified approvals.
Starting another pairing can immediately retire this coordinator's own partial
request by lookup ID once no approved installation is pending.

An approving device first verifies its retained local identity before presenting an
announcement. Nothing is signed until the person types, pastes or scans the new device's
code: `verifyAutomaticPairingCode(id, code)` has the host fetch and authenticate the
request under that code, and accepts it only if it names the announced workspace with
the announced deadline (`pairing-code-mismatch` otherwise). The verified review lists the
approvable workspaces, and `approveAutomaticPairing(id, workspaceIds?)` signs that set,
always including the announced workspace,
once through the existing request/approval HMAC workflow. It answers with each workspace's
outcome, or `null` when the request ended elsewhere before anything was signed. Approval does not inspect the request again:
the native workflow rechecks its MAC and expiry before signing and answers a retry with
the exact completion receipt, which a fresh inspection would wrongly refuse. A wrong code ends nothing:
guessing a 128-bit code is infeasible, so there is no attempt counter.

The application owns this coordinator independently of content readers. Leaving a
page or closing the question retains the request in that owner; account replacement or
shutdown disposes it. A host restart loses the memory-only secret and requires a new
request, while retaining the device identity. A retry after a lost reply finds the same
retained request by its deadline; another window's open request is refused as
`pairing-elsewhere`, never adopted or replaced. Transient errors retry exact originals. Approval
means verified admission; the content route still opens its reader and installs the
current key before use. Public relay terminal state cannot grant access.

Syncing is not authority either. A request reaches `syncing` from verified admission
or from a retained personal credential, and keeps retrying while key reception or
status fails for ordinary reasons (offline, timeouts, other refusals); slow delivery
never expires it. It ends as `revoked` or `removed` only when the application's
injected `accessLoss` recognizer (the product's `e2eeAccessLoss`) classifies a
`status`, `open` or receive `refresh` failure as this device's exact loss for that
workspace. A completed (`joined`) request stays retained, but each page read or start
asks the host's `status` once more, without a key round or a request, and an exact
loss found there replaces `joined`; other failures keep it. A start whose first
`status` reports the exact loss shows it instead of requesting approval. That outcome is terminal for the request: expiry, polling, a credential
that still reads as present and a late key cannot turn it back into an admission,
and other workspaces are unaffected. Only an explicit new start pairs a revoked
device again, as a fresh request without the retained-credential shortcut; a
removed member needs a new invitation, and a new start only re-verifies.
A ledger this version cannot read ends the request as `upgrade-required`.

A renderer reload can lose its automatic request while the native account owner
still holds the previous request. Recovery shows that request's workspace names
and expiry, then requires a separate confirmation to end it. Hosts expose the
public `lookupId` only with exact-ID cancellation support. Recovery cancels only
that displayed original, rechecks for a replacement, and requires fresh consent
if another window created one. A completed admission is kept. Older hosts without
this capability require an update or the existing manual route; automatic recovery
never calls unscoped cancellation. Retired advisory discovery rows expire naturally;
the server's indexed cleanup owns erasure, so an unavailable cleanup write cannot
undo native cancellation or prevent a fresh safe request.

See the [code-only pairing decision](../../.agents/notes/implemented/architecture/2026-11-01-e2ee-account-personal-pairing.md#code-only-approval-2026-12-04).

## Restore from a vault

`prepareVaultRestore` builds a restore plan from an unlocked vault on a device that knows
nothing about the workspace. The genesis comes only from the authenticated package, and
the platform's ports open after that. Core then verifies the ledger, the package checkpoint
and a committed epoch commitment before R admits the new device. [Spec](../../specs/e2ee/recovery-vault.md).

## Replace a whole vault

`replaceAccountVault` proves a new R for every workspace before revoking any old R, and
makes the new vault current last. With `compromised` it revokes the old Rs first, accepting
a gap in recovery. A workspace that proves this device lost access is skipped. Every step resumes from its own journal, so rerunning is
safe. `proven` in the result lists the workspaces whose new R passed: one that was skipped, or
that the service left out of its list, is missing there. `abandonVaultReplacement` gives up on
the device that started, and
`planVaultReplacement` names workspaces the device cannot act on.
`recoverySubmitOriginal` and `recoveryFetchEnvelope` adapt the service to core.
[Spec](../../specs/e2ee/recovery-vault.md).

## Recovery service locator

`recoveryServiceLocator` (`./recovery-locator`) turns the product site URL into the
`serviceLocator` that every host writes into recovery files and passes to core's open:
its canonical origin, `https://lody.ai` for Lody Cloud and the `SITE_URL` origin for a
self-hosted deployment. HTTPS is required, except HTTP on loopback hosts. A missing or
unusable URL returns `null` and the host refuses recovery as `disabled`; a backend
deployment URL or account ID is never a locator. Desktop reads `VITE_SITE_URL`, mobile reads
`VITE_SITE_URL` with the Lody Cloud default, and Web passes its site origin, so one file
opens on all three. Core rejects a file naming another locator as `locator-mismatch`, which
hosts report as `e2ee_recovery_authentication` (the wrong-file message).
[Spec](../../specs/e2ee/recovery-vault.md#recovery-material-and-ciphertext).

## Browser passkeys

`browserPasskeyPort` implements the platform passkey port over `navigator.credentials`.
It reports what the browser returned and decides nothing: a browser without PRF reports
`prfEnabled: false` and no result, and `passkey-unlock` refuses it. `available()` is true
only when `PublicKeyCredential.getClientCapabilities()` reports `extension:prf`; WebAuthn
alone is not enough (Safari 16.4–17.x and older Firefox create passkeys without PRF), and a
missing or failing capability API counts as unavailable. Its test runs real Chromium on the
`lody.ai` origin with a CDP virtual authenticator, including replaced capability reports.
Browser-shaped hosts inject it as the recovery engine's `passkey`; the iOS shell injects
its native port (`apps/mobile-capacitor/src/e2ee/passkey.ts`) instead.

## Verification and limits

`pnpm --filter @lody/e2ee-client test` runs fixed proof/credential-boundary tests.
`test:browser` uses actual Chromium/WebKit crypto, Web Locks and IndexedDB, including
process reopen, interrupted installation readback, unknown relay results, close,
atomic replacement, retained-epoch sending, revocation and transactional failures.
The portable bundle targets Safari 16.4 with no Node dependency; this does not
establish iOS 16.4 device, native plugin, hardware or power-loss acceptance.
IndexedDB `strict` is a durability hint. Web trusts the code served to the page
with private-key use, as the [approved custody Spec](../../specs/e2ee/client-custody.md)
requires. The runtime factory is opt-in; no product composition is enabled by its export. [Ownership rationale](../../.agents/notes/implemented/architecture/2026-10-16-e2ee-core-service-architecture.md#personal-device-product-composition).

Automatic requests never replace another window's pending native request. Each request fixes the workspace it was opened from before identity preparation; automatic cancellation and expiry cleanup carry the original lookup ID, so a refused or stale window cannot cancel a different request. Explicit manual cancellation keeps its existing account-wide behavior.

## Member key delivery

After approving a member, the approver sends that member the current key. The first
attempt only distributes to the new device. While the mailbox has no evidence of delivery,
later attempts refresh the ledger and run a full round, up to eight retries spaced from
0.5 s to 5 minutes. The delivery ends as `failed`, for a manual retry, when the retries run
out, the ledger no longer lets this device send, or the runtime is retired. A task left by
an earlier session is also listed as `failed` until that retry. Its task stays in the core
distribution journal, so any later key round on this device also sends it.

A member's device that opens the workspace also runs one key round of its own a little later.
At most one such round is in flight, spaced by an interval. It borrows the reader only while
it runs and only reports failure.

## Vault admission

The host's explicit `restoreRecovery` command authenticates a vault package before
preparing a personal identity, checks its pinned genesis and account membership,
and runs existing R admission with durable originals. It replays signed history
and installs recovered opaque keys through the normal `InstalledEpochKeys`
commitment/protection/readback boundary. Failed installation remains retryable on
the same identity. No signer, private key, R or V is returned. The application owns
vault session lifetime, transports, account guards, entry pins and product rollout.
Recovery remains opt-in; opening an existing identity does not trigger it. A missing or invalid current envelope permits recovery through the highest available committed key and its verified history; epoch zero also permits authenticated admission without a key. `partialEpochKey` reports newer keys still needing repair or abandonment. Governance admission does not establish current-key readiness. The restore journal stays `partial` until R supplies the current key; another restore resumes the admitted identity without another admission. Epoch-zero delivery still in flight stays `Pending`.

An admitted session exposes explicit `setupRecovery`: signing and installed keys
stay inside its owned boundary, and the result is recoverable only after core's
real recovery test. The same closed commands also revoke other recovery devices
(`revokeOtherRecoveryDevices`) and this device's journaled one (`abandonRecovery`). Its key maintenance reads the latest verified epoch after setup
advances the ledger. Recovery history rejects empty/incomplete pages and verifies
the first page's declared checkpoint against the complete signed history. `restoreRecovery` accepts an exact retained offer for a device
whose protected identity remains but workspace keys are missing; package pins still
must match. An account-pairing offer, retained or derived from the package, always
restores through the account identity, so an interrupted replacement resumes and one
the verified history shows revoked restores as its replacement. A retained ordinary
offer whose identity that history shows lost fails as access loss: the caller cancels
its pin and restores with the account offer.

`personalRuntimeAccountRequester` and `personalRuntimeRecovery` adapt the existing
runtime owner for account pairing and closed recovery commands. They do not create a
second host or export private keys. Recovery setup borrows an approved session;
its caller releases only its own reader after completion. Web's optional
`openBrowserRecovery(workspaceId)` opens an in-app surface after personal-computer
consent and returns true only for a ready workspace. It never starts account pairing.
Other-device approval remains a separate choice.

The personal-device session exposes `abandonEpoch(baseEpoch)` through the same Owner-only staged publisher after declaring capability 2, without requiring the current epoch key. Callers own evidence display and explicit confirmation; exact-original retries and history recovery remain in core.

Management rechecks the verified ledger before signing: ownership transfer requires a personal device of the target, and removing the last personal device requires `{ confirmedRecoveryOnly: true }`. The management view exposes `requiresRecoveryConfirmation` for the device dialog; an unconfirmed programmatic call fails with `recovery-only-confirmation-required`.

## Remote CLI pairing

The optional `PersonalHostPlatform.remoteMachine` supplies persistent originals,
bounded authenticated relay calls and local verified records for one installation.
Official cloud composition advertises the four platform methods explicitly through
`remoteMachinePairing`. The session retains its signer/credential and native-call
lifetime; the workflow serializes pairing operations separately, using the existing
session permit only for local signing/storage and ledger/key rounds. Interrupted
network work preserves its signed originals. Guests and lost personal devices fail
before signing; key delivery follows verified admission, and terminal cancellation
archives rather than deletes evidence. See the [shared cloud composition](../client-e2ee/README.md#remote-cli-machines).
