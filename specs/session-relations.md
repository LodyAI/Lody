# Session relations and operation targets

Status: draft
Translation: current

[中文](session-relations.zh.md)

A root Session may contain child Tabs and may also open independent Sessions. These
relationships carry different guarantees. For example:

```text
Session A
|- Tab T                 parentSessionId=A
|- Session B             openedBySessionId=A
`- T opens Session C     openedBySessionId=T, openedByRootSessionId=A
```

Tab T is part of A. Sessions B and C are first-class Sessions even though A or T
caused their creation. Archive always takes contained Tabs, but opened descendants
only when the user chooses to: before archiving a conversation with active opened
sub-conversations, the client asks, naming how many there are and how many are
working, and offers to archive all of them or this conversation only. Restore and
deletion retain containment ownership.

## Relation contract

| Relation                | Meaning                                                                    | Operational consequence                                                                                                                                      |
| ----------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `parentSessionId`       | Direct containment. A child Tab shares the root Session workspace.         | Root archive, restore, and archived-root deletion include the direct child.                                                                                  |
| `parentConversationId`  | Mutable logical parent (`SessionId \| null \| undefined`) for organization. | Overrides `openedBySessionId` for sidebar nesting, Info Bar relations, opted-in archive trees, Status-tree actions, and tree collaboration stop. `null` detaches as standalone. |
| `openedBySessionId`     | Immutable provenance: the precise Session or Tab that created this Session. | Fallback logical parent when `parentConversationId` is omitted; preserved for reverse navigation even after detachment or reparenting. Never infers restore/delete ownership. |
| `openedByRootSessionId` | The root route for a precise opener that is a child Tab.                   | Use with the precise opener for navigation; never use it to select state-operation targets.                                                                  |
| Resource metadata       | The machine, project, branch, workspace, or worktree owned by a Session.   | Clean up resources only when that Session is an operation target.                                                                                            |

`openedByRootSessionId` complements rather than replaces `openedBySessionId`: one
identifies a routable root and the other preserves the exact causal source.
`parentConversationId` decouples user- and Agent-adjustable logical hierarchy from
both physical containment (`parentSessionId`) and immutable creation provenance
(`openedBySessionId`):

- `parentConversationId === undefined` (legacy/default): falls back to `openedBySessionId`.
- `parentConversationId === null`: explicitly standalone top-level conversation; returns
  to its own repository/project group and leaves the former parent's archive, Status-tree,
  and collaboration-stop scopes without erasing `openedBySessionId`.
- `parentConversationId: <SessionId>`: explicitly attached under that root conversation.

Changing `parentConversationId` (via UI menus/picker or MCP `lody_session_manage`
`action: "set_parent"`) is allowed only on active, non-archived root conversations
(`parentSessionId` absent), requires management permission, and rejects child Tabs,
archived targets, self-parenting, and cycles. If a Tab id is supplied as the target
parent, canonicalization resolves it to its root conversation before validation.

Only direct Tab containment is supported. Supported creation paths reject a child whose
parent already has `parentSessionId`. Opened or logically attached Sessions can form
multi-level trees; opted-in archive, Status-tree actions, and collaboration-stop
discovery follow resolved logical parent links with cycle protection and deduplication.
Containment takes precedence when a Session carries both `parentSessionId` and a logical
parent field. `openedByRootSessionId` alone never selects an archive target.

## Operation contract

| Operation                           | Targets                                                                                      | Metadata readiness                                                           |
| ----------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Archive a Session                   | The selected Session and its contained Tabs.                                                 | Read one ready Repo metadata snapshot, independent of the UI projection.     |
| Archive a Session with its opened   | The above plus recursive descendants through precise opened-by links (explicit user choice). | Read one ready Repo metadata snapshot, independent of the UI projection.     |
| Restore a Session                   | The selected Session and the same direct children.                                           | Read one ready Repo metadata snapshot, independent of the UI projection.     |
| Permanently delete an archived root | The selected Session and the same direct children.                                           | Read one ready Repo metadata snapshot, independent of the UI projection.     |
| Delete exact Session ids            | Exactly the ids supplied by the caller.                                                      | Must not wait for global metadata hydration or discover additional Sessions. |

Archive side effects follow the archive target set.
Terminal closure, machine commands and queues, launch-config removal, and worktree
cleanup must not affect a Session excluded from the operation targets.

Exact deletion exists for compensation and explicit cleanup where the caller already
knows the complete set, including a partially created child, an empty child Tab, or a
side Session whose runtime was terminated. Requiring a complete metadata scan in
these paths would prevent cleanup during hydration and could leave partial state.

For the opening scenario, archive of A affects A and T; when the user also archives
its sub-conversations, it affects A, T, B and C, including further opened descendants
and their Tabs. CLI and MCP archive stay containment-only. Restore of A affects A and T only; B and C can be restored separately.
Archived-root deletion of A deletes A and T while B and C survive. Exact deletion of
T deletes only T.

## Completion after non-interactive archive

After CLI, MCP or archive-after-merge archives A and T, it can mark idle B and C
and their logical descendants completed. This best-effort pass starts at the archived
group and follows the current parent, including precise Tab openers. Detachment
ends the link. Busy conversations, open PRs known locally and future snoozes
protect the whole branch. Archived and still-completed rows retain their state
and allow descent. Newer activity makes a previously completed row eligible again.

The pass shares one timestamp, covers activity through the latest message or
creation time, and clears expired snoozes. It never extends the archive wait,
stops independent work or rolls back archive. Desktop confirmation choices and
explicit MCP completion keep their existing scope.

## Provenance after deletion

Deleting an opener must not erase `openedBySessionId` or `openedByRootSessionId` from
a surviving Session. Those ids preserve a causal fact that cannot be reconstructed
afterward.

Provenance and navigation are separate. An id alone is not a navigable target. Once
metadata hydration is complete, reverse navigation is actionable only when both the
precise opener and its route root exist. If either is missing, clients may present the
relation as deleted history but must not route to the missing Session. No tombstone or
deleted title is required by this contract.

Archived and active lists may use opened-by provenance to group or indent Sessions.
List filtering, pinning and collapse state do not change archive targets. Presentation
must not expand the target set of restore or deletion.

## Readiness, lifetime, and failure

Root validation and target discovery use the same live Session metadata snapshot.
Document room ids define identity; deleted entries are excluded. Failed reads and
missing or deleted roots reject before writes or terminal closure, without a UI-cache
fallback. UI metadata readiness is a presentation concern, not a discovery boundary.

The runtime must have completed initial synchronization with its selected metadata
source. Desktop local operations use the local data plane and do not require cloud
connectivity. CLI archive, restore, and delete require successful synchronization
before discovery, including when initialization continued in degraded mode.

An action captures its runtime and checks it is still current before the first write.
Once writes begin, the action retains that runtime and target set. This guarantees
the observed Repo snapshot, not completeness across disconnected replicas or an
atomic barrier against later creation. Exact deletion and ordinary Tab closure do
not require this discovery boundary.

Archive writes are idempotent but not transactional. A failed write surfaces an error
and may leave earlier targets archived; retrying an already archived root rediscovers
descendants. Accepted archive writes retain runtime shutdown and worktree cleanup.
Terminal closure follows each accepted write and is best-effort; metadata rollback
cannot undo resource shutdown. Permanent deletion processes children before the root.

This Spec does not define worker supervision, status or result aggregation, unread or
permission routing, worker panels, general completion policy or handoff behavior. Those product choices
remain separate in [#529](https://github.com/LodyAI/Lody/issues/529).

## Evidence

The reported archive behavior and supported scenario are in
[#531](https://github.com/LodyAI/Lody/issues/531). Client target selection and exact
cleanup live in
[`use-session-actions.ts`](../packages/components/src/hooks/use-session-actions.ts),
and reverse-navigation resolution lives in
[`session-navigation.ts`](../packages/components/src/lib/session-navigation.ts).
The shared [snapshot reader](../packages/shared/src/session-operation-targets.ts)
owns target discovery for both clients. CLI synchronization and nested-child rejection are in
[`session.ts`](../apps/cli/src/commands/session.ts). Behavioral coverage is in
[`use-session-actions.test.ts`](../packages/components/tests/use-session-actions.test.ts)
and
[`session-navigation.test.ts`](../packages/components/tests/session-navigation.test.ts).

The containment-only baseline was implemented by #569. The
[archive descendants decision](../.agents/notes/implemented/bug-fix/2026-09-13-session-archive-descendants.md)
made archive recursive; #1772 returned it to containment, and the
[sub-conversation confirmation](../.agents/notes/implemented/feature/2026-10-22-archive-sub-conversation-confirmation.md)
makes the recursive tree an explicit choice. This revised contract remains a draft.
The [Repo snapshot decision](../.agents/notes/implemented/architecture/2026-09-17-session-operation-metadata-snapshots.md)
addresses [#574](https://github.com/LodyAI/Lody/issues/574)'s discovery gap without
changing those relation rules.
