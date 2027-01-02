# Settings surfaces

Binding guidelines live in [AGENTS.md](AGENTS.md).

## Navigation

`SETTINGS_NAV_SECTIONS` in `settings-tabs.tsx` orders the nav for both the
desktop modal and the mobile category list: Personal (account entry row and
Preferences), Workspace, Agent, Usage & billing, and an untitled About at the
bottom. Groups are by purpose and frequency, not by who owns a setting; a
group with no visible entry is not drawn. Desktop draws the account entry as a
nav row with a trailing chevron; on mobile the account entry is a card above
the list and the personal section keeps no heading. Settings opens on
Preferences.

A tab with `parent` is a sub-page: it keeps its route, tab id and deep-link name,
is not a nav entry, and is opened from a `SettingsSubpageRow` on its parent page
(Keyboard shortcuts from Preferences, Shared links and Import & export from
workspace General). Git integrations (`github`) is a top-level entry under
Workspace covering both GitHub and machine-scoped GitLab hosts. While a sub-page
is open the nav highlights the parent, the desktop pane title names the parent as a way back,
and mobile Back returns to the parent page. The row is absent wherever the
sub-page could not open. Appearance is no longer a tab: its rows live in
Preferences, and `/settings/appearance` and `lody://settings/appearance` open
Preferences. Members (`people`) and General (`workspace`) render the same
`WorkspaceSettings` with different `AccountSettingsPure` surfaces. Rationale and
the research behind the grouping:
[settings navigation](../../../../../.agents/notes/implemented/feature/2026-12-03-settings-navigation.md).

Cross-links use `useOpenSettings().openSettings`, whose options are typed per tab (the `action` must match the tab; `projectKey` belongs to Projects/GitHub; `machineOwnerUserId` to Machines) and which rewrites all context through the single `settingsContextAtom` writer on every call, clearing it when no target is supplied. When no `machineId` is passed, it defaults from the action's machine. Its optional `action` mints a `settingsActionIntentAtom` intent consumed by Agents (`configId`; editors open only on owned machines), Agent Roles (`roleId`), MCP (`serverId`), Projects, and Prompt shortcuts. The rail's in-app actions open the provider picker on a manageable machine or the ordinary invitation form for authorized members. These actions have no external URL. Encrypted workspaces keep their own member flow. MCP and Memory seed their machine selectors from `settingsSelectedMachineIdAtom`; Git integrations accepts `github:<owner/repo>` to search GitHub or `gitlab:<instanceId>` to open project switches on the targeted machine. An empty GitLab instance ID selects the first connected instance. Machines also accepts an owner filter through mobile `?owner=` or `machineOwnerUserId`.

## Loading settings

Component-only settings routes use TanStack `.lazy.tsx` files. Search validation
stays in the eager route files. These source boundaries apply to every application
that consumes the shared route tree without requiring an application router plugin.
The desktop modal loads on its first open and remains mounted afterward so closing
preserves its existing behavior. Once the workspace shell is ready, idle tasks warm
the modal shell and then every desktop panel through its own loader in
`settings-code.ts`; importing the same file elsewhere, as route warm-up does, leaves
`peekSettingsPanel` empty and the first visit unprepared. Mobile warms the settings
routes instead. The tasks run in main windows and stop when the shell unmounts. Opening
settings through `useOpenSettings` requests its panel, as does hovering or focusing the sidebar settings entry, a
modal tab or a mobile category. These shared boundaries apply to Web and Electron.
Warming imports code without mounting a settings component or starting its
subscriptions. Concurrent warm-up and opening share the loader promise; failed
speculative loads are cleared so a later open can retry.

A loaded panel renders in the same pass as the tab change. One that is still loading
renders in a deferred pass, so the pane keeps the previous page, inert, instead of
committing an empty Suspense fallback, which React holds for at least 300 ms. After
300 ms the previous page dims, or a spinner appears when settings has just opened.

Data that has not arrived never replaces a page. Account, Members, General and Prompts
draw their titles, labels and known values at once and hold only the unknown values with
placeholders of the final height. The workspace is unknown until its list has answered and
the active one matches the route; the server can still hold the previous workspace while the
route is already on the next. Until then actions that depend on it stay out: an empty name
would satisfy the typed delete confirmation. Data applies the same check in cloud workspaces
and remounts per workspace, so a reviewed import cannot be confirmed into another one.
A failed switch is not retried on its own, so these pages then say so and offer Retry. Account deletion waits for the list of owned
workspaces. `AccountSettingsPreload` mounts once a cloud workspace is resolved in main windows, so CLI tokens and
linked accounts are usually cached before Account opens; workspace members already load
with the route.

Run `NODE_OPTIONS=--max-old-space-size=12288 node apps/electron/scripts/check-settings-route-chunks.mjs` from the repository
root to build the actual OSS renderer and verify that the modal, usage statistics,
MCP and Lody Agent settings are outside the main entry's static chunk closure.
The check uses the application's renderer configuration and dependencies, skips
main/preload, and writes no build artifacts. It does not measure Cloud-specific
composition overhead or navigation latency.

PR review Markdown offers per-image HTTPS loading; automatic loading is a
device-local preference, off by default. The isolated desktop image document
keeps the main renderer's image policy unchanged. [Decision](../../../../../.agents/notes/implemented/feature/2026-11-02-pr-remote-images.md).

## Desktop notifications

Both Preferences layouts use `useNotificationSettings`. The switch is on when
the local preference and system permission both allow notifications. Turning it
off changes only the local preference. On macOS, enabling it requests access if
the system has no decision yet. After a denial, the next attempt opens notification
settings for this installation (for example, Lody Nightly). Returning to Lody
refreshes permission without prompting or overriding a deliberate local opt-out.

## Plugins

Settings → Plugins lists workspace pins and machine installations. Open a plugin to see its workspace page without an online machine, or select an installation for its machine page. Machine detail also hosts machine pages; Project Settings hosts project pages. `useLody().settings.open()` opens the caller's detail; pass `pageId` or `pluginId:pageId` to select a custom page.

Custom pages can embed `PluginConfigForm` for declarative fields or `PluginSecretField` to open the host's password editor. Only the host handles the submitted value; the callback receives configured status after `plugin/control` saves to the selected machine. Approving a remote digest and granting a machine owner's development session permission to hot-reload are separate actions. **Dev HMR Trusted · Revoke** revokes the development lease without opening Settings.
The setup dialog keeps existing credentials masked; leaving a configured field untouched
preserves its stored value. Web startup with `?safeMode=1` and desktop startup with
`--safe-mode` bypass client bundles, themes and styles.

## Helper text and info buttons

A visible helper under a row, field or form section is reserved for what the
reader must see to act: current state, errors, and consequences such as an
unencrypted export or a project share that also shares its machine. Optional
background (what a switch affects, syntax notes, troubleshooting) goes behind
the `info` prop of `CompactRow`, `Field` or `Section`, which renders
`settings-info.tsx`: an "i" button opening a popover on hover or click. Copy
that only restates the label is removed. A page lead stays one short sentence,
and an empty state does not repeat it.

## Ordinary member approval

The join-request subscription and Better Auth's member cache have different owners.
After approval commits, Settings refreshes the member cache immediately. The
existing subscription's optional `membershipVersion` also refreshes it on open
and after changes from other devices. Refreshes keep a pending change while an
older read settles; a cache failure never reports the approval as failed.

## Agent Role summaries

Role rows resolve saved model, mode and option IDs against the bound machine's
agent capabilities, using the same selector catalog as the editor. Unknown IDs
remain visible when a capability is missing; display labels never replace stored
execution values. Multi-machine rows compare raw summaries before displaying a
shared label, so equal model names do not hide different model IDs.

## Refreshing provider models

Each Provider row's refresh button, and the composer's Agent list for the
selected Provider, request the model list and each model's options. A sign-in
request or an explicitly empty model selector is a failed refresh, even when
the machine answered. A provider without a model selector can still succeed.
On failure, show when the previous list was cached for this machine, provider
and runtime. Check the saved model choices directly, including registry and
custom providers. An empty model selector overrides any legacy model array.
The timestamp can predate a successful check that returned unchanged data.
It describes the previous list even if the refresh replaced it with an empty one.

In ordinary workspaces, Rust CLI 0.121.0 only probes built-in Agents over remote
RPC. **Test command** saves the custom configuration before requesting the same
probe as model refresh. When this CLI rejects the probe, both surfaces suggest
using the TypeScript CLI on the target machine. The editor drops the Retry prompt
and keeps **Test command** available for a fresh check after the switch.

## Built-in runtime status

The Provider list shows the launchable version by the name and the download
target alongside the update action. The machine marks each managed row with
`usesManagedRuntime` because its published copy omits all executable paths.
Older rows without that marker leave version checks to the editor, which reads
the owner's configuration. The list never wakes a sleeping cloud machine.

Rows and the editor share one status read per workspace runtime, machine and
harness. Only a machine advertising `managedRuntimeUpdates` receives
`includeRuntimeUpdate`. Observation pauses while hidden and stops with the last
subscriber. Explicit installs recheck status even after a timeout.
See [runtime selection](../../../../../apps/cli/src/agent/README.md#managed-runtimes).

## Provider sign-in

Built-in providers share the browser handoff and waiting states. Codex displays a
device code for the browser. Claude Code can accept a code returned by the
browser if the automatic handoff fails. Antigravity signs in with Google and
waits for the code or final browser URL to be pasted back into the panel.
**Submitted** confirms receipt of that result, not a completed sign-in.

Authorization panels also expose a **Copy link** action (including
**Authorize and copy link** when URL consent is pending, accepting consent without
launching the browser) alongside opening the browser, and suppress automatic browser
launch for isolated account profiles (`accountProfile` or `codexAuth`) so users can
sign in with a separate browser profile or private window; both actions perform their
popup-window preparation or clipboard copy synchronously before awaiting consent RPCs.
Account-mode defaults, ToS notices, and `runtimeOverrides` clearing on isolated mode live in
[`agent-account-mode.ts`](agent-account-mode.ts): on creation, the
first builtin provider for an agent type defaults to the machine default home,
subsequent providers default to a new isolated account profile (or `ChatGPT` for
Codex), and all isolated profiles permit in-place re-authentication in edit mode.
Antigravity and Kimi Code stay on machine-default auth per vendor Terms of Service
and surface explicit notices in Settings via exhaustive agent matching; supported isolated
profiles display a lightweight ToS compliance reminder.

## Lody Agent setup

`LodyAgentSpotlightHost` introduces Lody Agent once to everyone who can use it and has
not set it up, with no separate release switch: its gate is `lodyAgentFeatureEnabledAtom`
alone. Its copy names no provider: which ones exist is the setup page's to show.

The Harness keeps its existing onboarding visible before a Sorbet config is
published. Provider rows and their login/API-key actions come from the selected
machine's Sorbet Control authentication directory, including providers with no
saved credentials. Provider IDs remain unchanged through authentication, credential
reads and model selection. Lody matches brand icons for presentation only; an
unknown brand keeps a generic icon and its advertised actions. Custom providers
keep their existing endpoint rows rather than appearing twice. There is no static
provider-list fallback when catalog discovery fails.

Its Provider login and API-key actions prepare or resume the selected
machine's durable ProviderSetupTask, then authenticate that pending config in the
existing authentication panel. Add endpoint opens the existing form and starts the
same preparation in the background; saving waits for a management target. A first
connection can therefore be a custom gateway without logging into a built-in
provider. New sessions see gateways added through Lody without restarting the shared Sorbet
service or interrupting existing sessions. Awaiting-auth and failed pending configs keep their saved endpoint rows
editable, with retry available after correcting a failed setup. Only publication
enables progression to session-default configuration.
If creation is not acknowledged, the form keeps the submitted fields and offers a
check of that machine’s endpoint list before another submission. A matching row
or an acknowledged save leads to the same next step: reload sign-in methods,
without creating another endpoint.
Preparation, failure and retry stay in the current Provider section; they never
replace the wizard with another setup page. Switching workspace
or machine resets local action state without discarding durable tasks.
Skipping the wizard does not mark it complete. Opening a fresh browser session
against a machine that already has a published Sorbet config and at least one
saved credential or discovered environment/keyless model marks local setup
complete and enters Settings directly. When a machine already exposes models
before a Sorbet config is created (`sorbet/models-list` without `configId`,
Providers protocol v5), the Providers panel offers a 1-click setup action and
`Setup` treats available models as provider readiness even when `credentials.json`
holds zero stored entries. On initial readiness without a stored `sessionDefaults`
main model, `SorbetBridge` seeds a coding-flagship model aligned with the
workspace's previous default Agent family (deprioritizing ambient cloud IAM
behind explicit providers). Review retains its progressive check display,
requiring an online device, a published config, a readable connected provider
(or available models) and an available selected model. Optional MCP
synchronization remains visible without blocking completion. Once the first step
meets the same conditions, its primary action is already **Open chat**; the
later steps only tune defaults and stay reachable through **Adjust defaults**.

**Open chat** opens the workspace composer (the new-chat sheet on narrow screens)
without sending, and persists the configured machine and Agent as the workspace's
remembered ordinary Agent (`lody:chatLandingDefaults`) so subsequent conversations
stay on Lody Agent. When no `AgentRole` or conflicting off-machine project scope
is active, the current composer switches immediately to Lody Agent while
preserving any unsent prompt text, pasted drafts, file attachments and images
and clearing stale per-target run-setting edits. When an `AgentRole` or a
conflicting project scope is active, the current composer keeps that Role or
project selection and records Lody Agent as `ordinaryAgentId`/`ordinaryMachineId`.
If settings already covers the composer, its project and pin-section address
stay intact. In the local context the draft needs a project to send, so the
first visible project on the configured machine is selected — including when
that machine's project data only arrives after the intent — while projects on
other machines stay untouched. “Use for new conversations” saves a permission in
the Provider’s `sessionDefaults`, not in the device’s last-used values.

The Lody Agent page exposes saved connections and custom endpoints while the
initial setup is awaiting authentication, using the pending config on the target
machine. Completing authentication lets the daemon resume verification; only a
successful verification publishes the Agent config. Runtime preparation and
verification do not mount connection-management probes. Selecting a sign-in method
opens a dialog for its progress, input and errors; connected rows retain that
action for re-authentication or API-key rotation. A custom endpoint offers the
API key action advertised by the machine; the daemon validates that method
before requesting credentials.

Connection management uses the target machine’s local capabilities for same-machine
IPC. Remote access requires the operation's encrypted `Remote` capability or its
ordinary capability together with `sorbetRemoteRpc`. The existing transport retains
its workspace, machine and authorization checks; `machine/sorbet-control` result
envelopes allow up to 512 KiB of base64url ciphertext for multi-provider model and
authentication catalogs while keeping request envelopes bounded at 16 KiB. Credentials
protocol v2 allows catalog discovery without a published config; credential reads for
an existing config and mutations still validate their target across a single Sorbet
Control session.
A custom endpoint row lists the models Sorbet discovered for it (`sorbet/models-list`),
refreshes discovery for that endpoint alone, and edits its name, protocol and base URL
through `sorbet/providers-update` (Providers protocol v3). The daemon applies an edit
over the stored definition, so discovered models and catalog references survive.

A machine's daemon also mirrors what it read from its own Sorbet store into the
machine Flock (`sorbetStore` rows: credential descriptors, custom endpoints, the model
catalog), so a client that cannot ask the machine can still draw its Providers,
endpoints and models. Those rows carry descriptors only — never a secret — and stay a
mirror of Sorbet's store, written only by the daemon that read it and replaced whole
on every read, so a removed endpoint cannot leave a row behind. The page reads them
exactly when the RPC store is out of reach (`mirrored`), states how old that read is,
and disables every write, including sign-in: a mirrored list says what the machine
holds, not what it would accept. The page offers sign-in only where it can read the
runtime's authentication directory and confirm the result. With RPC available its
answer always wins; the rows are never merged with it.

The Support tab patches only `harnessFeedback.enabled` in Sorbet Host settings on the
selected machine. It defaults to off; ACP and TUI register `harness_feedback` when
assembling a new Session, so changing it leaves existing tool lists intact.

### Session defaults

The Models and Permissions pages write the selected device's Sorbet Provider
`sessionDefaults` (`AgentConfigMeta`), keyed by Sorbet's own config ids: `model`,
`thought_level` and `permission_mode` (`ask`, `auto`, `agent-full-access` — the
ACP warning-mode id Sorbet #445 advertises for its internal `full-access` mode).
Every harness configuration page targets the machine chosen in the pane header's
device switcher; there is no separate workspace-wide "All devices" scope switcher
or profile override layer. Session defaults take effect in three places: the
capability probe sets them on its session, so the advertised `currentValue` is
the default; `readAgentStartDefaults` lets them win over the device's last-used
run configuration when a conversation starts; and the daemon fills whatever a
turn leaves unset from them, which covers CLI and MCP sessions. A write re-probes
the written machine; if it refuses, the surface names the device with the store's
reason and retries it. Device-level settings such as the subagent model are
editable only when supported by the selected machine. The Plugins page toggles
the selected machine's `mcpDefault` row, and lists Sorbet's built-in plugins,
which Sorbet configures per conversation.

## MCP server rows

Settings → MCP reads one machine at a time. The machine selector (local
machine first, marked "this machine") defaults to the local machine, and
`openSettings('mcp', { machineId })` from a conversation's "+" menu opens it on
the machine that conversation runs on. A strip under the selector names that
machine, says its presence is only machine presence, and states that "Use by
default" applies to new sessions on that machine. Each row shows only that
machine's state (`McpHereStatus`; a tool count only when that machine listed
the tools), this machine's next step (`LocalAction`, only when the local
machine is selected) and the quick actions. The editor of an existing entry
(`McpMachineDetail`) leads with the selected machine's result, reason and
action; other machines, including this machine's sign-in panel when another
machine is selected, fold into "Other machines", and the shared definition
folds into "Shared configuration". The default switches write the selected
machine's Machine Flock `mcpDefault` row (`project > machine > workspace`);
non-owners view shared machines read-only. `useMachineMcpDefault` gates reads on
local Machine Flock readiness (never treating an unopened document as "inherits
workspace defaults"), and `useScopedMcpDefaults` owns both Settings → MCP and
Harness → Plugins default writes with single-flight serialization so rapid
toggles cannot clobber a whole-list replacement. An official entry only swaps
its transport and address for the template's logo and description; the first
entry made from each template is the one shown as that service.

- `mcp-row-state.ts` is the one place that decides a row's state. What this
  window saw from its own daemon (a sign-in in progress, a tool listing, a
  status reply) wins over the machine's published `mcpReadiness` row, which
  can predate a sign-in made since. Its unit test pins that order.
- `deriveMcpAvailability` turns those inputs into one availability: a fresh
  local probe first, then offline, then machines the viewer does not own
  (`identity_unverified`), then the published row. "Available" needs a tool
  listing observed within 24 hours (`stale` after that); a sign-in alone reads
  "signed in", and a machine that publishes no observations (no
  `mcpToolDiscovery`, which includes today's Rust daemon) reads "can't confirm
  yet" with its registered version. No capability proves a daemon cannot
  mount MCP, so no state claims it.
  Only "needs sign-in", "expired" and "connection failed" count as blocking.
- `useMcpTargetAvailability` evaluates the same rule for a composer's or
  Schedule's execution machine. The "+" menu names that machine once and counts
  the selection as available, needs attention and unknown
  (`summarizeMcpSelection`), never folding unknown into a failure; each row
  carries one short state, with details on hover. Sending or saving with a blocking selection
  opens `McpSendAttentionDialog`, which keeps the draft and offers settings,
  continuing without those servers, or continuing anyway. Omitting servers creates an explicit schedule selection,
  so that action is only available with schedules v4 or later. Unknown states never prompt.
- Sign-in runs only on the local machine through local RPC. Another machine shows
  `lody mcp auth login|token <entry> --workspace <id>` only when it advertises
  `mcpLocalAuthentication` v2 (the Node CLI release that added the command), the
  entry is HTTP, and both ids are plain `[A-Za-z0-9._-]`; otherwise the row says
  that machine has to sign in on itself and that a sign-in here does not reach it.
  Why there is no remote sign-in yet is in
  the [remote authorization proposal](../../../../../.agents/notes/proposed/architecture/2026-12-17-mcp-remote-machine-authorization.md).
- `use-local-mcp-probes.ts` owns those daemon replies. They are keyed by entry
  and connection fingerprint, so editing a connection starts from nothing, and
  a change of runtime, machine or user drops them and fences replies in flight.
  Each entry that signs in on this machine has its status asked once on mount.
- The editor decides once, when the form mounts, whether sign-in or a token goes
  first (`mcpEditorAccess`). Recomputing it while an authorization runs would
  move the sign-in section, remount it and cancel the attempt.

## Usage range transitions

The interactive hourly charts follow the device time zone. The calendar and
day detail use the server's UTC dates. The [timeline Spec](../../../../../specs/usage-timeline.md)
defines how the charts place hours and open day detail. The
[share report](../../../../../.agents/notes/implemented/feature/2026-09-09-usage-share-image.md)
uses UTC for its static graphics.

`usage-calendar-visualization.tsx` keeps a positioned view frame across hourly and
calendar ranges so exiting charts retain their measured coordinates. The hourly
ring grid changes inside that frame. Whole-view opacity fades handle the handoff;
calendar cells render together without individual reveal animations. The
[transition decision](../../../../../.agents/notes/implemented/bug-fix/2026-10-21-usage-range-transition.md)
records the misplaced-chart reproduction and browser coverage.

## Adding machines

Settings → Machines (header and empty state) and the new-chat machine menu both
open Add machine through `useMachinePairingEntry`. `MachinePairingHost`, mounted
once in `AuthenticatedWorkspaceContent`, owns the request for each account and
workspace: it subscribes to its status, renders the Connect machine dialog, and
shows the connected toast once when the dialog is closed. A registered, expired
or cancelled request is never reopened, so Add machine then mints a fresh
one-time command. A landing selects a paired machine only if it was open when
that request registered (`usePairedMachineAutoSelect`). Entries stay visible but
disabled with the reason in local-only builds and in encrypted workspaces whose
device cannot pair a remote machine.

## Machine connection marks

`workspace-machine-accordion.tsx` renders the connection mark for collapsed and
expanded machine cards. An online machine keeps its solid green centre while
its halo expands and contracts at a constant speed over 2.8 seconds, using linear
CSS transform and opacity animation. Each direction takes 1.4 seconds.
Offline machines keep a static gray dot. Reduced motion keeps the online halo
static. Motion follows the existing `isOnline` value and adds no presence polling.

The [OnlineStatusMotion story](../../stories/DevicesDesktopLayout.stories.tsx)
uses the real machine card with a controlled online/offline value for inspection.

## Daemon updates on Intel Macs

New releases have no Intel Mac build, and machine metadata carries only the OS.
`useIntelMacMachines` asks each online Mac with a newer release for its platform
through the read-only `machine/acp-binary-status`, which every installed daemon
answers. The badge and update buttons appear only after a Mac answers that it is
not Intel; a failed read is retried. The batch dialog lists an Intel Mac with its
reason and never sends it a request. [Decision](../../../../../.agents/notes/implemented/process/2026-12-30-macos-intel-retirement.md).

## Restoring a daemon identity

Machines > the selected owned daemon > Advanced settings > Restore old machine
identity selects another owned, offline registration in the current workspace.
The source may be remote. The daemon advertises `machineIdentityRestore: 1` and
must support supervised restart. The server authorizes both registrations and requires
an active source-machine credential binding; unbound account API keys cannot recover
an identity. Sharing access never grants recovery. The user must confirm that no machine is running with the old identity. Revocation covers its dedicated machine credentials, not manually
issued account API keys or already issued transport tokens.

Recovery uses a target-bound restart proof and a retained server receipt. Verification
must echo the exact request and target after reservation; a legacy success response
cannot authorize restart. The live
daemon saves only an intent; the next supervised worker reconciles it before auth
or workspace startup. It backs up credentials, confirms the exact server operation,
then updates the authoritative credentials and installation ID. Unknown results
retain the intent and original files for exact retry. Network, timeout and server
failures retry without consuming the watchdog crash budget; explicit rejection stops
startup with the intent retained. An interrupted two-file publication is repaired only
after reconfirming the same operation, before a runtime can start. Original source registrations,
conversations and project files are not migrated or removed. Changing an ID grants
no encrypted device admission; encrypted workspaces need fresh approved pairing.
The confirmation shows that pairing notice only in an encrypted workspace.

Deployment requires the cloud `machine-lifecycle/restore-identity` endpoint and
receipt schema before enabling recovery on clients. Unit fixtures do not establish
Windows filesystem, remote restart or encrypted pairing acceptance.

## GitHub installation

App installation requires personal operation authorization before opening GitHub;
this does not enable the separate operation preference. Installation advice stays
visible until the user repairs authorization or retries. The retry capability stays
in a fragment or the same-tab OAuth proof, never a search parameter. Navigate only
to the configured Convex Site origin and exact installation callback contract.
Preserve the error and fragment through desktop handoff, and fence late OAuth
completion against navigation and workspace changes. Session replay omits URL
fragments; controls containing the capability stay outside replay capture.

The workspace-independent `/settings/github` landing waits for the signed-in
user's live member-workspace list. It selects an active workspace only from that
list, otherwise using the existing member-list preference. Unsigned callback
parameters never select the workspace or a desktop target. Anonymous returns use
the existing login flow; retry capabilities are never placed in its redirect query.

Ordinary and encrypted ownership-transfer dialogs map active auto-renewing subscriptions and unpaid balances to localized Billing advice. Native adapters retain only the two allowlisted billing refusal codes; unknown submission outcomes keep their original signed record for reconciliation.

## Checkout referral offers

Both checkout confirmation surfaces — workspace upgrade (`billing-setting.tsx` /
`billing-setting-pure.tsx`) and paid workspace creation (`routes/workspace/create.tsx` /
`create-workspace-page.tsx`) — share `useCheckoutReferralOffer`, `checkout-offer.ts`,
and `CheckoutOfferNotice` (`ReferralOfferNotice` / `PromoOfferNotice`).

- **Wire boundary & backward compatibility**: Parse `referrals.getCheckoutOffer`
  once through `normalizeCheckoutReferralOffer` into the `CheckoutReferralOffer`
  discriminated union. Server `discount === true` is the sole authority for
  applying a referral discount; local storage codes are hints only. Older
  backends may omit `status`, `referrer`, and `ignoredDifferentCode`. Suppress
  `status: 'unavailable'` when there is no local referral hint, bound claim, or
  referrer identity so non-referred users are never disturbed.
- **Type-enforced vs. surface precedence invariants**: `CheckoutReferralOffer`
  forbids `onRemove` on bound offers and isolates `retained` /
  `ignoredDifferentCode` to `'bound'` discounts. Across surfaces,
  `resolveCheckoutOffer` owns the precedence rule: `monthlyDiscount`,
  `selectedOfferKey`, and `canScheduleAfterGift` block referral discounts;
  promotional discounts win only when strictly greater than the referral
  discount (or when referral discounts are blocked); non-discount statuses never
  strike through prices or suppress `ReferralCreditNotice`.
- **Privacy, security & boundaries**: Render only server-masked referrer emails
  and restrict `referrer.avatarUrl` to `http:` / `https:` with
  `referrerPolicy="no-referrer"`, falling back to the masked email's first
  alphanumeric character and then a generic user icon. Do not duplicate landing
  click feedback in the public repository or alter attribution/payment rules.
