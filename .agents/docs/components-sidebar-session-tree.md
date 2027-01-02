# Sidebar session rows and the opened-by tree

Scope: `packages/components/src/components` (sidebar renderers, `session-list.tsx`,
`sessions/session-list-rows.ts`, `lib/session-opened-by-tree.ts`) and the mobile chat
lists. Binding rules live in
[that directory's AGENTS.md](../../packages/components/src/components/AGENTS.md) and in
[mobile/AGENTS.md](../../packages/components/src/components/mobile/AGENTS.md); this page
explains why they are shaped that way.

## One gesture, every row

Session-mention drag is a product-level gesture, not a feature of one list. A row
renderer that omits it makes the same drag work in some lists and not others, which
users read as a bug rather than as a missing feature. The same applies to Mark as
unread in the shared ⋯ menu. When a row's whole surface is a navigation anchor, the
browser starts its own link drag unless `draggable` sits on the row and the anchor
opts out.

## Three fields, distinct roles

`SessionMeta.openedBySessionId` records immutable creation provenance — the Session or Tab
that created another one (e.g. via `lody_session_create`). `SessionMeta.parentConversationId`
(`SessionId | null | undefined`) is the mutable logical parent used for sidebar nesting,
Workspace group placement, Info Bar relations, Status-tree actions, opted-in archive trees,
and collaboration stop (`null` detaches as standalone, a root id attaches/reparents, and
`undefined` falls back to `openedBySessionId`). Opened and attached Sessions keep their own
workspace and stay first-class rows. Restore and permanent deletion still use direct
containment (`parentSessionId`) only. See [Session relations](../../specs/session-relations.md)
and the [orchestration hierarchy and unread decision](../notes/implemented/feature/2026-12-06-orchestration-hierarchy-and-unread.md).
Meanwhile, `parentSessionId` children never reach the sidebar at all, so nothing can nest twice.

`openedByRowSessionId` on sidebar row models carries the resolved logical parent row id
(`resolveSidebarLogicalParentRowId`), keeping explicit `null` distinct from omitted `undefined`
so detached conversations never fall back to `openedBySessionId`. `openerRootSessionId`
(`resolveSidebarOpenerProvenanceRootId`) independently preserves the creation opener's root
route so "Go to Opener Session" and the conversation's "Opened by" entry keep landing on the
exact Tab that created the Session even after detachment or reparenting.

Manually collapsed opener rows aggregate the highest-priority status of their hidden children
(`sendFailed > waiting > working > sending > failedTurn > unread`) into the parent row's single
trailing status mark via memoized `buildFoldedChildrenActivityMap` and
`sidebarGroupActivityToStatusFlags` in `SidebarRowEndSlot` (`foldedChildrenActivity`), matching
`SidebarGroupActivityMark` without inline count badges. Changing a root conversation's parent
opens the workspace-singleton `<ParentConversationPickerHost />` (via
`useOpenParentConversationPicker`, deriving live root parent and candidates from
`allActiveSessionsAtom`) and runs inline detaches through `detachSessionParentWithToast`
(sidebar drag-to-reparent is deferred).

The resolver needs `allActiveSessions` because that is the only view that still contains
child Tabs; a list that re-derives the set from its own rows cannot resolve openers that
live outside it.

## Nesting inside one rendered list

The shared layout (`resolvePlacements` in `packages/shared/src/status-view/layout.ts`)
decides where a tree is listed: a sub-conversation takes its parent's place unless
either is settled, with an approval under a parent in Later standing in Focus
([Spec](../../specs/sidebar-status-view.md#sub-conversations)). Workspace and Updated
exclude the layout's pinned and settled rows, so rows never appear twice.

A settled child of an unsettled parent is listed in Settled away from it. The layout
names that parent (`placeholderParentId`) and keeps its settled children consecutive;
the desktop list draws a `PlaceholderRow` in front of them, with its own collapse state.
The placeholder is only a list item: `withoutPlaceholderRows` keeps it out of the count
and Archive all, and `sidebar-navigation-model.ts` skips it.

The place is derived, not stored. Giving each conversation its own section was tried
first: moving a parent left its children behind as unkeyed rows at the bottom of Focus,
which users reported as lost conversations. Copying the parent's section to its children
on each move was rejected as well: it misses conversations already split, reparenting,
and writes from older clients. Values those paths stored on a child stay in its metadata
and take effect again only if it is detached.

Nesting is then resolved inside each rendered list. The tree never hides a Session — a missing,
cross-section, cycling, or deeper-than-one-level opener degrades to a top-level
row — and the preview cap counts top-level rows so a bucket's visible size does not
depend on how deeply it happens to nest.

Workspace mode groups rows by work context, so an opened Session often lives in
another group than its opener: a Role dispatched from a Local Project to another
Machine becomes a plain chat or a GitHub-repository Session. Before the groups build
their trees, `placeWorkspaceSessionsWithOpeners` (`sessions/session-list-rows.ts`)
moves each such row into the group of its topmost rendered ancestor, so the fan-out
stays legible. The row leaves its own group, keeping every Session in exactly one
place for keyboard navigation and counts; it travels with its opener when that group
is folded. Only rendered groups take part, so an opener in a hidden project, the
archive leaves the row where it was. Pinned trees have already been removed from
Workspace groups before this placement. A Local Project Session
joining a task group becomes a task row, and a local group's hover card names the
moved row's own Machine rather than the project's. Two alternatives were rejected:
making the remote Session a `parentSessionId` child, which would break the child
contract of one shared machine and workspace, and showing the row in both groups,
which would duplicate navigation targets. Updated mode is one list and already nests
across contexts. Mobile project buckets follow the same placement, and mobile date
buckets file a whole tree under the day of its freshest member, the time that already
ranks its opener, so a stale opener and its fresh fan-out are not split across days.

Every list here is sorted by latest activity, so each surface passes `rootRank` and an
opener is ranked by its freshest opened Session. Without that, nesting would bury a
just-updated row under a stale opener and silently break the ordering contract of
Updated mode.

Workspace-mode GitHub groups and local projects share the same five-root preview.
Their Show all state is part of the flattened keyboard-navigation projection, and
folding either group clears that state so reopening starts compact again. Local
project keys are namespaced by machine and project because the same state map also
contains repository full names. See the
[decision note](../notes/implemented/feature/2026-09-17-local-project-session-preview.md).

## Two-line desktop rows

When `Show Branch` is on, GitHub worktree sessions show a second line with branch and relative time. A local-project
session gets that line only when `isWorktree` is true; a GitHub repo association on a direct
local session does not make it a worktree. Direct local rows stay one line even when they carry
repo or PR metadata, while the hover card retains the branch and time details. Chats, mobile
rows and nested children also stay one line. `Show Branch` starts off when no choice has been
saved; a persisted user choice remains in effect. In Workspace mode it controls the combined
branch/time line. See the [default decision](../notes/implemented/feature/2026-10-19-sidebar-branch-details-off-by-default.md).
The loading skeleton keeps its single-line anatomy; the optional meta line appears when the
rows load and the branch preference is on. Two-line local worktree rows use
`sidebarSurface.tall`; the leading and end slots sit in a box one title line high so they stay
on the title line. The first child climbs the opener's metadata line only when that local opener
is a worktree and `Show Branch` is on; Updated-mode openers keep their own two-line geometry.
Work, wait, unread and send status is still the end slot's alone; +/- totals stay in the hover card.

## The leading slot, and why status left it

The opener and unrelated top-level rows keep the exact flat-list alignment; only a child
widens the shared leading slot from 14px to 26px, which produces the 12px title indent
without shifting the row background. The slot used to lend that same centre to the row's
⋯ on hover; the menu now reveals in the end slot immediately before Archive, so a
disclosure or connector keeps the 7px centre to itself and stays drawn while hovering.
The context-menu expand/collapse action uses the disclosure's callback, so either route
changes the same tree state.

The connector is drawn from the slot, but its length encodes the ROW, and it reads the
row's height instead of assuming one. A row is a 1px border, 3px of padding and one title line
(the subheadline leading: `8px + leading`, 26px at the default size), and the slot is
centered in it, so the trunk reaches `(row - 14px) / 2` above the slot and that plus the
list's 1px `gap-px` below it. One row's trunk then ends where the next one's begins and a
nested group reads as one continuous line. The row height is `--sidebar-row-height`;
unset, it is the one-line row of Updated and Status. A list with a different box
publishes its own: the anonymous share reader (`py-1` around a body line), and Workspace
and local-project rows, which stand on their 20px end slot (28px and 30px). A list that
forgets to breaks the trunk into one dash per row. A
first child also climbs a few pixels into its opener's row, so the line starts near the
disclosure, plus the opener's second line when it has one. One line runs the length of the group
and only the last child turns it into its title, through a rounded corner; a tick per row
read as noise once a section held several groups. Trunk and corner are drawn in solid ink
inside one translucent layer (`connectorInk`), so they do not darken where they overlap. Every row type draws its title, leading slot and end
slot in `SIDEBAR_ROW_LINE_CLASS` (one subheadline line), never a fixed `h-5`: a fixed
height is how Updated rows stayed 30px after Workspace rows became 28px and the trunk
began to overlap into a darker notch at every row. Row lists also paint-contain every
direct child (`content-visibility: auto`), so a trunk cannot cross the `gap-px` between
rows by overflowing; `SessionOpenedByTreeRow` owns that pixel as padding and returns it
with a negative margin, which keeps the pitch and puts the trunk's last pixel inside the
box that clips it.

Row selection is painted by the TITLE box, not by the row: the trunk and elbow pass
through the gutter of rows they do not belong to, and a tint stretched across that
gutter interrupts the line it crosses. The app's sidebar rows tint the whole row
because their gutter is inside the tinted box already; a reuser that indents the
highlight instead must keep it clear of the 7px connector centre.

That slot used to hold status as well, with status winning: an active child dropped its
trunk and elbow, and an active opener dropped its disclosure, because a node can show
only one thing at its centre. The cost of that rule was backwards. Working, unread, and
waiting rows are precisely the ones a user is tracking through a tree, and they were the
only rows whose nesting silently disappeared — a group of opened Sessions looked like a
group right up to the moment any of it started running, and then looked like a flat list
with a stray indent.

So status moved to the row's END slot instead, where it replaces the resting metric
cluster (line diff, `Mergeable`, worktree glyph, PR icon, time) for as long as it lasts.
Both halves of that are deliberate. The leading slot now draws the tree unconditionally,
so nesting is a stable fact about the list rather than a function of activity. And the
end slot still shows one thing at a time: a running row reads `[│  title ......... ◌]`,
with nothing competing for the right edge and more room for the title. Nothing is lost —
the diff, branch, and PR detail were already in the desktop hover info card, which is
where a user goes when they want numbers rather than a glance.

The end slot reserves a 20px column per revealed action (⋯ parks left of Archive).
That reservation is what keeps the actions off the title: the title is a flex sibling
that truncates (or, while its marquee runs, clips inside its own container) before the
slot. The slot paints no background of its own. An earlier slot fill tried to match the
row's hover or selection fill, but any mismatch (a selected `group/row` row whose
selection override never compiled, or the fill's transition lagging the row's) showed
as a separate grey block around the icons; the ⋯'s pressed tint is an inset shadow.

The mobile chat rows still keep status on their leading node; their geometry (48px
indent, a selection checkbox in the same slot, a chevron that has to sit outside the row
button and lift above the edge-back swipe zone) is different enough that the change is a
separate one to make.

## The Bot task board

The [task board](../../packages/components/src/components/bot/bot-task-board-model.ts)
lists tasks rather than Sessions, but nests them by the same parent rule: detached
conversations stand alone, reparented ones follow the new parent, Tabs map to their
owner, archived ancestors are passed over, and a missing parent or a cycle leaves a
top-level row. Fold state is the sidebar's own atom, and a folded row draws the
sidebar's folded-children status.

It differs in seven ways:

- **Depth.** It draws up to four levels (`buildNestedSessionTree`), because a Worker's
  own Workers matter there; deeper tasks join the last level.
- **A tinted band with guide lines.** Indentation alone left parent and sub-task looking
  alike. All sub-tasks of a top-level task share one full-width band under it, so both end
  on the same edge, and faint elbows tie each one to its parent's disclosure. A sub-task
  keeps its parent's two lines, 16px further right per level, so time, pull requests and
  Accept stay in the same place on every row. An earlier one-line form grew a second line
  only for some sub-tasks, which made the list look irregular. A sub-task names its
  repository or machine only when it differs from its parent's.
- **Disclosure.** It leads the row, in a column that stays empty without sub-tasks, so all
  titles of one level start on the section heading's text edge.
- **Status.** Rows draw the Sidebar's end slot. Only a task without sub-tasks under In
  progress leaves out the working mark, since the heading already says so.
- **Section.** A tree stands in the section of its most urgent open task, as a task with
  several conversations already did. Following the parent, as the Status view does, would
  hide a running or waiting sub-task under To review. Each row keeps its own acceptance:
  the section count covers only tasks whose own state is that section's, and accepting a
  parent accepts nothing below it. Accept all in the To review heading takes exactly the
  tasks that count covers, folded ones included.
- **Accepted and ignored tasks** are listed apart like settled rows, without a
  placeholder parent; an open task under an accepted one moves up to the next open
  ancestor or to top level.
- **Grouped tasks.** A task holding several conversations nests only when all of them
  belong under one other task. Conversations inside one task are indented in its details.

## Proposed: projects as the sidebar unit

The sidebar's main session tree still uses the conversation as its unit, while the
Bot workspace model has since been implemented alongside it (Primary and Specialist Bot
sidebar entries, Bot views, and task boards; see
[Bot UI rules](../../packages/components/src/components/bot/AGENTS.md) and the
[Bot workspace collaboration draft](../../specs/bot-workspace-collaboration.md)).
The earlier proposal to list projects instead is recorded in the
[project mode note](../notes/proposed/feature/2026-11-11-project-coordinator-mode.md).
