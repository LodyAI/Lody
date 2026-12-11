# One-line install and pairing for encrypted-workspace machines

Status: draft
Translation: current

[中文](one-line-machine-install.zh.md)

## Scenario

A member adds a server to an encrypted workspace. Today this takes three separate
steps:

1. Install Lody.
2. Run `lody machine pair --offer …` within the command's 10 minutes.
3. Approve the machine in the app, after which an approved desktop delivers the workspace key.

Even then the server keeps serving only while that terminal stays open.

Ordinary workspaces already use one line:
`curl -fsSL '<artifacts>/install.sh' | sh -s -- --auth 'lody_pair_…'`. Its one-time
token installs the managed service, and the Connect machine dialog follows it live.
This Spec defines the encrypted equivalent. It follows the owner-approved direction
(option A): one command installs and pairs; after one approval the server runs as the
managed background service; the device that generated the command is the approver and
delivers the workspace key. A command that joins without any approval is out of scope.

## Decision

1. **The command carries the existing pairing payload, unchanged.** The installer
   receives the same base64url payload that `lody machine pair --offer` accepts today:
   the signed `RemoteMachineOffer` v2 ([formats-v1 §16.1](formats-v1.md#161-remote-machine-pairing-command-remotemachineoffer-version-2))
   plus the out-of-band `claimSecret` of the claim MAC v1 (see [Evidence](#evidence)).
   This introduces no new ledger record, evidence or offer version.
2. **The installer gains one flag.** `install.sh --e2ee-offer '<payload>'`
   (PowerShell `-E2eeOffer`) installs the fixed service entry without account sign-in,
   then runs that entry's `machine pair --offer`. The flag excludes `--auth` and
   `--no-start`.
3. **Pairing ends as the managed service.** After the key is installed, the machine
   records the paired workspace and registers login/boot autostart. It then starts the
   daemon detached, in the mode that `lody daemon start` and boot launches reopen. This
   is implemented separately, in [#4191](https://github.com/LodyAI/Lody/pull/4191).
4. **The generating device approves and delivers the key** in the dialog that showed
   the command. Approval stays an explicit click.

```mermaid
sequenceDiagram
  participant D as Generating device (approver)
  participant S as Lody service (relay)
  participant M as New server
  D->>D: sign offer v2, create claimSecret (memory only)
  D->>S: begin(offer)  — claimSecret never sent
  D-->>M: person copies the one-line command
  M->>M: install.sh installs fixed service entry
  M->>S: claim(material, claimMac)
  S->>D: status claimed + material + claimMac
  D->>D: verify offer-pinned MAC; show machine details
  D->>S: approve: ledger tag 4 (machine device of this member)
  D->>S: key round: current epoch key sealed to M
  M->>S: fetch ledger suffix from offer checkpoint, receive key
  M->>M: record mode, autostart, start managed daemon
```

## What the command carries

| Part                                                                                                                                   | Source                                      | Secret?                               | Bound by                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Installer URL and `--channel`                                                                                                          | Public artifact service                     | No                                    | HTTPS and the installer's SHA-256 checks ([upgrade contract](../daemon-upgrade-installation.md)) |
| Offer v2: account, workspace, genesis hash, membership, approver `deviceId` and P-384 key, checkpoint, session, endpoints, `expiresAt` | Generating device                           | No                                    | The approver's device signature (formats-v1 §16.1)                                               |
| Offer `token` (32 B)                                                                                                                   | Generating device; also uploaded by `begin` | Bearer for this session's relay calls | Server reservation of `pairingSessionId`                                                         |
| `claimSecret` (32 B)                                                                                                                   | Generating device, kept in memory           | Yes; the server never sees it         | HMAC over the machine's material                                                                 |

The command contains no workspace key, device key or account credential. Its lifetime
is the offer's signed `expiresAt`, which the server also enforces (today 10 minutes).
It is single use: the first machine to claim the session reserves it. Any other machine
then gets `e2ee_pairing_claimed_by_another_machine`, and an expired or cancelled
session ends with a terminal receipt. Machine keys are generated on the server and
never leave its custody.

## Installer behaviour

- The installer refuses `--e2ee-offer` combined with `--auth` or `--no-start`. It
  validates and passes the payload only to the installed entry's `machine pair`.
- It never writes the payload to a URL, a service definition, a log or the
  `daemon-service.json` mode record. The record holds only `account/workspace`.
- It reuses the existing installer contract: verified capsule, fixed entry, an
  occupied Host stopped only with consent or `--replace`, and command shim.
  Account sign-in is skipped because encrypted pairing uses its own device-scoped
  credential (see the [remote pairing note](../../.agents/notes/proposed/feature/2026-10-27-e2ee-remote-machine-pairing.md#service-access-and-running)).
- Terminal output keeps today's pairing steps (summary, estimated location, waiting
  states). It ends either with "running in the background", or with the exact
  retry command and no service started.

## The generating device is the approver

The offer pins `approverDeviceId`, membership and checkpoint, and the machine verifies
the offer's signature before any network step. Only the generating app session holds
`claimSecret`, so only it can see a verified claim and approve it. A guest or
non-personal device cannot generate the command. Approval appends the ordinary tag 4
admission of a `kind = 1` machine device of the approver's own membership
(formats-v1 §5.3). The same device then runs the key round that seals the current
epoch key to the machine. Any other approved desktop that holds the key resumes
an interrupted delivery on its next ledger refresh.

## What the approval shows

In order of trust:

1. **Claim verified.** The MAC proves the claimed material came from someone holding
   this command. This defends against a server that substitutes its own machine.
   Approval stays blocked without it.
2. **Machine fingerprint.** The `machine-summary/v2` digest that the terminal also
   prints, for an optional visual comparison.
3. **Estimated location.** Country and city from the edge, marked as estimated, as the
   current location rules require: the service stores no raw IP.
4. **Machine-reported hostname and OS**, if added: labelled as unverified, display only.
5. **Elapsed time** since the command was created, and a warning: "Approve only a
   machine you just set up. Lody never asks you to send this command to anyone."

When the machine reports a step, the dialog then follows it through _waiting for the
machine_, _verify and approve_, _delivering key_ and _running_. This mirrors the
ordinary dialog's pending, claimed and registered states.

## When the generating device is not online

| Moment                                   | Behaviour                                                                                                                                                                                                                                    |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before the claim                         | The installer and claim still run. The session waits until approval or expiry, then the terminal says to create a new command.                                                                                                               |
| The app reloads or quits before approval | The in-memory `claimSecret` is lost, so the claim cannot be verified and approval fails closed. The person creates a new command.                                                                                                            |
| After approval, before key delivery      | The machine is admitted. Any approved desktop holding the current key delivers it on refresh. The machine waits a bounded time; today it then exits non-zero. Re-running the same command resumes, because admission is never claimed twice. |
| After key installation                   | The machine runs alone. Later restarts need no personal device. Execution freshness follows the [outage Spec](execution-freshness-outage.md).                                                                                                |

## Threat model

| Threat                                                                                                             | What stops it                                                                                                                                                                        | What remains                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Leaked command (shell history, screenshot, CI log)                                                                 | Single use, short signed lifetime, explicit approval, and location display. If the attacker claims first, the real server fails visibly with "claimed by another machine".           | A person who approves a machine without looking admits it. The MAC cannot help here, because a leak gives the attacker the secret too.                                                                             |
| Same-host users reading process arguments during installation                                                      | Installation is short-lived and the payload is single use.                                                                                                                           | `sh -s -- --e2ee-offer` arguments are visible in the process list while it runs. This is the same exposure `--auth` has today.                                                                                     |
| Phishing toward the approver ("send me the command and I'll set the server up")                                    | Approval needs the generating session and a click; the warning text; location display.                                                                                               | Social engineering of a willing approver.                                                                                                                                                                          |
| Phishing toward the server owner (an attacker's one-liner pairs the victim's server into the attacker's workspace) | Required: before claiming, the terminal names the account and workspace the server will join. Today it prints only the workspace ID. The service runs as the invoking OS user.       | Running a stranger's `curl \| sh` already grants code execution. Pairing adds persistent agent execution for the attacker, so the terminal output must be unambiguous.                                             |
| Malicious or compromised service substituting a machine                                                            | The offer is device-signed, the claim is MAC-verified with a secret the service never sees, both sides compute the summary independently, and admission is a signed ledger record.   | Availability only: the service can refuse or delay.                                                                                                                                                                |
| Replay of an old command or claim                                                                                  | `pairingSessionId` is reserved once, `expiresAt` is signed and enforced, terminal receipts retire sessions, admission is idempotent, and reused keys are rejected (formats-v1 §3.3). | None known beyond the leak window.                                                                                                                                                                                 |
| Cloned VM images                                                                                                   | A command baked into an image or cloud-init pairs at most one instance; the others fail visibly.                                                                                     | Cloning an already paired disk duplicates its file-custody identity and credential, and the ledger cannot tell the copies apart. Re-pair each clone and revoke the shared identity. Detection is an open question. |

## Composition with existing contracts

- **Machine pairing v2.** The payload and anchor rule of formats-v1 §16.1 are
  unchanged. The machine retains the first command's anchor and replays from that
  checkpoint to its own admission ([checkpoint joins](snapshot-join.md)).
  Revoked-identity re-pairing follows the remote pairing note.
- **Machine sharing.** A new machine is private to its member by default.
  Only its owner shares it, through a signed policy ([machine sharing](machine-sharing.md)).
  The one-liner grants nothing beyond the member's own use.
- **Cloud machines.** Platform-hosted cloud machines keep their own registry
  (formats-v1 §4.8, tags 14–16). This flow admits a user-hosted `kind = 1` device.
- **Managed installation.** Pairing credentials stay out of URLs and service
  definitions, and the upgrade contract preserves identity, pairing and options
  ([upgrade contract](../daemon-upgrade-installation.md)).

## Rejected alternatives

- **A command that joins without approval (command-as-key)**, for example a
  pre-signed admission or Tailnet Lock-style pre-signed keys. A leaked command
  would become a standing capability to receive the workspace key, and key
  exposure cannot be undone.
- **Mint the command on the server.** The service would then choose the approver's pins.
- **Persist the approval secret indefinitely.** An unbounded secret repeats the
  missing-expiry problem observed in other QR pairing designs.

Prior art:

- Tailscale [Tailnet Lock](https://tailscale.com/kb/1226/tailnet-lock): a trusted node
  signs each new node. This flow uses the same trusted-approver principle.
- GitHub [just-in-time runner configuration](https://docs.github.com/en/rest/actions/self-hosted-runners):
  single-use, short-lived registration. This flow adopts the single use and bounded lifetime.
- Happy's QR pairing: prior research for this design found its pairing requests had no
  expiry. Here every command expires.

## Open questions for the owner

1. **Lifetime.** Raise the command from 10 to 30 minutes so a slow download and
   install still finishes, matching the ordinary token? This changes only the signed
   `expiresAt` value, not the format.
2. **Generating device restart.** Keep `claimSecret` in memory only (a reload forces
   a new command), or persist it in the device's protected custody until expiry?
3. **Waiting for the key.** After admission, should the machine install and start the
   service while the key is still in transit, and let it wait in the background?
   Today it exits non-zero after a bounded wait.
4. **Machine-reported details.** Add the hostname and OS to the claim as unverified
   display fields (a cloud-api DTO addition), and should the approval ever show a raw IP?
5. **Second encrypted workspace on one server.** One Host per OS user means pairing
   another workspace switches the service. Is that acceptable, or should a service
   serve several paired workspaces?
6. **Cloned identities.** Should the service flag one device credential used from two
   places at once?

## Evidence

- **Intended behaviour.** This draft.
- **Inspected implementation:**
  - offer signing, in-memory `claimSecret`, the 10-minute `expiresAt` and MAC gating:
    `packages/e2ee-client/src/remote-machine.ts`;
  - payload and claim MAC v1 (`lody-e2ee/remote-machine-claim-mac/v1\0`):
    `packages/shared/src/e2ee-remote-pairing.ts`, introduced in #3986;
  - CLI claim and waits: `apps/cli/src/lib/e2ee/remote-pairing.ts` and
    `apps/cli/src/commands/machine-pair.ts`;
  - installer flags: `apps/cli/install.sh` and `apps/cli/install.ps1`;
  - ordinary command builder: `packages/components/src/lib/daemon-installation.ts`.
- **Recorded gap.** formats-v1 §16.1 does not yet describe `claimSecret` or the
  claim MAC, although both ship.
- **Executed validation.** None for the one-line flow. Its managed-service step is
  tested in #4191.
