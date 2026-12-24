# Capacitor recovery vault and passkeys

The phone uses the shared recovery section in **Settings → Encryption**, over the port
that `src/recovery/recovery-host.tsx` supplies. **Settings → Account** links to it. The
recovery engine and its crypto load only on first use, when admitted.
It uses `@lody/platform/e2ee-passkey` and the public core vault/passkey workflows.

## Opening gates and entry

Native iOS and Android builds provide recovery by default, controlled at runtime by
`e2eeRecoveryVaultFeatureEnabledAtom`; passkeys are iOS only. There is no recovery
environment build gate. The section is not a server-selected route and does not expose Electron IPC.

Passkey controls additionally require the private `LodyPasskey` plugin and its
native `LODY_PASSKEY_ENABLED=YES` build. Both App configurations default to
`NO`. Native availability requires iOS 18.4; the app's minimum stays 16.4. An old
OS or unavailable passkey implementation retains the recovery-file and password paths.

Explicit native passkey builds select
`CODE_SIGN_ENTITLEMENTS=App/App.passkey.entitlements`. The ordinary
`App.entitlements` is unchanged, so default signing needs no new capability.
The opt-in plist adds only `webcredentials:lody.ai`; it adds no `applinks`
or website startup routing. The owner supplies the profile for
`YTRMX32C99.ai.lody.mobile` and deploys/configures the association separately.
Recovery enablement does not enable native passkey signing, a backend switch or deployment.

## User operations and authority

- Opening uses an explicitly selected recovery file, a discoverable passkey or the
  recovery password. Native PRF and UV evidence is verified by the public
  `unlockVaultWithPasskey` flow, then core authenticates the encrypted index. The UI sees
  only the vault ID, workspace IDs, names, statuses and outcomes, workspace count, which
  unlock methods exist and passkey entry IDs/labels, never an unlocked session or key material.
- Adding asks for a passkey name (trimmed/collapsed, at most 64 characters) and one
  existing unlock method (file, passkey or password), then runs public registration plus a
  real assertion of that same credential. PRF/UV failures do not create a usable wrap. The default label uses
  device family and OS version, never the device hostname.
- Removing requires explicit confirmation of the copied-wrap limitation and
  reopens the vault with a freshly selected file, native assertion or password. Core commits
  the index before deleting the wrap. Only confirmed completion shows success.
  A failed/ambiguous removal keeps the warning and does not claim revocation.
- A confirmed add returns completion without a follow-up list read. A removal reads the
  list again with the same open vault, inside the same command. If that read fails, a
  confirmed removal still stands: the UI drops the old list and keeps the completed-change
  notice, and **Manage** reads the list anew with a fresh unlock. File bytes are wiped when
  the command settles. Protocol-required deletion/readback and key cleanup
  remain part of the command, never downgraded to optional refresh.
- The recovery section in Settings > Encryption can create a vault using an offline file, native passkey
  or Argon2id password through public core. Password and file paths work on iOS 16.4;
  unavailable passkeys do not block them. Existing per-workspace setup/restore borrows
  the application runtime and preserves verified admission and key-readback rules.
- File creation and later offline-file backup use Capacitor Filesystem Cache and
  the system share sheet (choose Save to Files). A fresh explicit tap selects the
  saved `.lodyrecovery` file. Exact byte verification precedes uploading its wrap;
  cancellation or mismatch cannot create a stranded vault. iOS removes temporaries
  after the native share call settles, including failure/cancellation; a failed removal
  never replaces the cancellation or the original failure, and only turns a save into a
  `storage` failure, so success is never reported over a leftover secret. Android retains
  them because chooser completion can precede the receiving app reading its URI;
  the next export removes prior recovery temporaries, including those from a prior process.
  Files are not held in React state. OS eviction may also clear Cache temporaries.
- Whole-vault replacement runs through the shared engine and can be resumed. Opening a
  vault is not device recovery acceptance.

## Ownership and failure behavior

One account plus login session owns a controller. Native-shell/settings admission and
that exact owner are checked before and after native/cloud work. Retirement,
logout, account/session change or disabling the setting rejects late results and
subsequent writes. Independent capability/security-feed reads never hold the
vault-command permit, so unavailable activity cannot block file/passkey use.

Vault commands serialize until actual native/IDB completion. Each remote call is bounded
at 90 seconds, so a dead connection releases the command. UI dismissal
never releases raw work early. Saved-file verification runs inside the command, and
WKWebView can close its file picker without `cancel` or deliver `change` long after
focus returns, so focus is never treated as dismissal. Instead the host prompt stays
open while any recovery chooser runs, for verification and file actions alike: Cancel
aborts the chooser and answers its caller, the prompt's file button reopens the chooser
(replacing a silent one), and logout or unmount aborts both. `chooseRecoveryFile` also
settles when a newer chooser opens or its signal aborts, and it never reads a late
`change` after settling, so a never-answered picker cannot hold the permit. Public Scopes wipe V/PRF; the private operation
also retains final cleanup ownership of every native PRF result, including early
public validation failures. Private file copies are wiped on every exit, including
file-picker/read races. Nothing logs native detail
or persists file bytes, U, V or plaintext keys. The public cancellation class is
preserved by the Capacitor port and displayed silently by the UI. A ceremony requested
while the scene is `.foregroundInactive` waits up to one second for activation; a scene
that stays inactive, or `ASAuthorizationError.notInteractive`, rejects `unavailable`,
which the port reports as `e2ee_passkey_unavailable`, never as `e2ee_passkey_failed`.

`src/e2ee/recovery-journal.ts` opens the shared `@lody/client-e2ee` journal, which stores
only public-protocol pins/intents in the IndexedDB database
`lody-e2ee:mobile:recovery:v1:<JSON-encoded account ID>`. Every write transaction requests
**strict** durability, and reads request `relaxed`; CAS compares, writes and reads back
within one transaction and reports completion only after commit. Reopen preserves originals. Unsupported, blocked,
corrupt or failed storage never becomes an empty replacement journal. An owner
change leaves the old account's retained journal untouched.

Account activity reads `accountSecurityEvents.list({ limit: 25 })` for the live
account and shows at most five known events. Projection keeps only `kind` and
`occurredAt`; IDs, unknown kinds, malformed times, navigation and arbitrary extra
fields are ignored. There is no acknowledgement mutation, remote destination,
notification transport or delivery claim in this client change.

## Validation and remaining prerequisites

Focused tests use real core vault encryption, the real Convex client serializer,
synthetic backend/native ports and fake IndexedDB. They cover runtime-disabled, valid
PRF enrollment/unlock/removal, refusal/cancellation, session changes and strict
journal failure. Component previews use the shared section with synthetic ports;
keyboard-sized screenshots are simulated, not native keyboard acceptance.
The native plugin is compiled/linked with the actual Capacitor framework and
Xcode iOS simulator SDK at minimum 16.4. These are distinct evidence boundaries.

File export tests use synthetic native ports; native Save to Files, iOS 16.4
WKWebView and full device restore remain separate acceptance requirements.

Real profile/signing/install, Apple CDN association, iCloud Keychain, registration
and assertion PRF, device cancellation/second enrollment, persistent native
storage and real recovery remain owner acceptance. No acceptance stack is started.
