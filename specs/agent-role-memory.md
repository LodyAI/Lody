# Agent Role memory providers

Status: draft
Translation: current

[中文](agent-role-memory.zh.md)

## Scenario and ownership

A user chooses a machine in Settings → Memory and manages Lody's configured
memories on that machine. Providers are no longer tiled directly on the page:
they are collapsed behind the Add Memory dialog, modeled after Agent Provider
configuration with a provider rail on the left and that provider's setup and
configuration pane on the right. When a machine has no configured memories yet,
the page shows an empty state displaying the supported providers' logos and
brands alongside the Add Memory action. Clicking a brand chip opens the dialog
with that provider selected.

Each provider exposes one unified capability descriptor (`scope: 'role' | 'global'`,
`installs`, `signsIn`, `connectsAgents`, `confirmsEveryChange`). For role-scoped
providers (such as Nowledge Mem), the right pane offers Create / Import tabs:
Create enrolls an identity and immediately imports it; Import lists the device's
identities with checkboxes for batch import and copies each selected identity's
name and description. Already-linked identities remain visible but cannot be
linked again. For global providers (such as EverMe and PowerContext), the right
pane walks through installation, sign-in (when supported), and per-agent
connections in place.

Providers own memory data. Lody stores association metadata in the selected
machine's Loro/Flock document at `['memory', providerId, memoryId]`, with machine
ID, name and optional description. Writes use the existing workspace writer;
local durability completes the action and remote upload is best-effort. Stable
keys make linking idempotent without overwriting customized metadata. Editing updates the provider profile via its adapter and synchronizes the returned
name/description into Lody; deleting removes only this association, never provider data.
A failed local save after enrollment can retry linking without enrolling again.
Existing provider identities are not automatically imported.

Once configured, the Memory settings page renders one unified list of added
memories on the selected machine. Each item displays its provider's logo and
name. Role-scoped providers contribute one row per saved identity, showing its
description, bound Role emoji avatars (or Link a role), and edit/delete actions
on hover or keyboard focus. Global providers that do not divide memory per Role
contribute a single row marked Global, displaying the connected Agent Providers'
brand logos (with integration/notice tooltips) and a Manage action that opens
that provider's pane in the dialog. The page has a top-right Add Memory action
(hidden while the empty state is shown) and Refresh action. A successful
provider inventory that omits a saved identity shows a warning; offline,
inactive and failed probes do not prove deletion. Probes run on entry, focus and
every 30 seconds while visible, skipping pending requests. Memory settings and
the Role editor's memory section keep saved items visible during probing without
a loading indicator; completed failures still show inline status.

The Role editor is one form with one save action. Memory belongs to a machine, so
it is part of each machine row of the "Runs on" list
([machine targets](agent-role-machine-targets.md)). It lists saved
associations on that row's exact machine, using the same logo/name/description
cards as Memory settings. Clicking a card selects it; unlinking remains available.
Workspace sharing is one switch among the fields shared by every machine. Each machine target's run
configuration and turn input still store only `{ providerId, memoryId }`; adding a
target links memory only when that machine has the same association.
Removing a catalog association does not rewrite existing Roles or accepted turns.
Unlinking a Role affects future turns; accepted turns and Operations keep their
frozen configuration. Neither memory contents nor credentials enter the catalog.

## Provider boundary

The daemon owns installed/running detection, identity listing and creation, and
the mapping from an identity to ACP process environment. A provider supplies a
name, installation URL and supported creation fields to the UI. No caller can
supply a command or environment dictionary through the memory RPC.

The initial adapter is Nowledge Mem. It executes `nmem status -j`; a missing
executable shows in-page copy with `https://mem.nowledge.co/en` on that machine's
Memory page (and in the Role memory picker). A successful exit with top-level
status `ok` or `healthy` means ready; other status values ask the user to start
Mem and refresh. Opening Memory still probes the selected
machine automatically. Missing or inactive nmem must not open a dialog. When
ready, `nmem agents list -j` supplies `agentProfiles`. Creation uses
`nmem agents enroll <id> -j` with a required name and optional description, role and default
Space, in the existing settings editor dialog. Enrollment is create-only; an
existing ID keeps its provider profile. The returned list remains authoritative.

Settings reuses the Agents machine selector: line tabs in the desktop pane when
more than one machine is visible, pills outside the pane, and no remote selector
on local-only platforms. The selected machine's saved associations use the same catalog
rows as Agents. The Role editor's memory section reuses the association cards, status copy and install link. Offline machines and daemons without
`memoryProviders` v1 do not receive memory RPCs. Requests use the existing
local/remote machine routing; a failed local request never falls back to a
remote transport.

## Execution

Role selection freezes the reference into the user turn and accepted create
Operation. Preparation compatibility includes it. ACP startup resolves the
adapter and injects `NMEM_AGENT_ID=<memoryId>` for Nowledge Mem after environment
assembly. Changing identities between turns restarts the ACP process through the
existing resume path; the environment of a live process cannot be changed.
Forks and restores use their frozen history rather than rereading a mutable Role.
Unknown providers fail explicitly. Further providers, and installing Nowledge Mem's
agent-side plugins, are outside this change.

## EverMe

EverMe holds one memory per account, so it has no identities to create, import or
pick, and the Role editor does not offer it. Each agent on the machine is instead
connected or disconnected on its own; a connected agent reads and writes that
account's memory through its own configuration, and ACP startup injects nothing for
EverMe. Sign-in, setup and agent connections happen only on the machine itself:
Settings never sends them to another machine, and the daemon refuses them when they
arrive over the workspace relay or the encrypted feature ingress, because an
approval made elsewhere would bind this machine to whoever made it.

Uninstalling is the same machine-only setup step in reverse: it removes only the
global `@everme/cli` package, using the npm and prefix the install used, and leaves
the account's memories, the sign-in and EverMe's configuration in place. One install
or uninstall runs per machine at a time, and neither overlaps an agent connection job.

## PowerContext

PowerContext keeps memory on the user's own Server, so it too has no identities to pick and
connects agents one at a time, through the same machine-only path as EverMe. Lody neither signs
in to nor installs it: it links to the install guide, and every step delegates to the local
`powercontext` CLI, which writes the integration into the agent's own global configuration.
ACP startup injects nothing, so Lody sessions use whatever Scope PowerContext resolves for
their directory. An agent is marked `hook` where the provider runs on every turn under Lody;
every connect and disconnect asks first, because a connection may predate Lody and disconnecting
also removes one made outside Lody, together with its stored credential. The connect
confirmation says that prompt capture is on, that the connection applies outside Lody, and that
in a shared session a connected agent captures every participant's prompts into this machine
owner's PowerContext.

## Evidence

- [Provider contract](../packages/shared/src/memory-provider.ts)
- [Daemon adapter](../apps/cli/src/lib/memory-providers.ts)
- [Settings](../packages/components/src/components/settings/memory-setting.tsx)
- [Process boundary](../apps/cli/src/session/session.ts)
- [EverMe adapter](../apps/cli/src/lib/everme-provider.ts)
- [EverMe decision note](../.agents/notes/implemented/feature/2026-11-03-everme-memory-provider.md)
- [PowerContext adapter](../apps/cli/src/lib/powercontext-provider.ts)
- [PowerContext decision note](../.agents/notes/implemented/feature/2026-11-28-powercontext-memory-provider.md)

The Add / Configure Memory dialog (`MemoryProviderDialog`) uses a two-column
layout (900 × 640 px desktop size clamped to 96dvw × 92dvh, collapsing to a
two-step picker/detail sheet below 768 px): a left rail listing every registered
memory provider with its brand logo, scope label (`Per role` or `Global`) and
active indicator, and a right pane showing the selected provider's unified
lifecycle stage (install, sign-in, status, role identity Create/Import/Edit, or
global agent connections). In edit mode for a saved identity, other providers in
the rail stay disabled. Creation requires a non-blank Name and places Name and
Agent ID on one row, in that order. Until manually edited, the ID follows the
lowercase name. Space is hidden and omitted by default. Nowledge enrollment
fixes source-app to lody.ai. Link rows show only name and description, including
after selection. No expanded profile details are requested or displayed.

Import is the settings label for saving a role-scoped association; Role binding
continues to use Link.

Machine tabs show online status dots and default to the local machine. The Nowledge
edit form mirrors creation with a read-only ID and editable name, description and
role. It calls nmem agents set; blank editable fields are explicitly cleared, while
hidden Space and provenance fields are preserved. Failed provider updates never
claim a successful local metadata save.

A memory with no binding in the accessible Role catalog shows a Link to a role
action before edit/delete, once the catalog is loaded. It opens Agent Roles,
scrolls to the first Role running on that machine and opens Roles with that machine's
row open; new Roles preselect that machine. The action does not mutate a Role or
auto-select an identity. The Role page has no machine tabs or machine filtering.

Assigned memories show “Linked:” followed by the accessible bound Roles’ emoji avatars.
Desktop hover/focus reveals the Role name; mobile tapping opens a name popover.
Assignments match any of a Role's machine targets by machine, provider and memory ID, and update with the Role catalog.
