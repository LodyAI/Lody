# Team isolation inside an encrypted Org

Status: draft
Translation: current

[中文](team-isolation.zh.md)

## Scenario

An encrypted Org contains teams A and B. Org members outside team A cannot read team A's
conversations cryptographically; the content is not merely hidden in the interface.

The exact promise: an Org member who has never been in a team, has never been the Org Owner, and has
never been allowed to run tasks on a computer of that team's members or of the Owner cannot read
that team's conversation titles, messages, attachments, file contents or machine traffic, even when
holding every Org key and all server ciphertext. A former team member or former Owner who obtained
no keys on a computer where they ran tasks cannot read content created after they lost eligibility
and the team rotated. Members and the Owner here include people who held that role before or later.
Exceptions are listed under [Outside the promise](#outside-the-promise).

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
attached to that team. A member's new personal device needs no further team approval, but receives
the key only when a team device holding it is online.

- Only the Org Owner and Admins can create a team; the creator is its first team admin. Team admins
  manage members and rotation.
- Org Admins gain no team access from their Org role; a team admin or the Owner must add them to a
  team before they can read it.
- Team roles are admin, member and read-only. Write permission is the lower of the Org role and the
  team role. An Org Guest is always read-only and cannot be a team admin.
- Removing a member rotates the key in the same record; a remaining admin generates the new key.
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

## Confirming the scope when sharing a computer

Availability comes first: joining a team does not affect how a computer is already shared, and a
machine attached to a team keeps running conversations from outside it.

When sharing a computer, its owner chooses and confirms one scope and can change it at any time:

| Scope             | What others can run                                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Only me (default) | Nothing                                                                                                                 |
| One or more teams | Members of those teams who can write, only in their own team's conversations                                            |
| Whole Org         | Org members, under the [machine sharing](machine-sharing.md) rules; attached teams can also run their own conversations |

- **The scope decides only who can run tasks, not which teams' content the computer may hold.**
  People outside a team still cannot open or run its conversations through Lody; the computer that
  runs the task checks this itself.
- **The confirmation states the consequence.** An agent can read the files of the system account it
  runs under, including machine keys and local content. The interface therefore says: "People who
  can run tasks on this computer may read the team content on it through an agent."
- **It informs and does not block.** When a computer is already shared with people outside a team
  and its owner joins that team or attaches the machine, sharing continues and the interface states
  this consequence once. A team's machine list marks machines that also run tasks for people outside
  it; a team admin can make a machine leave the team, which rotates the key. The mark covers
  attached machines only; it cannot show members' computers where the desktop app is signed in.
  Older clients show neither the scope choice nor these notices.
- **Replacing the machine key is optional.** After sharing is narrowed or a member is removed, Lody
  offers the replacement but does not require it or stop the computer. Replacement deletes the old
  private key, and the team rotates again after the machine is attached, because the person may
  otherwise still use keys they obtained. Where the desktop app is signed in, Lody also offers to
  pair the personal device again. An owner who wants stronger separation can use another computer or
  system account.
- After its owner leaves a team, a computer's scope no longer includes that team. Projects are still
  switched on one by one.
- A machine that is paired again or gets a new key must be attached to its teams again. When an
  older client does this, the machine stops receiving team keys until its owner attaches it again.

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
- A visitor's message runs an agent on a computer and may reach the team content on it. Each message
  therefore needs approval or must fall within a time-limited pass; the visitor design decides who
  approves, except that only its owner can admit a visitor to a computer that is not shared. When
  the computer holds team content, both prompts state this consequence. The computer itself checks
  this and runs nothing without approval.

## Outside the promise

- **The Org Owner.** The Owner is able to read every team. "Join first, leave a record" is enforced
  by the server and clients, not by cryptography: an Owner colluding with the server could read
  content without leaving a record. A former Owner who obtained the copies stored on the server can
  read content up to the first rotation after they stepped down.
- **People who can run tasks on the same computer.** This covers Org members within its sharing
  scope, including those removed later, and admitted external visitors. They may read the computer's
  team content through an agent or obtain keys on it, with effects that can outlast the sharing, the
  pass or a team rotation. If the desktop app is signed in on that computer, they may also obtain
  its personal device key and impersonate the computer's owner; if that is the Org Owner, every team
  can be affected. Computers are not shared by default, so anyone who does not want this risk keeps
  the default; to share, they can use a machine where the desktop app is not signed in, which does
  not expose a personal device key. Content of any team that machine is attached to may still be
  read. When a computer holding team content is shared with the whole Org, every member who can
  write may be able to read that content.
- **A team member's own agent.** When a member runs another conversation on the same computer, the
  agent can still read local team files and may write them into that conversation.
- **Compromised endpoints.** This includes anyone who already obtained a member's device key, until
  that device is revoked or its key replaced, any devices or members added with it are removed, and
  the team rotates, and programs left behind by people who ran tasks there earlier. Lody cannot find
  copies an agent wrote elsewhere.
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

## Decisions and open questions

Owner decisions of 2026-12-25: availability comes first, so a computer holding team content can run
conversations from outside the team, with the scope confirmed and the consequence stated when
sharing; only the Owner and Admins create teams; external visitors are designed separately, and
their messages need approval or a time-limited pass; features without isolation are not supported at
first; the Owner can always manage every team and reads one only after openly joining it.

Still open:

1. **Team log byte format.** It needs independent test vectors and a security review before it
   enters the [format specification](formats-v1.md).
2. **Form of team conversation links.** Released older clients must be tested to choose a form they
   do not mistake for an Org conversation.
3. **How schedules bind to a team.** Their execution intents use the schedule ID, not a conversation
   ID. Until this is settled, schedules are unavailable in team conversations.

## Acceptance

All must pass before the promise is made publicly:

- A member who has never been in the team, been the Owner, or been allowed to run tasks on a
  computer of the team's members or of the Owner, Admins included, cannot read the team content
  above while holding every Org key and all ciphertext from both storage scopes.
- People outside a team cannot run its conversations or read them through Lody's tools.
- After its owner joins a team, attaches the machine, or membership changes, a shared computer keeps
  running conversations from outside the team within its existing scope.
- Someone who left, was removed, or whose device was revoked, and who never obtained keys on a
  shared computer, cannot read content created after rotation.
- An external visitor cannot make a computer run a task without approval or after a time-limited
  pass expires.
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
