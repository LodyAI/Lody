# Remote encrypted machine pairing

Status: implemented
Translation: current
Date: 2026-10-27

[中文](2026-10-27-e2ee-remote-machine-pairing.zh.md)

## Abstract

A remote machine joins an encrypted workspace after explicit approval on a personal device, without receiving an account API key. The flow uses a signed expiring command, public-material comparison, a cancellation fence shared with ledger submission, and an independently scoped machine credential. The command also pins the approving device's deviceId, its P-384 key and the latest checkpoint it verified ([decision](../architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md)); the machine replays from that checkpoint to its own admission and verifies the approver before installing a current key. A dedicated startup mode connects only that encrypted workspace. Installed platforms and the deployed service are unverified.

## Trust and ownership

The person transfers the command from the desktop to the intended machine. Its signature covers account, workspace/genesis, initiating personal device, membership, random session, endpoints, expiry and one-time secret. The command is the independent pin input; a relay response cannot replace it. Both screens hash the complete machine public material, credential binding, protection class and command scope. The command also carries a 32-byte claim secret that stays in the approver's memory and never goes to the server. The machine's claim must carry a valid MAC under it, otherwise approval fails with `e2ee_pairing_mac_invalid`. A separate approval action checks the displayed digest against retained material. File custody is disclosed before approval.

The desktop runtime serializes the separate remote approval journal under the existing workspace-specific identity owner. Every remote IPC lookup selects the workspace without creating an account control identity; identity reset archives the remote journal with that workspace. Local pairing keeps its own tables. Preload admits only the four named remote operations; a real bridge regression covers that entry and main workspace/consent fences. The remote journal retains the exact offer and signed admission before HTTP, and archives originals after a terminal server result plus locally verified settlement, or an explicit cancellation receipt proving no writer reservation exists. The latter also covers signing that finished before a failed dispatch. Expired commands whose initial server begin was lost receive a terminal receipt on retry so they can be retired. A new session always requires fresh consent. An already admitted device is confirmed with its existing credential, possession proof and session-bound credential signature, without another ledger entry.

CLI preparation and installation retain their existing custody owners. The command owns polling and aborts its HTTP/waits on cancellation; native custody work settles before its scope closes. Network failure preserves all originals for the same-command retry. A dispatched admission cannot be cancelled or replaced because its deadline elapsed. The backend writer transaction reserves the remote session, and verified settlement commits projection, credential activation and session outcome together. Unknown results reuse the exact request and record.

Admission becomes visible as `admitted` before any key exists for the machine. The approving desktop appends the record, then its ledger refresh runs the key round that delivers the current epoch key through the mailbox. Any later refresh by an approved desktop that holds the current key resumes that delivery. The machine itself reports `ready` only after it has installed the key, so the command cannot wait for `ready` before it activates. Exiting on the first missing key would let an ordinary delivery delay abort pairing, and a long foreground wait would leave an admitted machine running nothing once the terminal gave up. So the command records the admission first: device-signed `remote-bootstrap.json` plus `remote-activation.json`, which names only the pairing session whose signed originals stay in the pairing journal. It then waits at most 30 seconds for the key (the approving desktop usually delivers it within seconds) and starts the managed service either way. The daemon reads that record at every start, so a restart or reboot during the wait resumes the same pairing and never claims again. It keeps the workspace parked and repeats activation rounds bounded to 2 minutes, backing off from 1 second to 5 minutes, until a key arrives; a missing key or a transient failure never ends the wait. Only `e2ee_binding_conflict`, `e2ee_member_removed`, `e2ee_device_revoked` or `e2ee_upgrade_required` ends it, as a runtime issue that asks for a new command. After installing the key it reports `ready` to the relay and only then deletes `remote-activation.json`, so the app's _waiting for key_ state always ends. `lody daemon status` lists a workspace whose record remains. An activation error during the 30-second wait follows the same split: the four final codes end the command, while any other error (a ledger outage, an unconfirmed pairing, a network failure) hands the pairing to the service as a missing key does, because an admitted machine that runs nothing after a brief network blip cannot recover without a new command.

## Portable approval owner

Mobile and browser approval uses the existing personal-device session,
with a separate pairing-operation permit and an installation-scoped IndexedDB CAS
journal. It retains offers and admission originals before network; local signing and
storage use the session permit, while remote calls remain bounded and interruptible.
Close/account retirement owns ongoing native work and leaves the journal for retry.
A fresh holder reuses the command, verifies the original against current membership,
and confirms its admission in local verified history before the existing key round.
This keeps portable custody and core authorization in their existing owners instead
of exporting a generic signer into Web/mobile composition. Guest/revoked/removed
approvers fail closed. Server terminal/no-reservation receipts fence retirement;
archives preserve evidence and a new command gets a fresh session.

The shared cloud host injects relay calls, fixed deployment origins and public
original storage only. Mobile enables it with its build configuration. Private Web
must pass `remoteMachineEndpoints` to `personalEntry` and forward the ports input;
that composition is outside this repository.

## Rust CLI upgrades

The v2 command has no content route. A new machine cannot mint a grant until
approval, which can revoke the working TS device. Rust therefore checks the
relay's content bucket header before preparing a replacement. Older TS clients
validate the entire display JSON strictly, so adding a field there would hide
the account and workspace they display. A missing header leaves the old device
usable but delays upgrades even on compatible deployments until the relay reports
its route. The hint grants no access. The machine checks the bucket on its own
Streams grant as well. Neither check migrates encrypted history.

## Service access and running

The machine generates and protects a random per-workspace credential before preparation; only its hash is relayed. The backend activates it as a machine service credential after verified admission (or explicit confirmation of the same active device). It is never a Better Auth API key. Each narrow request derives its account from that grant and checks workspace/genesis, the bound active device/machine/member, account and workspace deletion fences, and projection/checkpoint agreement. It cannot authenticate ordinary account APIs or manage the workspace.

The service credential has no timed expiry; revocation, replacement or membership removal makes every subsequent device request fail. Content tokens retain their existing 15-minute maximum. Machine discovery returns only the bound encrypted workspace and publishes revoked access to Fleet. `lody start --paired-workspace <account/workspace>` verifies device-signed routing metadata before reopening the existing protected credential and activation marker, disables ordinary catalog bootstrap, and constructs a restricted cloud port with no ordinary transports, account API key, billing, hosted GitHub, notifications or telemetry capability. After pairing, the command runs this mode as the profile's managed background daemon rather than in the foreground, registers login/boot autostart when the official installer published the fixed service entry, and records only the `account/workspace` reference so flag-less `lody daemon start`, restarts and service-manager launches reopen it. It never stops a Host that is already running. It then records no mode and registers nothing, because a saved mode would silently switch the machine at the next reboot, crash restart or upgrade; it prints the explicit `lody daemon restart --paired-workspace` (or `lody daemon start --paired-workspace` after stopping another Host) command instead. Encrypted RPC/execution still obeys the separately implemented channel capabilities; pairing never enables plaintext fallback. The official installer's `--e2ee-offer` (PowerShell `-E2eeOffer`) takes the same encoded command: `daemon install` checks its signature and expiry before stopping any running Lody, installs the fixed entry without account sign-in, then runs this pairing in the same process; the command is never written to a file, URL or service definition. Commands are signed for 30 minutes so a slow download still fits.

## Location

Only the private Worker reads trusted `request.cf` country/city and signs the forwarded body through the existing service-auth channel. Client location fields and IP headers are not accepted as evidence. The backend stores no raw IP and uses no third-party lookup. Location is bounded, marked estimated, and may be unknown or describe a VPN/relay. Completion, cancellation, conflict and scheduled expiry clear it; an admitting write retains settlement evidence after expiry but loses location.

## Re-pairing a revoked machine

Core never readmits a key that appears in device history, so a machine revoked while
stopped must not offer its old identity again. Before a new offer, the CLI retires this
workspace's identity when it is known revoked: the daemon's device-bound
`revoked-device.json`, written from the exact `e2ee_device_revoked` answer to its own
credential, or the same exact answer to a probe made with the retained credential at
pairing time. The original device file is renamed and never reused, and the existing
replacement path creates a new signing and encryption identity. Since 2026-12-23 the
renamed file is no longer kept as evidence: once `activation.json` names the new
identity, it is deleted with that identity's credential and runtime directory. Any other probe outcome is unknown and keeps the identity. Membership, content
and other workspaces are untouched, unlike member removal. A desktop that still receives
a reused historical key reports `e2ee_pairing_key_revoked` instead of `invalid-input`,
and the page asks for a new identity. Local pairing has no cloud probe and relies on the
receipt. Tests use real core replay checks, desktop remote pairing and the CLI offer path
with synthetic cloud answers; a packaged two-machine run is unverified.

## Verification and limits

`packages/client-e2ee/test/remote-machine.test.ts` covers portable approval and
`apps/cli/tests/e2ee-runtime-pairing.test.ts` covers the machine's activation. Synthetic crypto/SQLite, deterministic handler fixtures and a signed Worker forwarding test do not prove real keystores, two physical machines, gateway deployment, package builds or installed devices. The Promise command/custody facades remain temporary application boundaries.
