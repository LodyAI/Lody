# Team isolation inside an encrypted Org

Status: draft
Translation: current

[中文](team-isolation.zh.md)

## Scenario

An encrypted Org contains teams A and B. Org members outside team A cannot read team A's
conversations cryptographically; the content is not merely hidden in the interface.

The exact promise: an Org member who has never been in a team and has never been the Org Owner
cannot read that team's conversation titles, messages, attachments, file contents or machine
traffic, even when holding every Org key and all server ciphertext. A former team member or former
Owner cannot read content created after they lost eligibility and the team rotated. Exceptions are
listed under [Outside the promise](#outside-the-promise).

Encrypted workspaces must be able to make this promise at GA, without stopping any existing
workspace or released client. Once this Spec is approved, these approved documents must be revised
with it, and until then they prevail: the [whitepaper](whitepaper.md) §1.2 (no Team layer; one
genesis per workspace), the [permission ledger](permission-ledger.zh.md) (no Team layer), [machine
sharing](machine-sharing.md) (scope confirmation) and the [format specification](formats-v1.md)
(team formats).

## Each team is its own key domain

- Every team has its own genesis identifier, random keys and signed log. Team keys are neither
  derived from Org keys nor mixed with them.
- The Org ledger gains no record type and declares no new capability. A team's content frames, key
  envelopes, rotation history packets and team-scoped sharing policies keep the existing byte
  formats and carry the team's genesis identifier. Execution intents and recovery packages stay
  bound to the Org, unchanged; the intents of conversation inputs and permission responses name the
  team through the conversation ID. The only new formats are the team log and the team conversation
  ID.
- The team log records only members and roles, attached machines and rotations. Device public keys,
  active status and who the Owner is always come from the Org ledger.
- A client that meets an unknown team record stops only that team. The Org and other teams keep
  working.
- Team content uses a separate storage scope and conversation catalog. Access credentials are issued
  only to current team members.

## Who can read and who can manage

A device receives a team key only if it is active in the current Org ledger, its member is in the
current team log, and it is a personal device, a recovery device, or a machine its owner explicitly
attached to that team. A personal device signs a request for keys only after confirming that its
computer's sharing scope allows them; delivery, rotation and the Owner's reserved copies include,
among personal devices, only those with a valid request. A member's new personal device needs no
further team approval, but receives the key only when a team device holding it is online.

- Only the Org Owner and Admins can create a team; the creator is its first team admin. Team admins
  manage members and rotation.
- Org Admins gain no team access from their Org role; a team admin or the Owner must add them to a
  team before they can read it.
- Team roles are admin, member and read-only. Write permission is the lower of the Org role and the
  team role. An Org Guest is always read-only and cannot be a team admin.
- Removing a member rotates the key in the same record; a remaining admin generates the new key.
- When a rotation follows someone losing access, the new key is not sent to any machine that person
  could run tasks on until the machine has a new key and is attached again. The same applies when an
  older client did the removal.
- A member who leaves only records the departure and generates no key, because they would know it. A
  remaining admin then rotates. Before the last admin leaves, they must appoint another admin or the
  Owner must join and take over.
- After a member is removed from the Org, or a member's personal device, machine or recovery device
  is revoked, the server stops issuing credentials, clients stop delivering keys, and every affected
  team is prompted to rotate. Revoking a device of an Owner who has not joined also requires
  rotation, because it may have a reserved copy. This also applies when an older client did the
  removal or revocation.
- If no device holds a valid key after a rotation, an admin, or the Owner after joining, can abandon
  that epoch and start a new one linked to the latest epoch whose key they still hold. Only when
  every older key is lost as well does the new epoch start without history. People who join later
  may be unable to read content of a skipped epoch.

### Org Owner

- **Can always manage.** Without joining, the Owner sees every team and its members, and can add or
  remove members, change roles and archive a team. An archived team is read-only.
- **Reads only after joining.** The Owner signs with their own personal device to add themselves as
  a team admin; nobody needs to approve. The record is permanent and every team member is notified.
  Until then the server does not hand the Owner that team's keys or content. Team admins cannot
  remove the Owner; the Owner can leave under the rule above.
- **Reserved key copies.** When a team is created or rotated, or the Owner's devices change, a team
  device encrypts the key for each of the Owner's personal and recovery devices. The server stores
  these copies and releases them only after the Owner joins, so old content can usually be recovered
  even when every team device is lost. Cryptography cannot force a team device to upload a valid
  copy; the server tells the Owner and team admins when one is missing. If only the recovery
  device's copy remains, the Owner must open the recovery vault again after joining.
- **Removing a member without joining does not rotate.** Rotation needs the current key, so this
  only stops that person's access and key delivery and prompts a team admin to rotate. If no team
  admin is available, the Owner must join first.
- **Transfer.** The new Owner can manage at once, team devices encrypt new copies for them, and
  every team is prompted to rotate. The server immediately stops releasing the previous Owner's
  copies and deletes them. The previous Owner stays in teams they had joined and is asked whether to
  leave. If a team has no usable device left, the previous Owner must join it before the transfer,
  or its old content may be unrecoverable; older clients do not show this prompt.
- The interface states that the Owner can join and read when a team is created and where its members
  are listed.

## Sharing a computer requires confirming its scope

An agent can read the files of the system account it runs under, including machine keys and local
content. Anyone who can run an agent on a computer can therefore read all team content on it.
"Computer" here means the desktop app and background service under one system account; they share
one scope.

When sharing a computer, its owner must choose and confirm one scope. A computer shared before the
upgrade counts as "Whole Org". The Org Owner counts as a team member in the table only after
joining. On Windows and Linux the last two scopes are also subject to the account rule below the
table:

| Scope             | What others can run                                                  | Team content it may hold |
| ----------------- | -------------------------------------------------------------------- | ------------------------ |
| Only me (default) | Nothing                                                              | Any team the owner is in |
| One team          | That team's members who can write, only in that team's conversations | Only that team           |
| Whole Org         | Org members, under the [machine sharing](machine-sharing.md) rules   | None                     |

The owner can always run Org conversations on the computer, and conversations of any team whose
content the table allows there.

- **The computer refuses by itself.** The computer that runs the task checks the scope without
  relying on the interface or the server, and an Org-wide sharing policy cannot bypass it. Where a
  team's content is not allowed, the desktop app does not request its keys or content even when the
  owner is a member of that team. An owner can also set a computer only they use to hold no team
  content.
- **The confirmation states the consequence.** It names the scope, says who will be able to run
  tasks, and states that they can read files on this computer through an agent. Projects are still
  switched on one by one.
- **Conflicts are never resolved automatically.** Before opening or attaching a team on a computer
  shared with the whole Org, the owner must withdraw that sharing or choose not to open it there.
- **Narrowing the scope, or someone losing the right to run.** The computer first ends those
  people's running and queued tasks, then replaces its machine key, because they may already hold
  the old one. The owner approves the replacement from a personal device; until then the computer
  runs nobody else's tasks. The old private key must be deleted from the computer before others can
  run tasks again. To hold team content it attaches again with the new key, and that team rotates.
  Until this is done the computer fetches no team keys or content.
- **Widening the scope, or switching to another team.** Team keys, local content and Lody-created
  working directories that are no longer allowed are removed first; an attached machine leaves the
  team, which rotates. The machine key is also replaced and the old private key deleted before
  others run tasks, because old envelopes still open with it.
- **The owner losing team membership** ends this computer's sharing with that team and triggers the
  same cleanup.
- **A machine that is paired again or gets a new key must be attached to its teams again.** When an
  older client does this, the machine stops receiving team keys until its owner attaches it again.
- **Windows and Linux need a separate system account.** Secure storage on these systems does not
  guarantee protection from other programs under the same account, so an agent may obtain the
  desktop personal device's private key and impersonate the owner. Once the owner is in any team, a
  system account signed in to this workspace's desktop app can no longer run other Org members'
  tasks. This also applies to an Org Owner who has joined no team, as soon as the Org has one,
  because they can join at any time. A personal device that already shared an account this way must
  be revoked and paired again before it can request team keys or receive reserved copies; after a
  transfer the same holds for the new Owner's devices. A server running only the background service
  is unaffected.
- **Conflicting sharing stops automatically only here.** When a computer's owner is added to a team
  or becomes the Org Owner, or the Org gets its first team, sharing that breaks the previous rule
  stops at once, and they are told why and how to restore it.

## Content stays in its team

Every copy Lody produces from a team conversation stays in the same team: child conversations,
delegation, forks, quotes, files and diffs, schedules, drafts, search, daily notes and presence.
Lody's tools do not give agents in other conversations access to team conversations.

A feature that does not yet meet this rule is unavailable in team conversations. Bots, cloud
machines, shared prompts and cross-team sharing are off at GA. Existing conversations cannot be
moved into a team, because every Org member may already hold their old keys; a team can be chosen
only when creating a conversation.

## Boundary with external visitors

Letting someone outside the Org enter a single conversation through a link is a separate,
independent design. A visitor is not an Org or team member, is not written to the Org ledger or a
team log, and receives no Org or team key, only the keys of that conversation. The two designs meet
here:

- Such links cannot be created for team conversations at GA; they are cross-team sharing.
- A visitor's message runs an agent on a computer and may reach the team content on it. On a
  computer holding team content, each visitor message therefore needs approval from the computer's
  owner, or must fall within a time-limited pass that the owner issued. Both prompts state that the
  visitor may read this computer's team content through the agent. The computer itself checks this
  and runs nothing without approval. The Windows and Linux rule above does not block an approved
  visitor, but on those systems the prompt also states that the visitor may obtain the owner's
  device key and impersonate them.
- On any system a visitor may obtain the machine key, so the risk does not necessarily end with the
  pass. Expiry does not replace the machine key automatically; the interface says so and offers to
  replace it.

Under the scope rules above, only its owner runs Org conversations on a computer holding team
content, so the approver is always the computer's owner and nobody else can allow it.

## Outside the promise

- **The Org Owner.** The Owner is able to read every team. "Join first, leave a record" is enforced
  by the server and clients, not by cryptography: an Owner colluding with the server could read
  content without leaving a record. A former Owner who obtained the copies stored on the server can
  read content up to the first rotation after they stepped down.
- **Admitted external visitors.** A visitor whom the computer's owner approved, or gave a
  time-limited pass, may read that computer's team content through an agent or obtain keys on it,
  with effects that can outlast the pass.
- **A team member's own agent.** When a member runs another conversation on the same computer, the
  agent can still read local team files and may write them into that conversation.
- **Compromised endpoints.** This includes anyone who already obtained a member's personal device
  private key, until that device is revoked and the team rotates, and programs or access left on a
  computer by people who ran tasks there earlier. Replacing the machine key stops the old one from
  receiving new team keys but does not remove such programs, and Lody cannot find copies an agent
  wrote elsewhere.
- **Before rotation.** Content a removed person already read or cached cannot be recalled. Until
  rotation, new content is protected from them only by the server refusing access.
- **A server that withholds or colludes.** As in the existing design, clients trust the server to
  provide the latest records, and withholding a revocation delays its effect. The team log adds one
  risk: each record's authority is judged at the Org ledger position it cites, so a removed team
  admin colluding with the server could cite an old position and keep adding members. The server
  must reject records that do not cite the latest position, and a client that knows a signer is no
  longer valid does not deliver keys on their newly appearing records.
- **Metadata.** The server sees which teams exist, who is in them, and traffic size and timing.
  Notifications are not yet end-to-end encrypted; see the [whitepaper](whitepaper.md) §1.3 for the
  rest. Team names are visible to every Org member.
- **Older programs.** An older command-line program running separately under the same system
  account, or a desktop app that has not been upgraded or was downgraded, does not know team scopes
  or the rules above. People who can run tasks there may obtain the owner's device key. Clients try
  to detect it and warn, without a guarantee of finding every case.

## Decisions and open questions

Owner decisions of 2026-12-25: Org members outside a team cannot run agents on a computer holding
its content; only the Owner and Admins create teams; external visitors are designed separately, and
their messages on a computer holding team content need approval or a time-limited pass; features
without isolation are not supported at first; the Owner can always manage every team and reads one
only after openly joining it.

Still open:

1. **Team log byte format.** It needs independent test vectors and a security review before it
   enters the [format specification](formats-v1.md).
2. **Form of team conversation links.** Released older clients must be tested to choose a form they
   do not mistake for an Org conversation.
3. **How a personal device's key request is recorded and verified.** A rotating device must be able
   to tell which personal devices have a valid request, and refuse a device known to have shared its
   account with other people's tasks, because whoever stole a device key can sign a request too. It
   must also be settled whether one request covers every team; otherwise an unjoined Owner has no
   reserved copy when a team is created. This must be resolved before approval.
4. **The quota for replacing machine keys.** Each replacement uses one of a member's 128 lifetime
   device admissions and prompts an Org rotation. A member who changes sharing often could run out;
   a warning threshold or an alternative is needed.
5. **How schedules bind to a team.** Their execution intents use the schedule ID, not a conversation
   ID. Until this is settled, schedules are unavailable in team conversations.

## Acceptance

All must pass before the promise is made publicly:

- A member who has never been in the team or been the Owner, Admins included, holding every Org key
  and all ciphertext from both storage scopes, can neither read the team content above nor make a
  computer holding it run a task.
- Someone who ran tasks on a computer and obtained its machine key cannot use that key to read team
  content created after the computer's scope is narrowed, or after they lose access and the team
  rotates.
- Someone who left, was removed, or whose device was revoked cannot read content created after
  rotation.
- An external visitor cannot make a computer holding team content run a task without its owner's
  approval or after a time-limited pass expires.
- While the Owner has not joined a team, the server does not hand them its keys or content. After
  joining they can read history whose keys survive, and every member can see the record.
- After an ownership transfer and rotation, the new Owner can join any team and read history whose
  keys survive, and the previous Owner cannot read new content of teams they are not in.
- A released older client opens an Org that contains teams with its existing features unchanged, and
  opening a team conversation link does not create a conversation with the same ID in the Org.

## Evidence

The design and its alternatives are in the [proposal
note](../../.agents/notes/proposed/architecture/2026-12-25-e2ee-team-isolation.md). Teams are not
implemented; the behavior above is intent, not current state.
