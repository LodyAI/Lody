# Remote encrypted machine pairing

Status: proposed
Translation: current
Date: 2026-10-27

[中文](2026-10-27-e2ee-remote-machine-pairing.zh.md)

## Abstract

A remote machine needs explicit desktop approval without receiving an account API key. This candidate adds a signed expiring command, public-material comparison, a cancellation fence shared with ledger submission, and activation of an independently scoped machine credential. It reuses retained machine proofs and verifies the approving frontend against the original command before installing a current key. A dedicated startup mode connects only that encrypted workspace. This is a product-flow candidate; installed-platform and deployed-service acceptance remain separate. A [2026-12-03 proposal](../architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md) would have the command also pin the approving device's deviceId and the latest checkpoint it verified and carry that device's P-384 key; the machine replays from that checkpoint to its own admission.

## Trust and ownership

The person transfers the command from the desktop to the intended machine. Its signature covers account, workspace/genesis, initiating personal device, membership, random session, endpoints, expiry and one-time secret. The command is the independent pin input; a relay response cannot replace it. Both screens hash the complete machine public material, credential binding, protection class and command scope. A separate approval action checks the displayed digest against retained material. File custody is disclosed before approval.

The desktop runtime serializes the separate remote approval journal under the existing workspace-specific identity owner. Every remote IPC lookup selects the workspace without creating an account control identity; identity reset archives the remote journal with that workspace. Local pairing keeps its own tables. Preload admits only the four named remote operations; a real bridge regression covers that entry and main workspace/consent fences. The remote journal retains the exact offer and signed admission before HTTP, and archives originals after a terminal server result plus locally verified settlement, or an explicit cancellation receipt proving no writer reservation exists. The latter also covers signing that finished before a failed dispatch. Expired commands whose initial server begin was lost receive a terminal receipt on retry so they can be retired. A new session always requires fresh consent. An already admitted device is confirmed with its existing credential, possession proof and session-bound credential signature, without another ledger entry.

CLI preparation and installation retain their existing custody owners. The command owns polling and aborts its HTTP/waits on cancellation; native custody work settles before its scope closes. Network failure preserves all originals for the same-command retry. A dispatched admission cannot be cancelled or replaced because its deadline elapsed. The backend writer transaction reserves the remote session, and verified settlement commits projection, credential activation and session outcome together. Unknown results reuse the exact request and record.

Admission becomes visible as `admitted` before any key exists for the machine. The approving desktop appends the record, then its ledger refresh runs the key round that delivers the current epoch key through the mailbox. Any later refresh by an approved desktop that holds the current key resumes that delivery. The machine itself reports `ready` only after it has installed the key, so the command cannot wait for `ready` before it activates. Instead, a missing key (`e2ee_waiting_for_key`) after admission keeps the command polling with backoff up to 15 seconds for 10 minutes. Any other activation error remains terminal. Exiting on the first missing key let an ordinary delivery delay abort pairing. If that desktop then closed, a retry of the same command could not finish until an approved desktop refreshed that workspace again. The command now says so instead of reporting a generic failure.

## Portable approval owner

The portable implementation candidate uses the existing personal-device session,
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
this public change cannot deploy that composition. Cryptographic/IndexedDB tests
and native-host fixture tests do not establish installed-device or service acceptance.

## Service access and running

The machine generates and protects a random per-workspace credential before preparation; only its hash is relayed. The backend activates it as a machine service credential after verified admission (or explicit confirmation of the same active device). It is never a Better Auth API key. Each narrow request derives its account from that grant and checks workspace/genesis, the bound active device/machine/member, account and workspace deletion fences, and projection/checkpoint agreement. It cannot authenticate ordinary account APIs or manage the workspace.

The service credential has no timed expiry; revocation, replacement or membership removal makes every subsequent device request fail. Content tokens retain their existing 15-minute maximum. Machine discovery returns only the bound encrypted workspace and publishes revoked access to Fleet. `lody start --paired-workspace <account/workspace>` verifies device-signed routing metadata before reopening the existing protected credential and activation marker, disables ordinary catalog bootstrap, and constructs a restricted cloud port with no ordinary transports, account API key, billing, hosted GitHub, notifications or telemetry capability. After pairing, the command runs this mode as the profile's managed background daemon rather than in the foreground, registers login/boot autostart when the official installer published the fixed service entry, and records only the `account/workspace` reference so flag-less `lody daemon start`, restarts and service-manager launches reopen it. It never stops a Host that is already running. It then records no mode and registers nothing, because a saved mode would silently switch the machine at the next reboot, crash restart or upgrade; it prints the explicit `lody daemon restart --paired-workspace` (or `lody daemon start --paired-workspace` after stopping another Host) command instead. Encrypted RPC/execution still obeys the separately implemented channel capabilities; pairing never enables plaintext fallback. The official installer's `--e2ee-offer` (PowerShell `-E2eeOffer`) takes the same encoded command: `daemon install` checks its signature and expiry before stopping any running Lody, installs the fixed entry without account sign-in, then runs this pairing in the same process; the command is never written to a file, URL or service definition. Commands are signed for 30 minutes so a slow download still fits.

## Location

Only the private Worker reads trusted `request.cf` country/city and signs the forwarded body through the existing service-auth channel. Client location fields and IP headers are not accepted as evidence. The backend stores no raw IP and uses no third-party lookup. Location is bounded, marked estimated, and may be unknown or describe a VPN/relay. Completion, cancellation, conflict and scheduled expiry clear it; an admitting write retains settlement evidence after expiry but loses location.

The approval also shows the region and the hostname and operating system the machine reports about itself ([one-line install Spec, #4192](https://github.com/LodyAI/Lody/pull/4192), step 4). The machine sends them as `reported` beside the claim, outside claim MAC v1, bounded to 64 characters with control and bidirectional formatting characters removed; the dialog labels them unverified and they never authorize anything. Status readers parse strictly, so the relay returns `location.region` and `reported` only to a caller that sends `includeDetails: true` (claim and inspect), and must accept both fields before any client sends them. They are cleared with the location. The dialog also shows the time since the command was created, from the approving device's own signed `expiresAt` minus the 30-minute lifetime (never a relay or machine time), and the warning not to approve a machine the person did not just set up.

Before claiming, the CLI names the account and workspace the command will join: it posts the command's `workspaceId`, `pairingSessionId` and one-time `token` to the ingress `describe` route and prints the creator's account email and the workspace name, labelled as reported by the Lody server. Names are deliberately not in the signed command, because the attacker this warns against signs the command himself. Without a confirmed answer (an older service, a network failure, or a reply for another session), it prints the IDs with a warning and continues, because a non-interactive install cannot be asked to confirm.

## Re-pairing a revoked machine

Core never readmits a key that appears in device history, so a machine revoked while
stopped must not offer its old identity again. Before a new offer, the CLI retires this
workspace's identity when it is known revoked: the daemon's device-bound
`revoked-device.json`, written from the exact `e2ee_device_revoked` answer to its own
credential, or the same exact answer to a probe made with the retained credential at
pairing time. The original device file is renamed for historical evidence, never deleted
or reused, and the existing replacement path creates a new signing and encryption
identity. Any other probe outcome is unknown and keeps the identity. Membership, content
and other workspaces are untouched, unlike member removal. A desktop that still receives
a reused historical key reports `e2ee_pairing_key_revoked` instead of `invalid-input`,
and the page asks for a new identity. Local pairing has no cloud probe and relies on the
receipt. Tests use real core replay checks, desktop remote pairing and the CLI offer path
with synthetic cloud answers; no packaged two-machine run is claimed.

## Dependency and verification limits

The merged main supplies machineId/proof/replacement encoding, workspace identity isolation, current-epoch reception and safe recovery errors. This flow consumes those contracts directly, including device-scoped staged-key reads; revoked devices end access, while projection recovery failures remain errors. No dependency overlays or format fallback remain. Backend adoption still requires the public remote-pairing DTO entry from this PR through a separate private gitlink change.

Behavioral verification and exact heads are recorded in the draft PR. Synthetic crypto/SQLite, deterministic handler fixtures and a signed Worker forwarding test do not prove real keystores, two physical machines, gateway deployment, package builds or product acceptance. No merge or deployment is part of this work. The existing Promise command/custody facades remain temporary application boundaries; this change does not claim a Fleet or workspace Effect migration.
