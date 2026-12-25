# Team isolation inside an Org through independent key domains

Status: proposed
Translation: current
Language: [中文](2026-12-25-e2ee-team-isolation.zh.md)

## Abstract

An encrypted Org has a single set of content keys, so every member can decrypt every Org
conversation and Lody cannot promise cryptographic isolation between teams. The Org Owner can
always manage every team and reads one only after openly joining it. This proposal
makes each team an independent key domain with its own genesis identifier, random keys and
signed log, reusing the existing content, envelope and policy formats. The Org ledger stays
unchanged, so released clients do not halt on an unknown capability. The main cost is closing every path that copies content elsewhere. For
availability, a computer holding team content can still run conversations from outside the team, so
people who can run tasks on it are outside the promise. A throwaway test confirmed domain separation in the TypeScript crypto layer;
the team log, server, Rust and multi-client flows are neither implemented nor verified.

## Problem

The Org ledger halts the whole workspace on an unknown capability, by design. Recording teams
there would stop every client and machine that has not been upgraded. GA must also promise
team isolation, and content already encrypted under Org keys cannot be made private later.

## Proposal

The [Spec draft](../../../../specs/e2ee/team-isolation.md) holds the intent and guarantees.
This note records only the reasons it does not explain.

- **Why the formats can be reused.** Content frames, envelopes, history packets and
  machine-sharing policies all take a 32-byte genesis identifier as input. With a team's
  identifier, ciphertext and envelopes of the two domains are not interchangeable. Current code checks the
  genesis or view against the Org ledger in several places, including content sealing, streams,
  envelope authorization, history recovery and sharing policies; these gates must also accept a
  verified team view.
- **Why the team log lists no devices.** When only the Org ledger decides whether a device is
  active, devices need no per-team approval, and an older client removing an Org member takes
  effect for teams at once. A device added in the Org ledger belongs to the signer's own
  membership, so an Admin cannot obtain team keys by registering a device under someone else.
- **Why a separate storage scope.** The server can refuse both reads and writes from outside a team
  by team membership, without changing the scope of existing credentials.
- **Why replacing the machine key is only optional.** Someone who could run an agent may already hold
  the machine key, and only replacing it and rotating the team stops
  further use. Each replacement needs a signature from the owner's personal device, uses part of the
  member's lifetime device quota and requires attaching the machine to its teams again, so it is not
  required.
- **Why someone leaving cannot rotate.** Whoever generates a key knows it. The Org ledger likewise
  refuses a record that revokes its own signer and rotates.
- **Why a computer may serve people inside and outside a team.** An agent under the same system
  account can read machine keys and local content, so this weakens isolation. Forbidding it would stop
  existing sharing as soon as a member joins a team, or require another computer or system account.
  The owner put availability first; the consequence is stated when sharing instead.
- **Why the Owner's management rights come from the Org ledger.** Older clients can also transfer
  ownership but will not write team logs. Following the ledger's current Owner makes management
  rights move for every team at once. Eligibility to read goes into the team log instead, so that it
  leaves a record members can see.
- **Why keys are reserved for the Owner.** With management rights alone, an Owner who joins after
  every team device is lost could not read old content. A reserved copy solves that; the cost is
  that "reads only after joining" depends on the server withholding it, not on cryptography.

## Alternatives

| Alternative                                                                                                                                                                        | Why it was not chosen                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add team records to the Org ledger                                                                                                                                                 | Requires a new capability; clients not upgraded would halt the whole workspace                                                                          |
| Give each team a complete Org ledger                                                                                                                                               | Needs no new format, but every device needs approval in every team, and recovery devices one per team                                                   |
| Reuse private conversations                                                                                                                                                        | Only the initiator and one machine can write, so a team cannot collaborate                                                                              |
| Forbid computers holding team content from running outside conversations, require a separate system account on Windows and Linux, and force machine-key replacement after removals | Stronger isolation, but it interrupts normal sharing; declined by the owner on 2026-12-25 in favor of availability                                      |
| Owner reads every team by default                                                                                                                                                  | Members do not know the Owner looked; one compromised Owner device could expose every team; the Owner's computer would hold all team content by default |
| Owner takes over openly, with no reserved key copy                                                                                                                                 | Old content depends on an online team device delivering keys and is lost if every such device is gone                                                   |
| Build an OS-level sandbox first, then allow outsiders                                                                                                                              | Current execution isolation does not restrict files or network; it would delay GA                                                                       |

## What comparable products do

Public documentation read on 2026-12-25 shows that organization owners usually always hold
management rights, while reading by default is the minority:

- [Keybase](https://keybase.io/blog/introducing-keybase-teams) parent-team admins manage subteams
  without reading them; [adding themselves](https://book.keybase.io/teams) is announced to members.
  They already hold the keys, and the server refuses to send the content.
- [1Password](https://support.1password.com/create-share-vaults-teams/) vault management excludes
  viewing. Its recovery group can
  [cryptographically open every vault](https://agilebits.github.io/security-design/restore.html);
  the server restricts it.
- [Bitwarden](https://bitwarden.com/resources/resource-collections-management-settings/) makes it an Owner-controlled
  setting, off for new organizations, though Owners
  [can still export everything](https://bitwarden.com/help/shared-folder-settings/).
- [Linear](https://linear.app/docs/private-teams) Enterprise owners must join a private team to read it.
- Exceptions: [GitHub](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization)
  organization owners have admin access to every repository, and
  [Proton](https://proton.me/support/private-users) admins can enter member accounts by default.

[Microsoft Entra](https://learn.microsoft.com/en-us/entra/identity/role-based-access-control/best-practices)
advises removing standing administrator privilege, but addresses privileged accounts in general, not
team content. No public case was found of a compromised collaboration-product owner exposing
restricted teams through default read access.

## Verification

A throwaway test (not committed) used the existing TypeScript crypto code to confirm that: a
team content frame does not open with an Org key or the Org genesis; after rotation the old key
cannot open new content and the new key recovers the old one; team and Org envelopes are not
interchangeable; the Org record parser rejects team records; the machine-sharing policy codec
accepts a team genesis; and the current sealing entry point refuses team content.

Not verified: Rust was only read; the team log bytes, the server, the separate storage scope,
the computer sharing scope, how an older client handles a team link, and every bypass path.

## Open questions

See the Spec's open questions.
