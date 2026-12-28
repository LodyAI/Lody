# Recovery vault

Status: approved · pre-freeze X-Wing / credentialSecret revision ([decision note](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-xwing-hpke.md)) and whitepaper 0.21 post-quantum signature revision with package format version 2 ([proposal](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md)) · [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#post-quantum-signatures-and-checkpointed-ledger-whitepaper-021)
Previously approved revision: [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#recovery-file-service-locator) · [earlier](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#same-origin-web-recovery)
Translation: current

[中文](recovery-vault.zh.md)

## Approved format boundaries

On 2026-10-28, owner Zixuan Chen (zxch3n) approved only these boundaries, recorded in the [approval note](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md) ([approval update #2032](https://github.com/LodyAI/Lody/pull/2032)). Recovery admission uses the existing ledger tag 4 and needs no genesis change of its own. The encrypted recovery package contains the recovery generation and trusted ledger material; the trust anchor comes from an authenticated package, as [set out below](#trust-anchor). A source locator or a server response alone does not establish that anchor, and no package proves the latest ledger head. That approval kept the `lody-e2ee/possess/v2\0` bytes and `formatVersion: 1`; the proposed [post-quantum signature revision](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#7-possession-evidence-off-the-ledger) replaces both. Like every admission, R's tag 4 admission carries R's key bundle and the digest of R's possession evidence, signed under `lody-e2ee/possess/v3\0`, whose exact bytes travel with the append but stay off the ledger; the package moves to `formatVersion: 2`.

Before recovery is accepted, import R's keys, replay the ledger from the package's genesis and check that it contains the package's pinned head at its pinned length, actually decrypt a current-epoch envelope addressed to R and verify the recovered key against its ledger commitment. R may admit the new device with the newest committed epoch key that opens, falling back past envelopes that are missing, invalid or still in delivery, and the client then reports partial recovery ([new-device recovery](#new-device-recovery-and-retention)). R's possession evidence binds its encryption public key but proves possession only of its two signing keys; only the decrypted envelope proves R holds the encryption private key. Package format version 1 and these boundaries were approved on 2026-10-28; on 2026-10-31 the owner approved this Spec as a whole ([approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#recovery-vault-desktop-integration)). The recovery vault remains outside the MVP. Under this revision the package moves to `formatVersion: 2`, the only version core will accept; version 1 packages are not migrated, because no production E2EE workspace exists. Current code reads and writes only version 2. Version 2 adds R's 32-byte signature seed; the 48-byte RFC 8410 PKCS#8 Ed25519 key that version 1 stores as its signing key remains as R's transport key. Its other key material is listed under [package keys](#desktop-product-integration). Approval does not establish deployed or real-device behavior.

## Recovery material and ciphertext

One canonical CBOR `vault-v1` recovery file opens an encrypted vault. Its fixed tuple is
`["vault-v1", 1, vaultId, serviceLocator, U]`: `vaultId` and U are independent random
32-byte values; the file carries `vaultId` as 64 lower-case hex characters and U as a
byte string. Generate a separate random 32-byte vault master key V. Derive a
32-byte wrapping key with HKDF-SHA256, salt `vaultId` and the domain
`lody-e2ee/vault-v1/<purpose>\0`; wrap V with XChaCha20-Poly1305. The file is a
vault unlock capability, not a seed from which future workspace identities can be
regenerated. Missing cloud ciphertext cannot be recreated from this file.

`serviceLocator` names the service the file belongs to: the canonical origin of the
product site the client is signed in to, `https://lody.ai` for Lody Cloud and the
normalized `SITE_URL` origin for a self-hosted deployment (scheme, lower-case host and
non-default port; HTTPS, or HTTP only on a loopback development host). Desktop, mobile
and Web write the same value, so a file created on one opens on the others. It is never
a backend deployment URL, which can change while the site stays, nor an account ID.
Opening a file compares its `serviceLocator` exactly with the signed-in client's own value
and stops before reading any vault entry when they differ; the client never connects to
the file's value. A client without a usable site origin offers no recovery. Files written
with another value, including earlier development files naming a Convex deployment URL or
an account ID, are rejected without migration, because E2EE is not in production. A
deployment that changes its site origin must have users replace their recovery files.
The owner approved this binding on 2026-11-23 ([approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#recovery-file-service-locator)).

Further wrapping entries may wrap the same V, one per passkey, only after real
WebAuthn ceremonies meet the [ceremony contract](#passkey-unlock): registration
reports PRF `enabled: true`, and an authentication ceremony with user verification
returns a 32-byte `results.first`.
The portable core validates and owns that result; platform adapters authenticate
the ceremony and credential. Ordinary passkey login and a structural object
claiming to be a verified capability cannot unlock the vault. No PRF fallback is
permitted. No hardware ceremony runs automatically while product E2EE is disabled.

Workspace entries and the index use distinct V-derived purpose keys. Every new
encryption requires a fresh host-secure 24-byte nonce; random-source failure stops
it. Each AEAD AAD binds `vault-v1`, vaultId, opaque entryId, revision, predecessor
ciphertext digest and purpose. The outer service header carries only opaque entryId and revision. A separately
authenticated encrypted header hides purpose and predecessor while the inner
AEAD binds the full AAD tuple; both layers use fresh random nonces and separate
HKDF purpose keys. The service never receives workspace identity, roles or keys. Ciphertext
is immutable under its entryId. A recovery package binds genesis, current
membership instance, R's independent device key set, generation, and trusted
genesis/ledger material (genesis, pinned head and length) with its origin. The
encrypted index binds the same workspace/member identity and exact package digest.
Import derives R's signing keys from its signature seed, verifies every actual
public/private key pair and recomputes R's deviceId. A decrypted claim does not
establish ledger authority.

## Concurrency and durable setup

Upload an immutable candidate, read it back exactly and decrypt it before CAS of
the encrypted index. CAS includes the expected revision and ciphertext digest,
plus the opaque entry IDs referenced by the proposed index. The same storage
transaction must verify that every referenced immutable entry exists before it
publishes the index; a missing entry returns Conflict. This prevents a concurrent
delete between the client readback and index CAS from publishing a dangling reference;
the successor binds its predecessor. A client pins its highest observed revision
and digest durably and rejects rollback or same-revision equivocation. Valid
AEAD does not prove freshness: a fresh device still depends on the authenticated
service's fresh read plus independently qualified ledger material.

Concurrent first setup for the same workspace/membership uses the winning
index entry's R. A loser rereads and decrypts the winner; it never registers its
own losing candidate. A disjoint-workspace conflict is an explicit merge/retry,
not last-writer-wins. A different generation of the same identity is a visible
replacement, never a silent overwrite.

Setup consists of four resumable steps, not a cross-store transaction:

1. Generate an independent workspace R and unlock V through the file, the password or a verified PRF.
2. Encrypt/upload/read back/decrypt its private package; select it through index CAS.
3. R's new keys sign its possession evidence, and the current active personal device
   verifies it. If the next position is a checkpoint position, the device first
   appends or adopts that checkpoint; it then signs the public Recovery admission,
   which carries R's key bundle and the evidence digest. Persist the original signed
   record, its exact evidence bytes and intended position before P09 dispatch; the
   append carries that evidence for the service to verify and retain, and unknown
   outcomes reconcile using these exact bytes. Verify genuine committed membership.
4. Open R's current mailbox or committed staged envelope, check commitment and
   recover the complete signed key-history chain. Save/read back protected keys.

The durable journal retains candidate entryId, encrypted index-CAS intent,
selected entry, original ledger bytes with their evidence, position and stage. A crash resumes that
identity. Failed candidates cannot be cleaned while any pending intent or current
index still references them. One workspace's progress does not advance another.

Expose paired, current envelope available and recoverable as separate states.
Recoverable requires active ledger R, an actually decryptable R package whose
genesis and membership match this workspace and whose pinned head lies at its pinned
length on the device's verified chain (checked through archived records back from the
device's anchor when that position precedes it), and a current key whose commitment
was checked. Until the head check completes, the client reports only the envelope test. Keep last test
time and tested epoch separately; a successful old test does not cover a later
epoch. The user may explicitly skip setup after acknowledging recovery-path loss; core
implements this skip, and no client offers it today.

## New-device recovery and retention

A new device decrypts the selected R package, verifies the ledger from the
package's genesis as [set out below](#trust-anchor), confirms R is active, opens the key of
the newest committed epoch it can and verifies every historical packet below it. An
envelope that is missing, invalid or still in delivery moves the attempt to the next
older epoch. If only an older epoch's key opens, R admits C and the client reports
partial recovery. If no key opens, restore returns `Pending` and admits nothing,
including when the epoch-zero envelope is still in delivery; only a workspace still at
epoch zero whose key evidence is determined unavailable lets R admit C for governance
only. It generates its own
independent personal device C, whose new keys sign its possession evidence. R
verifies that evidence and signs C's same-membership personal admission, whose
append carries it. When C's admission would land on a checkpoint position, R first
appends that checkpoint through its credential path, or adopts one another writer
appended. Writing a checkpoint grants no authority and any active device may write
one, so recovery still needs no online administrator. Persist/retry the original
record and its evidence through P09 and verify actual committed C. At the 4,096
active-device cap, C's admission waits until a slot frees; R cannot revoke the lost
device itself. C's admission also counts toward the membership's limit of 32 active
devices ([control-plane availability](control-plane-availability.md));
at that limit it fails, and the recovery state reports that this membership can add
no device, distinct from waiting for a workspace slot. Known gap, checked 2026-12-22: core
returns the same `device-quota-exceeded` for every one of these limits, and the clients
show only a failed restore for that workspace. Guest memberships may admit
personal devices and their own R, so Guests can use recovery; a restored device keeps the
Guest's read-only role. Continue as C and drop temporary R handles and wipe owned secret
byte buffers, including R's signature seed. WebCrypto exposes no native-handle
zeroization API; adapters must not retain those handles, including R's
non-extractable P-384 keys, or export R into a persistent ordinary device store.
C inherits the user's current role.
Revoked R cannot admit another device. Historical sender revocation is not
silently relaxed for ordinary mailbox envelopes.

Active packages never expire automatically. Routine replacement verifies the
new package and R before retiring/revoking the old R. Known compromise prioritizes
revocation, even if recovery becomes temporarily unavailable. Retired ciphertext
remains until explicit user cleanup warns that recovery options may be lost.
Deleting cloud ciphertext does not revoke already copied secrets. Failed candidate
entries are retained permanently in this revision: there is no candidate garbage
collection API. A local journal cannot prove that another session has no pending
reference. Explicit risk-confirmed cleanup of retired indexed entries remains a
separate operation and requires an up-to-date index CAS. Core implements routine
replacement and that cleanup, but no client offers either today; clients offer only
[whole-vault replacement](#whole-vault-replacement).

## Desktop product integration

On 2026-10-31 the owner decided the six integration questions, relayed by the E2EE
coordinator, and approved this section with the rest of the Spec.
Research, rejected options and evidence are in the [desktop integration note](../../.agents/notes/implemented/feature/2026-10-30-e2ee-recovery-vault-desktop.md).
The vault is enabled by default. `LODY_E2EE_RECOVERY_VAULT` is read by the desktop main
process and, separately, by the service: unset or `on` enables the vault, and any other
value, such as `off`, disables it there. A separate client setting, also on by default,
only hides the recovery screens. Existing encrypted workspaces,
pairing and ledgers behave as before.

**Scenario.** A user who lost every paired device signs in on a new desktop and
uses an offline recovery file to regain their encrypted workspaces. Pairing with a
surviving device remains the primary path; the vault covers the case where no
device survives. Without a vault or a surviving device, that content is lost.

**One vault per account.** An account has one current vault, which a recovery
file, a passkey or a recovery password can open;
[whole-vault replacement](#whole-vault-replacement) is the only time a second vault
exists. An account with a vault does not create another. The
vault index holds one entry per workspace membership. Desktop security settings
create the vault with any of the three. A recovery file is written only when the user saves
one, to a location the user chooses; Lody never uploads or syncs it. The user enables recovery per workspace explicitly.
Setup admits that workspace's R through the user's active personal device and runs
the real envelope test. Status is shown per workspace and per epoch; a new epoch
needs a new test. Known gap, checked 2026-12-22: the screens show status per workspace
only. After a key rotation a workspace still reads as backed up, without saying that the
new epoch is untested, until setup or another real test runs again.

**V on a desktop requires user presence for every use.** A personal desktop may keep
V only under an OS key whose every use requires the user's presence: on macOS a
Keychain item with user-presence access control (Touch ID or the account password),
on Windows a Windows Hello or credential prompt. This is a deliberate exception,
for V alone, to the rule that personal-device keys need no per-use approval. When
the platform cannot enforce presence, V is not stored and the user selects the
recovery file whenever V is needed. V is never stored silently. Retaining V lets
setup of a new workspace and per-epoch tests run without the file. The desktop client
does not retain V today: every use takes the file, a passkey or a recovery password.

**Recovery-device authentication.** R's service access credential is derived with
HKDF-SHA256 from R's independent random 32-byte `credentialSecret` stored in the
encrypted recovery package, salt = genesis hash and info =
`lody-e2ee/recovery-credential/v2\0` followed by `membershipId` (independent of
R's signature seed and signing keys). The personal device registers SHA-256 of the derived
credential through the existing `credentialHash` field when it appends R's admission.
On restore the new device derives the same credential from the decrypted package,
uses it for R's mailbox read, any checkpoint R appends and C's admission append,
then discards it. Holding
R's recovery package already confers R's ledger authority, so the credential adds
no new capability.

**Restore and notification.** On a device without an identity for a workspace,
restoring from a recovery file, a passkey or a recovery password sits next to pairing. It
opens the vault, verifies the ledger from the package's genesis, decrypts the newest
envelope R has, checks its commitment, then has R admit a new personal device C. After C's admission
commits, the design has the service tell the account's active devices and email that
workspace X was restored on a new device with the recovery file. There
is no forced R replacement, owner approval or cooldown. The notification informs
the user; it is not a security control, and a hostile service can suppress it.
Known gap, checked 2026-12-22: the event carries only its kind and time, so it names
neither the workspace nor the unlock method.
Today the service only attempts delivery, to eligible notification subscriptions and a
verified account email. It may merge or limit repeated notices and does not guarantee
that one arrives, so a missing notice does not prove that nothing was restored.
The R-signed admission remains visible in the verified ledger.

**Passkey PRF.** Desktop passkey support uses a native macOS AuthenticationServices
module, as part of [passkey unlock](#passkey-unlock). Windows and Linux
desktops use the file or the password.

**Package keys.** Format version 2 adds R's 32-byte signature seed, from which R's
control key (ML-DSA-65 plus ECDSA-P384) and its ECDSA-P384 device signing key are
derived as for every device ([proposal §2](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#2-device-keys)).
The exact 48-byte RFC 8410 PKCS#8 Ed25519 key that version 1 stores as
`signingPrivate` remains and becomes R's transport key, which R's role does not use. `encryptionPublic` is the 1,216-byte X-Wing public key, `encryptionPrivate`
is the 32-byte X-Wing seed, and `credentialSecret` is an independent 32-byte random
secret (pre-freeze X-Wing revision; supersedes the earlier 48-byte X25519 PKCS#8
choice in [#2124](https://github.com/LodyAI/Lody/pull/2124)). The exact version 2
layout is fixed by the independent vectors and implemented.

**Service and current gap.** The service stores only opaque immutable entries and
the index CAS declared in `packages/cloud-api`, isolated per account. CAS checks in
the same transaction that every referenced entry exists. The
private backend implements this storage, R-authenticated reads of the mailbox and of
committed staged envelopes, R's admission append and restore notifications, all enabled
by default. The desktop client calls the storage. This repository cannot establish what
is deployed.

**Threat model.** Account access controls retrieval and the file controls
decryption. Anyone holding both can read every recovered workspace and admit
devices until R is revoked; the service operator plus the file is equivalent.
The file alone grants nothing without the account's ciphertext. Loss of the file
loses only that recovery path. On a desktop retaining V, malware that can obtain the
user's presence approval can unlock V. The service can withhold or roll back
ciphertext; local pins detect rollback only on a device that saw a newer revision.
Passkey unlock adds the risks listed [below](#passkey-unlock).

## Passkey unlock

**Scenario.** A user who lost every device still has a passkey in iCloud Keychain.
On a new Mac, iPhone or supported browser they sign in, choose "Restore with passkey"
and approve the system prompt. From the moment V is open, the path is the same as the
file path: verify the ledger, open R's envelope, check its commitment, have R admit a
new personal device C, then notify. A passkey opens V for every workspace in the
vault; it never replaces the ledger checks. The scope is backup and restore through R,
the extra account device; the vault adds no other capability.

**Dependencies.** A passkey only wraps V, so it has nothing to unlock until a platform
can run the file-based restore. A passkey cannot ship on a platform before that
restore works there; both are enabled by default. A vault created
with a passkey or a password has no recovery file until the user saves one. Only a saved
file, or another unlock method already added, is a fallback when a passkey is lost, the
iCloud account is lost, or the platform has no PRF.

**One RP in the Web client — approved revision, 2026-11-10.** The approved RP ID
is `lody.ai` on macOS, iOS and Web. This supersedes the 2026-11-06 dedicated
`vault.lody.ai` direction. Owner zxch3n approved this revision on 2026-11-10 (see the approval record above). The owner said: “我可以改到 lody.ai 然后 lody 网页版就和它一致，这样可以吗”
and “然后就都在网页端里面做就好了”. Web opens with a passkey or recovery file,
creates its first empty recovery file, and adds passkeys directly in the existing
Web client. There is no isolated origin, second-device browser identity, cross-page
handoff, or manual pairing-code fallback for this path. Since
[password unlock](#password-unlock) was added, Web also opens with a recovery password, and
a new vault may start from a file, a passkey or a password.

The cost is explicit: `lody.ai`, its subdomains and every script they serve are
inside the passkey ceremony boundary, including marketing pages and analytics.
Their scripts can request a recovery-vault ceremony; the system prompt and required
user verification remain barriers, not proof that the site's code is trustworthy.
Recovery files and transient V/R/PRF material are handled in Web-client memory;
compromised client code can expose vault workspaces beyond the selected one.
Never log or persist those transient secrets or enable telemetry on recovery UI.

A future login passkey must use a different RP ID, with a compatible ceremony
origin; a different path or credential label on `lody.ai` is not RP isolation.
Do not reuse a login assertion/PRF as recovery authorization. Native recovery
association uses `webcredentials:lody.ai` alone; any mobile `applinks` published in
the site's association document stay scoped strictly to conversation session URLs
and never capture `/recovery` or ordinary browser navigation.

The owner reports E2EE is not in production and no recovery passkeys are enrolled.
Use only the latest RP/format: no migration, old-RP retry, or compatibility wrapper.
If enrolled credentials existed this change would orphan them; that deployment
assumption is not a claim of a production-data audit. All feature gates stay off
until separate rollout/acceptance. The gates have since changed to default-on. Existing
authorized content remains usable independently of recovery setup. Browser-first
workspace creation remains unsupported. The code has since gained a Web creation path,
which this approval does not cover ([client custody](client-custody.md)); this repository
cannot establish whether a deployed Web build offers it.

**Ceremony contract.** These rules are the same on desktop, Web and the Capacitor app. They
do not cover the opt-in native mobile runtime yet; see [Evidence](#evidence).

- Registration requires a discoverable credential, user verification, and PRF
  `enabled: true`. `user.id` is the 32-byte vaultId, and the user name shown by the
  system says this credential unlocks the Lody recovery vault. `excludeCredentials`
  lists known passkeys, because a same-RP, same-`user.id` registration overwrites the
  existing credential on that authenticator.
- A wrap or an unlock requires a real authentication ceremony with
  `userVerification: required`, reporting user verified, and a 32-byte `results.first`.
  WebAuthn reports `enabled` only at registration and never at authentication, so the
  authentication result is judged on `results.first` alone. A result returned at
  registration is not used, because it is optional and enrollment must prove the path
  that later unlocks use.
- The PRF input is one fixed constant, `lody-e2ee/vault-v1/prf-input\0`, because a
  new device does not know vaultId before its ceremony. The existing HKDF, salted by
  vaultId with the `prf-wrap` purpose, separates vaults.
- The credential ID string is its unpadded base64url encoding on every platform, so
  each platform computes the same entryId.
- A missing, disabled or wrong-length result stops with `prf-unavailable`. Nothing
  derives a key from a passkey signature, a login session or a user handle.

**Many passkeys, one V.** Each passkey has its own immutable `prf-wrap` entry holding
the same V; adding one needs V open and changes no other entry. The encrypted index
lists each passkey (entry ID, credential ID, label), and CAS references those entries,
so the service refuses to delete a listed wrap as unreferenced. A vault holds at most
eight passkeys. Enrollment wraps, uploads, reads back, decrypts, commits the index, and
only then reports success. The index addition is a vault-side change made before any
production vault exists. It does not change the package format, the recovery file or
any ledger record.

**Opening without the file.** The ceremony sends an empty `allowCredentials`. The
returned user handle gives vaultId and the credential ID gives entryId, so no new
service API is needed. The service locator comes from the signed-in client. The user
handle is an unauthenticated hint: only successful decryption, bound to vaultId by the
HKDF salt and AAD, opens the vault.

**macOS.** A native AuthenticationServices module on macOS 15 or newer, in the main
process of the cloud-enabled desktop build. The local-only desktop has no vault and no
RP entitlement. The module enrolls and unlocks. V stays in main, and the renderer never
sees it or the PRF result.

**iPhone.** iOS 18.4 or newer for this feature; the app's own minimum stays lower. A
thin first-party Capacitor plugin calls AuthenticationServices natively; a WebView on
a custom scheme cannot run WebAuthn itself, and a third-party plugin would put an
unreviewed dependency on V's path. The API exists from iOS 18.0, but public reports
describe data-loss bugs in cross-device PRF through iOS 18.3. The iPhone unlocks and
restores in the first phase. V is never retained, and the app must not gain
over-the-air JavaScript updates while this path exists, or it falls under the Web
risk below. This describes the Capacitor app and does not cover the separate opt-in
native mobile runtime; see [Evidence](#evidence).

**Web — approved revision, 2026-11-10.** Web ships after macOS and iPhone. The ordinary
Web client at `lody.ai` directly creates/opens the vault and restores its existing
browser identity. There is no isolated build, intermediary device C or cross-page
transfer. Web offers passkeys only when the browser reports the `extension:prf`
capability, and a real ceremony then decides PRF support; recovery files use the same
page when PRF is unavailable. V, R and PRF output are transient plaintext within this
application's operation, wiped after actual settlement, never persisted as plaintext or
sent to telemetry. Approved ciphertext packages and protected retry journals remain durable.
An empty vault/recovery file can be created on first sign-in, but backing up a workspace
requires an already authorized browser with its keys. Browser-first workspace creation
was not offered in this phase; for the current code see the note above.

**Web risk.** All code at `lody.ai` and origins under it that can request the parent RP
(including marketing, analytics and compromised subdomains) can attempt a ceremony.
After system approval, malicious code can obtain V and every covered R, exposing all
covered workspaces and admitting devices until R is revoked. The system prompt and
required user verification remain a barrier; page confirmation is only a product rule.
This also affects passkeys registered in native apps: synchronized credentials can be
requested from Web even if the user ordinarily uses only native apps. A separate login
RP prevents honest login code from selecting the recovery credential, but cannot prevent
a compromised login subdomain from requesting its parent `lody.ai` RP. The dedicated-host
isolation guarantee from 2026-11-06 is withdrawn by this approved revision.

**Other authenticators.** There is no allow-list and no attestation requirement: any
provider works if its real ceremonies return a PRF result that meets the contract. When
a registration reports no PRF, the client says so plainly, does not enrol that passkey and
points the user to the recovery file. Lody promises and tests only iCloud Keychain on
macOS and iPhone. Other managers and hardware keys are not promised. The
first native phase uses only the platform provider, so hardware keys can work only on
Web, where the browser passes PRF through.

**Removal and compromise.** Removing a passkey commits the index, then deletes its
wrap. Core refuses to remove the last way to open the vault. Removal stops future use
only: a copied wrap plus the credential still opens V. A
suspected passkey or sync-account compromise is treated like a leaked file: replace the
vault and R, and revoke the old R. Sync means the provider account joins the trust base,
so its takeover plus Lody account access can open V.

**Unchanged.** Passkeys change neither ledger records nor the package format. A passkey grants
R's existing authority and nothing more. Restore notifications, with no forced
replacement, approval or cooldown, apply the same way and name the passkey path. Naming
the path is not implemented: the event does not carry the method.
Recovery and passkey work proceed in parallel with the MVP but are not part of its
acceptance, and leave creation, joining, pairing and rotation unchanged.

### Owner decisions

The 2026-11-06 dedicated-host/isolated-Web direction is superseded by the
**approved 2026-11-10 revision above**, based on the owner's quoted direction to
`lody.ai` and in-client operation, followed by the explicit approval recorded above.
This does not authorize rollout. Unchanged: passkey capability requires iOS 18.4 and recovery/passkey work
runs behind default-off gates in parallel with the MVP. The gates have since changed to default-on.

On the same date the owner decided two more. Authenticators use standard WebAuthn with
PRF and no allow-list, as [described above](#passkey-unlock). The trust anchor
is the genesis inside the authenticated package, as [described below](#trust-anchor).

## Trust anchor

**Decision.** On 2026-11-06 the owner decided that the genesis inside an authenticated
recovery package is the trust anchor. The user saves no fingerprint, prints nothing and
asks nobody. This replaces the earlier "independently confirm" requirement and needs no
ledger change, because the genesis record already binds the workspace.

**Restore flow.** The client authenticates the vault, takes the genesis from the package,
verifies the ledger, then has R admit the new device. Ledger verification replays the
complete signed history from that genesis, recomputing every checkpoint's state digest on
the way. Restore does not start from a checkpoint as a new device's join does: the package
holds genesis and a pinned head and length, not the authorization state there. The replay reads archived
and hot records by position in resumable pages with no total cap, and needs no online
administrator ([proposal §8](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#8-checkpoints-joins-and-catch-up)).
The history must contain the package's pinned `head` at its pinned `length` and must show
R active; a shorter or forked history stops. Before reporting current content ready, the client must also decrypt R's
current-epoch envelope and check the recovered key against its ledger commitment;
until then it reports partial recovery.
Retained state exported from another device is still not trust.

**Why this is enough.** A package is a sealed note from the user's own earlier device to
their later one. That device verified the workspace before writing it, and only a holder
of V can produce one that decrypts.

**The old rule.** The permission ledger used to say that a correct decryption does not by
itself qualify as a trust anchor when a backup location returns another R or genesis. It
named no attacker. Taken attacker by attacker:

| Attacker                                                                                                               | Can do                                                                       | Other genesis accepted?                                                       |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Service or network, without any V                                                                                      | Withhold, roll back to an older authentic package, hide newer ledger records | No. It cannot forge a package, and an older package carries the same genesis. |
| Holder of this vault's V (leaked file, wrap plus its passkey, compromised device retaining V), with vault write access | Write a package naming a lookalike workspace                                 | Yes, but this attacker already opens every real R until it is revoked.        |
| Hostile operator or Lody account takeover, plus a user tricked into using a file or passkey the attacker made          | Present the attacker's own vault under this account                          | Yes, a lookalike workspace. This attacker never has the user's V.             |

**Residual risk.** The third row is the only way to reach another genesis without the
user's V. The service isolates vaults per account, so a tricked file alone is not enough:
the attacker must also control the service or the user's Lody account. The real
workspaces and their keys stay out of reach, and the exposure is whatever the user then
puts into the fake workspace. An independent anchor would stop only this case, costs every
user a second artifact, and makes recovery fail when that artifact is lost. It is
therefore removed. The simple defence is to treat only the user's own file as valid and to
replace a vault that may be compromised. The client always uses its signed-in service and
ignores the file's `serviceLocator` for connecting; a mismatch stops. A surviving member
may compare workspaces, but nothing requires it. Existing limits are unchanged: a device
that saw no newer state still cannot prove it holds the latest head.

## Whole-vault replacement

**Scenario.** A user lost their recovery file, or fears it leaked, but still has a working
personal device. Without the file there is no V, so nothing inside the old vault can change.
[Routine replacement](#new-device-recovery-and-retention) cannot help, because it needs V
and produces no new file. The user replaces the whole vault instead.

**Flow.** Encryption settings on desktop, on Web and in the Capacitor mobile app offer
whole-vault replacement once the account has a vault. The device then:

1. shows what will happen, and lists any workspace it cannot act on;
2. creates a new vault that opens with a new recovery file, a passkey or a recovery
   password; with a file, it saves the file and proves the saved file reopens the vault
   before anything else happens;
3. for each workspace where this device is an active member, admits a new R and passes the
   real envelope test, as in ordinary setup;
4. when every one has passed, revokes each old R through the ledger;
5. asks the service to retire the old vault and make the new one current.

The new vault needs no V from the old one. The device finds each old R in the verified
ledger: an active recovery device of this membership that is not the new package's R.
Admission and revocation use existing ledger records, so replacement changes neither
the ledger format nor the package format. The flow follows the same switches.

**Failure.** Until step 4 starts, the old vault and file work exactly as before, and a
failure leaves the unfinished vault in the `replacing` state. Steps run from durable local
intents without re-signing, and resuming needs the new file, passkey or password. From
step 4, each workspace already has a tested new R, and a crash before step 5 is finished by
resuming. If the new unlock method is lost mid-way, the user abandons the attempt on the
device that started it. Only that device's intents tell a new R from an old one, so it
revokes the new Rs it admitted, then marks the unfinished vault `retired`. The user can then
start again.

This Spec promises that revocation only for an abandon on the starting device, and only for
workspaces whose local intents that device can read. Any other device can still retire the
unfinished vault, but it says that it could not confirm the revocation and points to a new
replacement, which revokes every earlier R.

**Workspaces this device cannot act on.** A device can only act on workspaces it belongs
to. Others are named in step 1, and the user may pair the device first or continue. If they
continue, the old R of those workspaces stays active, so the old file can still restore and
admit devices there until a member device revokes it. The warning names those workspaces.
A workspace this device loses access to during the run is treated the same way.

**Current vault.** The service keeps one state per account vault: `current`, `replacing`
or `retired`. A vault written before this revision counts as `current`.

- An account has at most one `current` and one `replacing` vault. A second attempt on
  another device is refused and told a replacement is running.
- The vault stays `current` until step 5, which switches both vaults in one transaction.
- `hasAccountVault` is true while any vault is not `retired`, so ordinary creation stays
  refused during a replacement. It ignores retired vaults.
- The account limit counts the two live slots; retired vaults count against a separate
  limit of 16. Beyond that, replacement is refused until a later cleanup exists.
- Retired ciphertext stays readable and is not deleted by this flow. No entry is removed.

State is bookkeeping for the product, never trust. Restore ignores it and is judged by the
ledger: a retired vault's revoked R stops at the existing active-R check, and a hostile
service claiming otherwise changes nothing.

**What login alone can do.** Retiring needs no V, because the old vault cannot be opened.
The service checks only that the caller is the signed-in owner of both vaults, and that the
new vault has an index.

- _It can_ reserve a replacing vault, abandon one, and switch which vault is current.
- _It cannot_ revoke any R, because that needs a personal device's ledger signature. It
  cannot read a vault, forge a package, make a client trust a vault, or stop an old file
  from opening. It cannot delete retired ciphertext through this flow.
- _So a hijacked login_ can make the product show the wrong vault, or block ordinary
  creation, but cannot remove real recovery. The real file still opens the real vault and
  its R still works. Beginning and finishing a replacement each create their own
  account security notice, delivered like the one for a
  [restore](#new-device-recovery-and-retention) and with the same delivery limits.
  This informs the user, and a hostile service can suppress it.

**What the old file can still do.** The warning must say this plainly before step 2 and
again before step 4: for the workspaces replaced, the old file can no longer admit new
devices and receives no new keys, but anyone holding the old file and the account can still
open the keys it already has.
That covers history up to the revocation. Revocation marks the workspace for key rotation,
and content sealed with a key that holder has stays readable to them. Publishing the rotation
protects only content sealed with the new key: a device still missing it may keep sealing
with the earlier key for at most 15 minutes after it first verifies the new epoch
([whitepaper §4.2](whitepaper.md)). Replacement
does not erase copies, as [deleting ciphertext](#new-device-recovery-and-retention) never did.
Known gap, checked 2026-12-22: the one-step flow warns only before step 2. The warning
appears again only when the user continues an interrupted replacement.

**Leaks.** For a suspected leak, the existing rule applies: revocation takes priority. The
user may revoke an old R before its new R passes, accepting a gap in recovery for that
workspace. Retirement still comes last.

**Passkeys and retained V.** Passkeys wrap one vault's V, so they do not carry over. The
user enrols them again on the new vault. An old passkey still opens the old vault, whose
revoked R stops any restore. A device retaining the old V discards it at step 5.

**What it cannot rescue.** The flow needs a working personal device. A passkey that still
works can restore a device first. With no device, file, password or passkey, nothing can open the
vault, and that content is lost.

## Password unlock

**Shared V, multi-wrap.** A recovery password wraps the same 32-byte vault master key V as
recovery files and passkeys, keeping one recovery identity R per workspace membership. First-time
vault creation recommends Passkey when supported on the current device and falls back to
Password otherwise; an offline recovery file can be created immediately or saved later.

**KDF and slot format.** Password normalization uses Unicode NFC, requiring at least 12 code
points and at most 1024 UTF-8 bytes. Key derivation uses RFC 9106 Argon2id (`m = 65536` KiB,
`t = 3`, `p = 1`; verifier bounds `m in [19456, 262144]`, `t in [2, 10]`, `p in [1, 4]`)
with a fresh 32-byte random salt. HKDF-SHA256 with the same random salt and the canonical CBOR
info `["vault-v1", "password-kdf", 1, vaultId, entryId, m, t, p]` turns the Argon2id output into
a 32-byte key. That key wraps V like every other entry: HKDF-SHA256 (`vaultId` salt,
`password-wrap` purpose), then XChaCha20-Poly1305. The immutable `password-wrap` entry stores
the salt, `m`, `t` and `p` in the clear beside the ciphertext; the CAS-referenced index
`password` descriptor holds only `entryId` and `generation`. Each new password uses the next
generation, with no limit on how many. An unlocking device does not hold V yet, so it scans the
deterministic slots down from the index revision, which every committed password advances. Builds
released before 2026-12-25 reject an index whose generation is 8 or higher and cannot open that
vault until they are updated.

**Post-passkey hardening.** Because cloud password wraps remain bounded by password entropy if
account ciphertext is obtained, once a passkey is active alongside a password wrap the UI
encourages removing the password wrap via index CAS plus `deleteUnreferenced`. It says that
removal helps if the user's other devices use passkeys or a recovery file; it does not check
that. Suspected password compromise still requires whole-vault replacement.

## Boundaries and validation

Core defines platform-neutral encrypted storage and local-journal ports and owns
cryptography, index selection, setup and recovery. DTOs live in
`packages/cloud-api`; the private adapter owns authenticated cloud access, not
ledger authority. Lab SQLite implements immutable entries, index CAS and exact
transactional readback. Desktop custody is injected; synthetic Lab protection is
not a production keychain. Cloud login controls retrieval and the file controls
decryption, rather than providing cryptographic two-factor protection.

The [whitepaper](whitepaper.md), [permission ledger](permission-ledger.zh.md) and
[host protection](../../packages/e2ee-core/docs/workflows.md#installedepochkeys-and-installedepochhistory) define the
surrounding boundaries. Approval of this revision is not implementation, deployment
or real-device acceptance; tests and translation do not enable product E2EE.

## Evidence

Intended behavior is the text above. Inspected on 2026-11-05 and not executed:

- [`crypto.ts`](../../packages/e2ee-core/src/internal/recovery/crypto.ts) requires
  `enabled: true` and `results.first` in one object. A real authentication result has no
  `enabled`, so current code would reject it. The [Lab test](../../packages/e2ee-lab/test/recovery-vault.test.ts)
  passes because it uses a synthetic object. This is a gap in code and in the earlier
  wording, not a reduced guarantee. Since corrected by [#2364](https://github.com/LodyAI/Lody/pull/2364):
  registration checks `enabled` (`verifiedPasskeyRegistration`) and unlock checks
  `results.first` (`verifiedPasskeyPrf`) in [`crypto.ts`](../../packages/e2ee-core/src/internal/recovery/crypto.ts).
- [`vault.ts`](../../packages/e2ee-core/src/internal/recovery/vault.ts) already keys
  one `prf-wrap` entry per credential, but needs vaultId and locator from its caller,
  and leaves those entries outside index references. Since corrected: the index lists each
  passkey, CAS references those entries, and hosts take vaultId from the returned user handle.

Inspected on 2026-12-22 and not executed: the native mobile clients also contain a separate
runtime that is used only when the user opts in. It shares the vault formats. The ceremony,
custody, setup, removal and replacement guarantees above do not cover it yet, and a passkey
registered there does not open the vault in the other clients.

The native iOS and Android clients and the Rust client also write password-encrypted recovery
files (`lody-e2ee-recovery-file/v2`). These are a different format, not `vault-v1` files: they
do not open this vault, desktop, Web and the Capacitor app reject them, and this Spec does not
cover them.

Executed: [`recovery-vault-vector.json`](../../packages/e2ee-core/test/recovery-vault-vector.json),
written by an independent generator, fixes the recovery file, the file-wrap, prf-wrap,
workspace-entry and index ciphertexts, the `formatVersion: 2` package and the passkey
index, with inputs that must be rejected. `recovery-package.test.ts` opens it through
the recovery file and through a passkey PRF. Its nonces are fixed only for
reproducibility.

Inspected and executed on 2026-11-23 against synthetic services only: `openRecoveryVault`
takes the caller's locator and rejects a different file locator as `locator-mismatch`
before any store read (`recovery-package.test.ts`). Hosts derive the value with
[`recoveryServiceLocator`](../../packages/e2ee-client/src/recovery-locator.ts); the
client-e2ee, Electron and mobile recovery tests open files written for the same site through
the other hosts' path and reject staging, Convex-URL and account-ID files without a vault
read. No deployed service or device ran.

External sources: [WebAuthn Level 3](https://www.w3.org/TR/webauthn-3/) for `enabled`,
optional registration results, the user-verified PRF, `user.id` overwrite and RP scope;
[Apple](https://developer.apple.com/documentation/authenticationservices/asauthorizationpublickeycredentialprfassertioninput-swift.struct)
for macOS 15 and iOS 18 and [associated domains](https://developer.apple.com/documentation/xcode/supporting-associated-domains)
for HTTPS, no redirects and CDN fetching. Browser and provider coverage, including
the iOS 18.0-18.3 reports, comes from secondary sources ([Yubico](https://developers.yubico.com/WebAuthn/Concepts/PRF_Extension/Developers_Guide_to_PRF.html),
[Corbado](https://www.corbado.com/blog/passkeys-prf-webauthn)), which disagree on
some versions. Nothing here was measured on a device, and whether associated domains
work end to end in a Developer ID Electron build remains unproven.
