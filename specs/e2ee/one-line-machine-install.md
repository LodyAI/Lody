# One-line install and pairing for encrypted-workspace machines

Status: draft · implemented parts approved ([approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#implemented-state-as-of-2026-12-23))
Translation: current

[中文](one-line-machine-install.zh.md)

## Scenario

A member adds a server to an encrypted workspace. Without this flow it takes three separate
steps:

1. Install Lody.
2. Run `lody machine pair --offer …` within the command's 10 minutes.
3. Approve the machine in the app; the approving device then delivers the workspace key itself.

Even then the server keeps serving only while that terminal stays open, and it can
serve only one encrypted workspace.

Ordinary workspaces already use one line:
`curl -fsSL '<artifacts>/install.sh' | sh -s -- --auth 'lody_pair_…'`. Its one-time
token installs the managed service, and the Connect machine dialog follows it live.
This Spec defines the encrypted equivalent. It follows the owner-approved direction
(option A): one command installs and pairs; after one approval the server runs as the
managed background service; as today, the device that generated the command approves
it and delivers the workspace key. A command that joins without any approval is out of scope.
The owner's answers to the review questions (2026-12-11) are folded in below and
listed under [Owner decisions](#owner-decisions). Parts of this draft are not implemented
yet or differ in code; [Delivery](#delivery) lists them.

## What changes vs. today

Deliberately unchanged: the `RemoteMachineOffer` v2 format and its approver-device
signature, the out-of-band `claimSecret` and claim MAC v1, the tag 4 admission of a
`kind = 1` machine device, and the key round that the approving device runs itself
right after approval. The protocol diagram below therefore matches today's; what
changes is how the server is installed and run, and what people see.

| #   | Before                                                                                                            | With this Spec                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 1   | Two commands: install Lody, then `lody machine pair --offer …`                                                    | One installer command with `--e2ee-offer`                                                                |
| 2   | After pairing, the CLI runs `lody start --paired-workspace` in the foreground of the same terminal                | Managed background service with login/boot autostart ([#4191](https://github.com/LodyAI/Lody/pull/4191)) |
| 3   | The terminal waits up to 10 minutes for the key, then exits non-zero; the machine stays admitted but runs nothing | The service starts at admission and waits in the background; the app shows _waiting for key_             |
| 4   | Command lifetime 10 minutes                                                                                       | 30 minutes                                                                                               |
| 5   | Approval shows city and country                                                                                   | Adds region, plus hostname and OS reported by the machine (unverified)                                   |
| 6   | Before claiming, the terminal prints only the workspace ID                                                        | It names the account and the workspace                                                                   |
| 7   | One encrypted workspace per machine                                                                               | Several, all of the machine owner's account                                                              |

## Decision

1. **The command carries the existing pairing payload, unchanged.** The installer
   receives the same base64url payload that `lody machine pair --offer` accepts today:
   the signed `RemoteMachineOffer` v2 ([formats-v1 §16.1](formats-v1.md#161-remote-machine-pairing-command-remotemachineoffer-version-2))
   plus the out-of-band `claimSecret` of the claim MAC v1 (see [Evidence](#evidence)).
   This introduces no new ledger record, evidence or offer version. Its signed
   `expiresAt` becomes 30 minutes after creation, up from 10.
2. **The installer gains one flag.** `install.sh --e2ee-offer '<payload>'`
   (PowerShell `-E2eeOffer`) installs the fixed service entry without account sign-in,
   then pairs with the same code as `machine pair --offer`. The flag excludes `--auth` and
   `--no-start`.
3. **Approval, not key arrival, starts the service.** Once the machine sees its own
   admission, it records the paired workspace and registers login/boot autostart.
   It then starts the managed daemon, which waits for the key in the background. The
   app shows the machine as _waiting for key_ until the machine reports the key installed.
   [#4191](https://github.com/LodyAI/Lody/pull/4191) implements the managed-service part;
   starting before key arrival is new work (see [Delivery](#delivery)).
4. **The generating device approves and delivers the key**, as today, in the dialog
   that showed the command. Approval stays an explicit click.
5. **One machine serves several encrypted workspaces** through one managed daemon
   (see [Several encrypted workspaces on one machine](#several-encrypted-workspaces-on-one-machine)).

```mermaid
sequenceDiagram
  participant D as Generating device (approver)
  participant S as Lody service (relay)
  participant M as New server
  D->>D: sign offer v2 (30 min), create claimSecret (memory only)
  D->>S: begin(offer)  — claimSecret never sent
  D-->>M: person copies the one-line command
  M->>M: install.sh installs fixed service entry
  M->>S: claim(material, claimMac, hostname, OS)
  S->>S: derive approximate location from the request, keep no IP
  S->>D: status claimed + material + claimMac + details
  D->>D: verify MAC; show machine details
  D->>S: approve: ledger tag 4 (machine device of this member)
  M->>M: see admission: record mode, autostart, start managed daemon
  D->>S: key round: current epoch key sealed to M
  M->>S: daemon fetches ledger suffix from offer checkpoint, installs key
  M->>S: report ready; app leaves "waiting for key"
```

## What the command carries

| Part                                                                                                                                   | Source                                      | Secret?                               | Bound by                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Installer URL and `--channel`                                                                                                          | Public artifact service                     | No                                    | HTTPS and the installer's SHA-256 checks ([upgrade contract](../daemon-upgrade-installation.md)) |
| Offer v2: account, workspace, genesis hash, membership, approver `deviceId` and P-384 key, checkpoint, session, endpoints, `expiresAt` | Generating device                           | No                                    | The approver's device signature (formats-v1 §16.1)                                               |
| Offer `token` (32 B)                                                                                                                   | Generating device; also uploaded by `begin` | Bearer for this session's relay calls | Server reservation of `pairingSessionId`                                                         |
| `claimSecret` (32 B)                                                                                                                   | Generating device, in memory only           | Yes; the server never sees it         | HMAC over the machine's material                                                                 |

The command contains no workspace key, device key or account credential. Its lifetime
is the offer's signed `expiresAt`: 30 minutes, enough for a slow download and install,
and the same as the ordinary one-time token. The server enforces the same expiry. The
command is single use: at most one machine can be admitted with it. If a second machine
claims the session with different material before the approval, the session ends in
conflict: neither machine is admitted, both report
`e2ee_pairing_claimed_by_another_machine`, and the person creates a new command. An
expired or cancelled session ends with a terminal receipt. Machine keys are generated on the server and
never leave its custody.

## Installer behaviour

- The installer refuses `--e2ee-offer` combined with `--auth` or `--no-start`. It
  validates the payload and passes it only to the capsule's `daemon install`, which pairs.
- It never writes the payload to a URL, a service definition, a log or the
  `daemon-service.json` mode record. The record holds only `account/workspace`
  references.
- It reuses the existing installer contract: verified capsule, fixed entry, an
  occupied Host stopped only with consent or `--replace`, and command shim.
  Account sign-in is skipped because encrypted pairing uses its own device-scoped
  credential (see the [remote pairing note](../../.agents/notes/implemented/feature/2026-10-27-e2ee-remote-machine-pairing.md#service-access-and-running)).
- Terminal output keeps today's pairing steps (summary, approximate location, waiting
  states). It ends with "running in the background, waiting for the key",
  "running in the background", or the exact retry command with no service started.

**Switching from a running Lody.** An OS user may already run Lody signed in to an
account, or the desktop app. The installer asks before stopping it and replaces it only
on that consent, or with `--replace` when nobody can answer. The question says that,
afterwards, Lody under this OS user serves only the paired encrypted workspace. Declining
stops nothing and pairs nothing. `lody machine pair` on its own never switches while any
Lody runs. It then records no mode and registers no autostart, because a recorded mode
would switch the machine silently at the next reboot, crash restart or upgrade. It prints
the explicit command instead: `lody daemon restart --paired-workspace <account/workspace>`
for this profile's daemon, or stopping the other Lody and then
`lody daemon start --paired-workspace <account/workspace>`.

## The generating device is the approver

The offer pins `approverDeviceId`, membership and checkpoint, and the machine verifies
the offer's signature before any network step. Only the generating app session holds
`claimSecret`, so only it can see a verified claim and approve it. A guest or
non-personal device cannot generate the command. Approval appends the ordinary tag 4
admission of a `kind = 1` machine device of the approver's own membership
(formats-v1 §5.3). The same device then runs the key round that seals the current
epoch key to the machine. Any other approved desktop that holds the key resumes
an interrupted delivery on its next ledger refresh.

`claimSecret` is never persisted. After a reload, creating the command again shows the
same pending pairing session, with its original expiry and a fresh `claimSecret`. If no
machine has claimed yet, that re-shown command works and any earlier copy can no longer be
approved. If a machine already claimed with the earlier secret, its claim no longer
verifies and approval stays blocked: the person cancels the pairing in the dialog, or
waits for it to expire, and then creates a new command. The desktop app keeps the secret
in its main process, so only quitting the app loses it; a web or mobile page loses it on
reload. This is a known limitation, not a guarantee that a reload always needs a new command.

## What the approval shows

In order of trust:

1. **Claim verified.** The MAC proves the claimed material came from someone holding
   this command. This defends against a server that substitutes its own machine.
   Approval stays blocked without it.
2. **Machine fingerprint.** The `machine-summary/v2` digest that the terminal also
   prints, for an optional visual comparison.
3. **Approximate location**, such as "Frankfurt, Hesse, Germany", from the IP address
   of the claiming request.
4. **Hostname and OS reported by the machine**, labelled _reported by the machine,
   unverified_.
5. **Elapsed time** since the command was created, and a warning: "Approve only a
   machine you just set up. Lody never asks you to send this command to anyone."

**Location.** The backend derives location only at claim time. The private ingress
Worker reads the edge's own metadata for the claiming connection (city, region,
country) and forwards those fields, signed, to the pairing backend. No third-party
lookup service is used. The raw IP is never stored, written to pairing records,
returned to clients or shown. Only the coarse fields are retained, on the pairing
session, and completion, cancellation, conflict or expiry clears them, as the
[remote pairing note](../../.agents/notes/implemented/feature/2026-10-27-e2ee-remote-machine-pairing.md#location)
already requires. Today's fields are city and country; region is new. The location is
labelled approximate, and any field may be unknown. It describes the network the
claim came from. A VPN, proxy, Tor, corporate egress or carrier-grade NAT can place it
far from the server, and a cloud server often appears in its provider's region or
headquarters.

**Hostname and OS.** The machine sends them beside the claim. They are not covered by
claim MAC v1, so they are untrusted twice over: the machine chooses them and the relay
could alter them. The backend bounds them (at most 64 characters each, control
characters removed) and clears them with the location. They only help a person
recognize their own machine; they never decide anything.

When the machine reports a step, the dialog follows it through _waiting for the
machine_, _verify and approve_, _waiting for key_ and _running_. This mirrors the
ordinary dialog's pending, claimed and registered states.

## When the generating device is not online

| Moment                                   | Behaviour                                                                                                                                                                                                                                                  |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before the claim                         | The installer and claim still run. The session waits until approval or expiry, then the terminal says to create a new command.                                                                                                                             |
| The app reloads or quits before approval | The in-memory `claimSecret` is lost. A claim already made with it cannot be verified and approval fails closed; the person cancels or waits for expiry, then creates a new command (see above).                                                            |
| After approval, before key delivery      | The machine is admitted, so its managed daemon starts and keeps waiting for the key with bounded retries; the wait never stops the service. Any approved desktop holding the current key delivers it on its next refresh. The app shows _waiting for key_. |
| After key installation                   | The machine runs alone. Later restarts need no personal device. Execution freshness follows the [outage Spec](execution-freshness-outage.md).                                                                                                              |

## Several encrypted workspaces on one machine

The daemon's lease allows one Host per OS user, and that stays. One managed daemon
serves every encrypted workspace this machine was paired into.

**Today.** `lody start --paired-workspace` builds one machine-scoped cloud port
around one device credential and one workspace. Its access snapshot must list exactly
that workspace, and Fleet keeps single-workspace state for it: the rejected-access
settlement, the paired-removal handle and the remote bridge's one-scope check. Each
paired workspace already has its own identity directory, device keys, device
credential and activation marker, so the crypto side is per workspace.

**Design.**

- `daemon-service.json` lists `account/workspace` references, as
  [#4191](https://github.com/LodyAI/Lody/pull/4191) already records. Pairing appends
  to the list; erasing a removed workspace deletes its entry.
- The daemon accepts one `--paired-workspace` per listed reference. Lody under one OS
  user has exactly one owner, so all references share that owner's account. Pairing a
  workspace of another account into the same OS user is refused with an explanation.
  Different OS users on the same machine are supported: each runs its own Lody, with
  its own managed daemon and owner.
- A composite machine port holds one binding per workspace, each with its own
  credential, access subscription, entitlement and encrypted calls, routed by
  workspace ID. Its machine scope becomes a set.
- Failure stays per workspace. A revoked device or a removed member parks or erases
  only that workspace, through the existing per-workspace paths, and never triggers
  the process-wide fatal-auth shutdown that a single-workspace daemon uses today. One
  workspace's outage never blocks the others.
- Pairing another workspace while the daemon runs adds it without stopping running
  work. The pairing command asks the daemon over the same-user local control socket.
  Until that exists, it says to run `lody daemon restart`.
- An OS user's daemon runs either signed in to an account or as the paired set,
  never both. An account-signed-in daemon does not take over paired workspaces, even
  of the same account.

## Threat model

| Threat                                                                                                             | What stops it                                                                                                                                                                                                  | What remains                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Leaked command (shell history, screenshot, CI log)                                                                 | Single use, a signed 30-minute lifetime, explicit approval, and the location display. If the attacker and the real server both claim before the approval, the session ends in conflict and nobody is admitted. | A person who approves a machine without looking admits it. The MAC cannot help here, because a leak gives the attacker the secret too. The longer lifetime widens this window. |
| Same-host users reading process arguments during installation                                                      | Installation is short-lived and the payload is single use.                                                                                                                                                     | `sh -s -- --e2ee-offer` arguments are visible in the process list while it runs. This is the same exposure `--auth` has today.                                                 |
| Phishing toward the approver ("send me the command and I'll set the server up")                                    | Approval needs the generating session and a click; the page shows the location.                                                                                                                                | Social engineering of a willing approver. Spoofed hostnames are possible, which is why they are labelled unverified.                                                           |
| Phishing toward the server owner (an attacker's one-liner pairs the victim's server into the attacker's workspace) | Required: before claiming, the terminal names the account and workspace the server will join. The service runs as the invoking OS user.                                                                        | Running a stranger's `curl \| sh` already grants code execution. Pairing adds persistent agent execution for the attacker, so the terminal output must be unambiguous.         |
| Malicious or compromised service substituting a machine                                                            | The offer is device-signed, the claim is MAC-verified with a secret the service never sees, both sides compute the summary independently, and admission is a signed ledger record.                             | Availability, and the unverified display fields: the service can refuse, delay, or alter the hostname, OS or location.                                                         |
| Replay of an old command or claim                                                                                  | `pairingSessionId` is reserved once, `expiresAt` is signed and enforced, terminal receipts retire sessions, admission is idempotent, and reused keys are rejected (formats-v1 §3.3).                           | None known beyond the leak window.                                                                                                                                             |
| Cloned VM images                                                                                                   | A command baked into an image or cloud-init pairs at most one instance; if several claim before the approval, none is admitted.                                                                                | Cloning an already paired disk duplicates its identity and credential. Detecting that is a non-goal; re-pair each clone and revoke the shared identity.                        |

## Composition with existing contracts

- **Machine pairing v2.** The payload and anchor rule of formats-v1 §16.1 are
  unchanged. The machine retains the first command's anchor and replays from that
  checkpoint to its own admission ([checkpoint joins](snapshot-join.md)).
  Revoked-identity re-pairing follows the remote pairing note.
- **Machine sharing.** A new machine is private to its member by default.
  Only its owner shares it, through a signed policy ([machine sharing](machine-sharing.md)),
  separately in each workspace. The one-liner grants nothing beyond the member's own use.
- **Cloud machines.** Platform-hosted cloud machines keep their own registry
  (formats-v1 §4.8, tags 14–16). This flow admits a user-hosted `kind = 1` device.
- **Managed installation.** Pairing credentials stay out of URLs and service
  definitions, and the upgrade contract preserves identity, pairing and options
  ([upgrade contract](../daemon-upgrade-installation.md)).

## Rejected alternatives and non-goals

- **A command that joins without approval (command-as-key)**, for example a
  pre-signed admission or Tailnet Lock-style pre-signed keys. A leaked command
  would become a standing capability to receive the workspace key, and key
  exposure cannot be undone.
- **Mint the command on the server.** The service would then choose the approver's pins.
- **Persist the approval secret.** Losing a pending claim on reload is accepted instead.
- **Show or store the raw IP.** The approximate location is enough to recognize a machine.
- **Non-goal: detecting cloned identities**, such as warning when one device credential
  is used from two places at once.
- **Non-goal: one daemon for several owners.** A daemon never serves paired workspaces
  of different accounts; another owner uses another OS user.
- **Non-goal: merging paired workspaces into an account-signed-in daemon**, even when
  both belong to the same account.

Prior art:

- Tailscale [Tailnet Lock](https://tailscale.com/kb/1226/tailnet-lock): a trusted node
  signs each new node. This flow uses the same trusted-approver principle.
- GitHub [just-in-time runner configuration](https://docs.github.com/en/rest/actions/self-hosted-runners):
  single-use, short-lived registration. This flow adopts the single use and bounded lifetime.
- Happy's QR pairing: prior research for this design found its pairing requests had no
  expiry. Here every command expires.

## Owner decisions

Answers given on 2026-12-11 to this draft's review questions:

1. The command lifetime is 30 minutes (the signed `expiresAt` value only).
2. `claimSecret` is never persisted; an app reload means creating a new command.
3. After approval, the machine starts the managed service and waits for the key; the
   app shows _waiting for key_.
4. The approval shows the machine-reported hostname and OS, marked unverified, and an
   approximate city, region and country from the claiming request's IP. The raw IP is
   never stored or shown.
5. One machine serves several encrypted workspaces at once.
6. Detecting cloned identities is a non-goal.
7. Lody under one OS user has exactly one owner: its managed daemon never serves paired
   workspaces of different accounts. Different OS users on the same machine may each
   run their own Lody with a different owner, and that is supported.
8. An account-signed-in daemon never merges or takes over paired encrypted workspaces,
   even of the same account.

Further decisions on 2026-12-12, during implementation:

9. The installer replaces a running Lody only on explicit consent, or with `--replace`
   when non-interactive; afterwards the OS user serves only the paired workspace.
   `lody machine pair` alone never switches while a Lody runs (see
   [Installer behaviour](#installer-behaviour)).
10. Key wait: the terminal waits at most 30 seconds, then the managed daemon keeps
    waiting. Its activation rounds last at most 2 minutes, back off from 1 second to
    5 minutes, and never give up. A permanent activation failure shows in the daemon log
    and `lody daemon status`; reporting it to the app is a follow-up.
11. The new approval details (region, hostname, OS) are returned only to a caller that
    asks with `includeDetails: true`, so released clients never see them. There is no
    new status version.
12. The approval shows the time since the command was created, computed from the
    approving device's own signed `expiresAt`, together with the warning text.
13. Before claiming, the terminal names the account email and workspace through a
    `describe` call authorized by the command's one-time token. The names are not
    signed and are labelled as reported by the Lody server. If they cannot be confirmed,
    it prints the IDs with a warning. In both cases it continues without a prompt.

No questions remain open.

## Delivery

Non-normative order:

1. The managed service and the list-shaped mode record (#4191).
2. The installer flag and the 30-minute lifetime.
3. Starting the service at admission, with the daemon finishing activation in the
   background.
4. Hostname, OS and region in the claim and approval UI.
5. Several paired workspaces per daemon.

Current state of the code:

- Steps 1 to 3 are implemented.
- Step 4 is partial. The relay supports region, hostname and OS, and the terminal shows
  the region. The approval page shows the machine ID, city and country, how the machine
  protects its keys, the summary and the time left. The rest of
  [What the approval shows](#what-the-approval-shows) is planned.
- Step 5 is not implemented. Pairing replaces the recorded workspace instead of adding to
  the list, and the daemon refuses to start with more than one.
- Decision 13 is implemented. The names appear before the claim and again with the pairing
  summary.

## Evidence

- **Intended behaviour.** This draft.
- **Inspected implementation:**
  - offer signing, in-memory `claimSecret`, the 30-minute `expiresAt` and MAC
    gating, and the approving device's own key round right after admission:
    `packages/e2ee-client/src/remote-machine.ts`;
  - payload and claim MAC v1 (`lody-e2ee/remote-machine-claim-mac/v1\0`):
    `packages/shared/src/e2ee-remote-pairing.ts`, introduced in #3986, including the
    status `location` fields (country and city);
  - CLI claim, the 30-second foreground key wait (`FOREGROUND_KEY_WAIT_MS`) and the
    account and workspace lookup before claiming: `apps/cli/src/lib/e2ee/remote-pairing.ts`;
    showing them, and the managed service start after pairing:
    `apps/cli/src/commands/machine-pair.ts`;
  - single-workspace machine port and Fleet scope: `createCloudE2eeMachinePort` in
    `apps/cli/src/lib/cloud-cli-port.ts`, `e2eeMachineScope` in
    `apps/cli/src/lib/lody-fleet.ts` and `apps/cli/src/lib/remote-bridge.ts`;
  - installer flags: `apps/cli/install.sh` and `apps/cli/install.ps1`;
  - ordinary command builder: `packages/components/src/lib/daemon-installation.ts`.
- **Executed validation.** None for the one-line flow. Its managed-service step and
  list-shaped record are tested in #4191.
