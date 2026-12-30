# Composer run config, run-config menus, and Agent Roles

The composer footer knobs (Agent / Model / Interaction / Reasoning / Permission),
Agent Role selection on every surface, attachments, and the two durable run-config
authorities.

Persisted and draft composers share `useSessionAcpSelectorContext`, which subscribes
to the exact bound Provider and passes its runtime overrides to model and command
catalog readers. This keeps extension-enabled Pi catalogs usable while rejecting
catalogs for removed or changed selections; a missing or mismatched Provider cannot
lend another launch configuration's catalog.

Independent Plan uses ACP Core's boolean `plan_mode`. Shared capability discovery
and selector ordering recognize it as Plan; UI changes and semantic run-config
dispatch send booleans without changing permissions. Static Codex, Grok, Kimi,
and DeepSeek Harness capabilities use Core's option factory; Claude retains its
permission-based Plan mode. Kimi and Grok static permission selectors match their
adapters' independent permission options rather than offering Plan as permission
or a second interaction selector. DeepSeek's builtin profile mounts the Plan
service; a runtime snapshot that omits Plan still removes the provisional control.
Older agents advertising `collaboration_mode` retain
their `default`/`plan` select values; do not rewrite those cached contracts into
new wire ids. A live `configOptions` snapshot determines the current controls.

A capability snapshot's `configOptions` describe only the model that was current
when it was taken. A refresh a person asks for on a built-in agent switches the
probe session to every model and stores each model's own options in
`acpModelConfigOptions` rows, one stored list shared by every model that reported it; selectors and CLI/MCP validation compose the selected
model's options from them, falling back to the snapshot for an unrecorded model
([design](../notes/implemented/architecture/2026-11-11-observed-model-config-options.md)).
Live ACP model switches and `config_option_update` events passively record the active
model's options into the same rows, Role authoring skips borrowed model-dependent
defaults, and session defaults and composer drafts scope effort and multi-tier speed
(`off` / `fast` / `ultrafast`) under each `modelId`
([per-model session config](../notes/implemented/architecture/2026-11-23-per-model-session-config-and-same-replica-flock-authority.md)).

Scope: `packages/components/src/components/sessions`. Binding rules and the
pointer to this page live in
[that directory's AGENTS.md](../../packages/components/src/components/sessions/AGENTS.md);
this page is the full text of the rules summarised there.

- `session-chat-input-area.tsx` — composer; `message-queue-display.tsx` — queued turns.
  Child-tab suggestions are shared by draft and persisted child sessions through
  `child-tab-empty-state.tsx`; it uses the same `px-3` + `ConversationColumn` as
  the composer, so its right edge and max width must stay aligned automatically.
  Desktop run knobs are TWO footer buttons from `desktop-run-config-menu.tsx`:
  `DesktopRunConfigMenu` (`[agent icon] model · reasoning ⌄` face, plus Plan
  and speed glyphs: Fast is lucide's `Zap`, Ultrafast the stacked
  `StackedZapIcon`, with the tier name only in the glyph's `aria-label` and the
  menu; dropdown = Agent/Model/Interaction/Reasoning plus provider-defined select
  side submenus, including the Speed select, + Plan/Fast toggle rows) and
  `DesktopPermissionModeButton` (permission icon + full name; flat permission
  list). Its tooltip/aria noun follows what the face resolved — "Permission"
  only for an explicit `_permission` option, otherwise the provider's selector
  label or "Mode" (`permissionModeControlLabel`), so a mode list such as
  Agent/Plan/Ask never reads "Permission". Explicit `_permission` config
  options take precedence over legacy ACP
  modes; provider interaction modes stay inside the run-config dropdown. Both
  are also used by the desktop chat landing; `DesktopRunConfigMenu` receives an
  explicit agent selection/machine scope rather than reading `SessionMeta`.
  For an explicitly scoped machine, Agent options come from its known config
  catalog even while presence is offline or pending. A blank child tab can change
  its draft Agent without waiting for online status; empty scopes stay empty,
  and existing-conversation locks still apply.
  All side submenus, including Role, anchor to their own trigger rows.
  Option-only panels use top-edge alignment; searchable Model panels lift their
  search header above the row so the option area starts beside it when space permits.
  The shared menu primitive opens toward inline-end
  (right in LTR); horizontal collisions may flip the side, and vertical collisions
  shift the popup within the viewport. When neither side fits, the product
  `ui/menu.tsx` measures the submenu as it mounts and switches it to Base UI's
  side-`shift` mode, so it covers part of the parent instead of being clipped;
  option widths cap at `--available-width`. Searchable model menus use the same trigger
  anchor while filtering, with dimensions determined by the current results.
  Submenus do not center against the whole parent
  popup or clamp to its bottom. Intent:
  [run-config submenu placement](../../specs/composer-run-config-submenu-placement.md).
  Agent/Model/Reasoning option selection closes the dropdown and must not return
  keyboard focus to its trigger; Plan/Fast toggle rows intentionally stay open.
  Once the model list reaches `OPTION_SEARCH_MIN_OPTIONS`
  (`lib/fuzzy-option-filter.ts` — the same threshold and matcher the mobile
  sheet uses) the Model submenu gains a top fuzzy-search field through
  `MenuOptionSearchList`: a provider may publish dozens of models, and scrolling
  is not a way to find one. A content wrapper inside the popup caps the model
  list at 20rem and the available height; the options scroll while search stays
  visible. Filtering changes the content-driven popup size, including the empty-result
  message. The positioner recalculates against the Model row: a shorter popup returns
  to option-area alignment when space permits. The searchable panel uses a constant
  -32px alignment offset (28px search field + 4px gap), determined by the unfiltered
  catalog's search threshold, not the query. Short menus without search retain zero
  offset. Neither previous dimensions nor a previous collision-resolved screen
  position are retained. Results or the empty-result message appear below search.
  Only options scroll; search stays
  visible, not at an immutable screen coordinate while filtering.
  Viewport collision handling and the cap still apply after a resize.
  `Menu.Content`'s `style` prop reaches the positioner, so putting the
  height cap there would let the popup outgrow its measured anchor geometry.
  A search field inside a menu must be
  `MenuSearchInput` (`src/ui/menu.tsx`), which owns the fight with the menu's typeahead and
  roving focus (its jsdoc has the details). `Menu.SubmenuTrigger` preserves
  that field's focus when a precise pointer keeps moving or clicks over the
  parent row after opening; touch still requires explicit field activation.
  `DesktopRunConfigMenu` gains a **Role** row when the caller passes
  `agentRoles`. It sits ABOVE Agent, since a Role answers every row under it at
  once. The callers split by whether a Session exists yet, and that difference
  is load-bearing:

  **Chat landing and a blank child-tab draft** authorize the WHOLE Role —
  agent config, run config, instruction, and provenance — because no Session
  exists yet and the Agent can still move. A child tab keeps the parent
  Session's exact machine/workspace, so its Role list is every Role bound to
  that machine, across Agent types; selecting one changes the draft Agent.
  Never route a draft through `selectSessionAgentRoles`: that same-type subset
  is only correct after a Session exists. The Role id persists with a non-empty
  draft, its current revision re-seeds the composer after an edit, and its
  instruction is frozen into the first Turn's `inputConfig.prompt` only;
  promoted draft titles (derived inside `startSession`), visible history items,
  and analytics read authored `inputBlocks` via `resolveSessionAuthoredText` /
  `deriveDraftSessionTitle`.

  **An existing session** (`useSessionAgentRole`) keeps its machine fixed, so it
  offers only Roles bound to that exact machine + active Agent Config (either
  the committed `SessionMeta` config or a staged same-machine handover target)
  and applies only their RUN CONFIG, which is what moves across turns: model /
  reasoning / permission. When the target machine advertises `sessionAgentSwitch`,
  non-empty conversations allow selecting another Agent Config on the same
  machine at next handover through `useSessionAgentSwitch` and `AgentLockMode`
  (`'unlocked' | 'switch-only' | 'locked'`; keep `agent_preset` locked in
  `'switch-only'` mode and lock switching during `queuedEdit` while hiding the
  switch banner): staging a switch captures a revision-fenced draft state in
  `useSessionAgentSwitch`, resolves the baseline across active queue items
  (skipping paused rows) and any in-flight promoted switch turn via
  `resolveInFlightTurnAgentConfigId` before falling back to committed
  `SessionMeta`, keeps `committedAgentConfig` isolated for non-composer
  consumers (skills, queued-item config summaries, share images, and capacity
  auto-retry, which pins its `agentConfigOverride` and durable run config to
  the committed agent without consuming staged switch drafts),
  resets run-config preferences and permissions to target saved defaults
  (`readAgentStartDefaults` via `resolveSessionAgentSwitchPreferences`, avoiding
  premature fallback before document hydration) so higher
  source permissions never carry over, omits `agentConfigId` from turn inputs
  when targeting daemons without `sessionAgentSwitch`, shows the next message's
  target with an inline Revert action above the prompt, retires any live ACP
  process on execution, starts a fresh native session
  without passing the old `acpSessionId`, atomically commits `SessionMeta`, and
  records an `agent_switched` notice divider that bounds `Edit & Resend` and
  `Fork` to subsequent turns. Keep the Role's real
  availability so a stale binding stays visible but cannot be selected. The
  Role's INSTRUCTION is not applied, because a prompt prefix belongs to the
  first turn of a session the Role creates. The row is NOT gated on
  `isEmptyConversation`: those values stay changeable for the whole
  conversation. An unsent explicit selection (including None) lives in
  session-keyed app state rather than the composer component: top-level
  navigation unmounts that component, and one shared override slot also makes
  selecting a Role in a second Session erase the first Session's identity. On
  send, freeze `agentRoleId` (null for None) plus `agentRoleRevision` into the
  Turn `inputConfig`; the latest accepted/queued Turn is the synchronized
  authority on remount and supersedes a draft made against an older Turn. A
  session-keyed last-known durable snapshot may bridge the empty document while
  that remount hydrates, but it is never an authority: replace it as soon as the
  document is ready. Keep the known logical Turn lineage as its supersession
  fence: queue promotion, deletion, reordering, and older history backfill are
  not newer Turns; consume a draft only when the authoritative current Turn
  moves to a previously unseen key. A composer edit of a queued Turn selects in
  its own scope keyed by the row (run-config draft target and Role choice),
  seeded from the row's frozen values, so the Session's unsent choices survive
  the edit ([queue edit](../../specs/message-queue.md#editing-in-the-composer)). Role
  selection and Turn submission stay disabled until the Session document is
  ready because its transient provider defaults are not a valid run config.
  Programmatic Turns inherit the current
  Role only after their final run-config overrides are applied; if an override
  breaks a non-Plan value the Role pins, freeze explicit None. Independent Plan
  is a per-turn override: valid boolean `plan_mode` toggles and legacy
  `collaboration_mode` default/plan switches retain the Role, revision, snapshot,
  and memory. Selecting the Role still seeds its saved Plan value; dispatch uses
  the actual composer/override value, without rewriting the Role catalog. Missing
  or invalid Plan values still fail matching. Permission-based Plan (`modeId`
  or permission options) remains a pinned permission, not this exception.
  A legacy/non-composer Turn with both fields absent inherits the most recent
  explicit selection; only `agentRoleId: null` means None. Keep unsynced catalog
  rows and not-yet-hydrated Session docs in the unknown state — neither may
  turn a durable Role into explicit None. If the catalog row is still unknown,
  an unsent manual run-config edit freezes explicit None for the outgoing Turn,
  so programmatic fallback cannot reattach a stale Role or its memory binding.
  Session provenance remains the legacy fallback when the selected Turn
  predates these fields; never rewrite `SessionMeta.agentRoleId`, which records
  creation provenance only.
  `isAgentRoleRunConfigApplied` is the shared value rule;
  `isComposerAgentRoleApplied` is that rule plus the landing's agent check. With Roles to pick it is a submenu of
  `None` + the Roles bound to the machine the chat will start on (a Role's
  `machineId + agentConfigId` are exact, so a Role from another machine could
  only move the chat or fall back) beside a pane stating what the highlighted
  one runs; with NO Roles the row's VALUE is the create action instead, and the
  editor opens seeded from the composer's current configuration
  (`buildAgentRoleFormValueFromRunConfig`) — "save what I am about to run" is
  why that entry point is here at all, and the new Role is SELECTED as soon as
  the composer can offer it — creating from here means "use this now". That is
  deferred, not immediate (`resolvePendingAgentRoleSelection`): the write
  resolves on durability while the catalog snapshot arrives on its own tick, so
  the Role is not in the list at that moment; and a Role bound to another
  machine is given up on rather than followed there. `None` clears the NAME, not the
  configuration: the values the Role seeded are the user's own now, and rolling
  them back would undo choices they never asked to undo. An unavailable Role
  stays listed and disabled with its reason, `machine_offline` included, since
  no machine heading carries it here. `AgentRoleDetailPane`
  (`sessions/agent-role-detail-pane.tsx`) is the ONE pane that reads a Role, and
  the `@` mention menu renders the same one — a Role is the same object on both
  surfaces, and describing it twice is how the two drift (the mention menu's own
  generic rows had already drifted: they printed the stored ids raw and labelled
  the permission mode "Reasoning"). Each host passes the subject and sizes the
  box; the mention menu also passes `machineLabel`, because that list spans
  machines while the composer's is one machine by construction. It resolves each stored id
  against the BOUND agent's capabilities, so a Role reads in that agent's own
  wording ("Full access", not `agent-full-access`), and it shows ONLY what the
  Role pins — `resolveConfigOptionValue` would fall back to the agent's current
  value and print a reasoning level the Role never chose. Each pinned value is
  ONE line: `glyph label ……… value`, the same row grammar as the Agent / Model /
  Reasoning rows this submenu opened from, so the pane reads as a continuation
  of that menu rather than a second vocabulary. The label sits at the glyph's
  own size — it names the glyph, it does not compete with the value — and the
  value is pushed to the right edge, which aligns the column without a fixed
  label width that no single width could give across locales. A value that
  outruns the line elides rather than wraps, and a model id elides at the START
  (`claude-opus-5` vs `claude-sonnet-5` differ in the tail). The permission's DESCRIPTION is
  deliberately absent: a sentence about what one value allows belongs to the
  Role editor, not to a scan of what is pinned. Its machine is passed
  in rather than looked up, so the pane stays renderable without the workspace's
  machine-visibility context. The two-pane submenu has a fixed 14rem height so
  previewing another Role does not resize it; its panes scroll independently.
  The compact list grows with its content up to 14rem. Create stays at the bottom
  of the Role list pane while its rows scroll; it has no separator above it. The detail pane's header flows
  into the pinned values without a divider. The parent, permission, and Role
  menus retain the shared `@lody/ui` popup inset; neither list compensates for
  it with custom horizontal margins. The Role editor is a Dialog and is
  therefore hosted by the composer, NOT inside menu content, where it would unmount with
  the menu the moment it opened; `AgentRoleEditorDialog` is the one editor,
  shared with Settings.
  Picking a Role flows through the SAME preference channel as that agent's
  remembered defaults (`useAcpSessionConfigSelectionState`), never a second
  apply path — so a pinned value the agent no longer supports falls back visibly
  there instead of being forced in. That channel is a PURE DERIVATION: user
  edits are the only stored selection state, and effective values resolve per
  render (user edit > runtime baseline > turn preference > capability default;
  a full runtime snapshot owns the non-user config table). Existing-session knob
  edits, including explicit Fast off, live in a sparse account/workspace/session/
  target-scoped draft. A successful local send consumes only its captured field
  generations; remote Turns and navigation preserve unsent edits. Returning to the
  same target restores its draft. Confirmed deletion and account teardown invalidate
  stale callbacks. See [private run-config drafts](../../specs/session-run-config-drafts.md).
  `useAcpSessionConfigSelectionState` chooses edit storage through a
  discriminated `storage` union (`'local' | 'landing-draft' | 'session-draft'`),
  and every storage mode shares one pure edit reducer (`applyAcpSessionConfigEditTable`
  in `lib/acp-session-config-selection.ts`) for per-model option migration.
  Chat Landing's unsent run-config edits and discriminated Role draft live in
  `chatLandingRunConfigDraftsAtom` (mutated solely via
  `updateChatLandingRunConfigDraftAtom`) keyed by `chatLandingDraftKey` and per
  `${machineId}:${agentId}` target so desktop route unmounts preserve explicit
  model, reasoning effort, mode, and option selections through first send;
  reads fence purely without mutating the store so transient remount frames
  (`targetKey === null` or unhydrated Role catalogs) never wipe stored edits.
  Accepted sends, embedded-landing unmounts, and account teardown clear them;
  keep this store separate from `sessionRunConfigDraftsAtom`, whose entries
  `doc-meta.ts` probes as persisted session docs. Child-tab drafts persist
  resolved selections on `DraftSessionTab` and merge flat overrides over
  per-model agent defaults through `overlayFlatAcpSessionConfigPreferences`.
  Every accepted manual send (landing, child-tab draft or existing Session)
  records its run config through `learnAgentStartDefaults` as that Provider's
  device-local start values and as a Recently used entry, because a person who
  fixes a permission inside a conversation wants the next one to start that way.
  Scheduled saves and Role-applied Turns are not learned (a Role's values are
  the Role's), and planning never becomes a start value: `plan_mode` and
  `collaboration_mode` are dropped and a `plan` permission keeps the one learned
  before it. The Provider's synced `sessionDefaults` win over learned values for
  whatever they name; the permission menu's "Use for new conversations" row and
  the Agent settings "Default permission" field write `sessionDefaults.modeId`
  or the `_permission` option through `lib/agent-permission-default.ts`, and
  never offer Plan.
  Never reintroduce a
  reducer that stores the resolved selection or an effect that reconciles it —
  two dispatches disagreeing about a runtime-omitted key plus options rebuilt
  from the selection was a synchronous #185 render loop on session open. The footer names a Role only while
  `isComposerAgentRoleApplied` still holds (`lib/composer-agent-roles.ts`):
  every non-Plan pin matches, and independent Plan may be overridden as above.
  Moving another pinned knob takes the name away
  rather than clearing the preference, which would re-seed the value just
  changed. With a Role selected the TRIGGER carries the Role and nothing else,
  and the model/reasoning/permission/Plan/Fast values render beside it as inert
  dimmed text. Changing a pinned non-Plan value by hand unnames the Role;
  independent Plan remains adjustable inside the menu. Permission is pinned
  when present
  (`doesAgentRolePinPermissionMode`), so `DesktopPermissionModeButton` is not
  rendered at all while a Role that pins it is selected — but it STAYS a button
  when the Role pins nothing there, because an agent with no permission control
  leaves a Role nothing to own and hiding the knob then would remove one the
  Role never had. The composer's preference NAMES a Role rather than holding a
  copy: editing one bumps its `revision`, which rides in `preferenceRevision`,
  so the composer re-seeds from what the Role says NOW — a captured copy would
  keep running the old values under the edited Role's name, and a deleted Role
  simply stops resolving. A warning-tone pinned mode (full access / skip permissions)
  keeps its amber shield in the face and in the detail pane: the rest is quiet
  because the Role decided it, but that value no longer has a button carrying
  the warning. `resolvePermissionModeFace` (`lib/permission-mode-face.ts`) is
  the one rule for what permission even IS on a given agent — an explicit
  `_permission` option, a legacy ACP mode, or a plain mode selector standing in
  — shared by the button, the face, and the Role detail pane. The pane takes
  only its `source` from that rule: the face RESOLVES a value, and resolution
  falls back to the agent's current one, which the pane must never present as
  something the Role pinned.
  Mobile (`MobileSessionRunConfig` → `MobileRunConfigSheet`) has the same Role
  row, in the same place — above Agent — as an ordinary `MobileInlinePicker`,
  with no detail pane and no edit: a phone row cannot carry the binding a Role
  authorizes, so the binding is read on desktop or in Settings. It DOES offer
  create, as the last entry in the list. The row renders whenever the caller
  passes `agentRoles`, even with none to list — the row then reads `None` and
  its list is the way to make the first one, which is what the desktop row does
  too; hiding it made the control look absent. `None` still leads the list and
  an unavailable Role is still listed, disabled, with its reason (from the
  shared `AGENT_ROLE_UNAVAILABLE_REASON_KEYS`).
  `useSessionPendingConfig` bridges a locally held send's frozen run config and
  Role into the same selection inputs while attachments prepare. Its per-session
  subscription reads the latest entry identity, so progress does not rebuild the
  selector catalog. Explicit next-draft edits still win, and an older turn's
  runtime snapshot is suppressed until the held turn becomes a history/queue
  source. Both representations use the same logical Turn fence. A landed history
  entry remains the temporary source while its rendered document snapshot catches
  up; cancellation has no landed entry and releases the source. A newer durable
  Turn permanently supersedes an observed older local source. Config controls keep
  their normal faces while submission locks their menus or sheet, including models
  exposed only through ACP config selectors. Intent: [attachment send boundary](../../specs/session-files.md#61-send-boundary).
  The Role editor is a Dialog, so every composer hosts it outside its menu /
  drawer — and the in-session one mounts it only while OPEN, because it reads
  machine visibility and the composer must stay renderable in hosts that do not
  provide that context. The collapsed
  `MobileRunConfigButton` face is unchanged: it shows the agent icon + model +
  reasoning, which stays true whether or not a Role set them. Neither the Role pane nor
  the `@` mention pane shows a private/workspace badge: every Role offered is
  one this user may run, so visibility changes nothing about accepting it and is
  a Settings concern. The remembered Role rides in
  `chatLandingDefaults.agentRoleId` on Chat Landing and
  `DraftSessionTab.agentRoleId` in a non-empty child-tab draft. It is restored
  only once the workspace catalog can answer — before that, "not in the list"
  means "not loaded yet", so the stored id must not be overwritten with null.
  `SessionMeta.agentRoleId`/`agentRoleRevision` record provenance only.
  Configuration-source caching retains detached tail metadata, memoized by weak
  message identity, and lazy index rows for older user turns. This preserves array
  reuse without retaining evicted message bodies. The [streaming-cost decision](../notes/implemented/bug-fix/2026-09-16-streaming-cost-scales-with-conversation-length.md)
  explains the full tail configuration and lazy historical-source distinction.
  A Role also appears in **Recently used**, because a Role IS one of those whole
  combinations: the record carries `agentRoleId`, that id is part of
  `getRecentRunConfigKey` (the same knobs picked by hand are a DIFFERENT entry —
  a Role also carries its instruction and its provenance), the row leads with
  the Role's mark and name, and picking it re-applies the ROLE rather than
  replaying its values. `buildRecentRunConfigItems` drops a Role entry whose
  Role is not in the passed `agentRoles` — a Role never falls back, so a deleted
  or unavailable one must not quietly re-run as loose values.
  Run config has two durable authorities. A user Turn freezes what executes in
  its `inputConfig`; `resolveSessionConversationConfig` reads the latest accepted
  or queued Turn. ACP `config_option_update`/`current_mode_update` events update
  the separate shared `SessionDoc.acpRuntimeConfig` baseline, causally fenced by
  the driving `userTurnId`. The composer checks that identity against indexed
  configuration sources, so unloaded message bodies cannot discard a valid runtime
  baseline and revive an older Plan request. A queued Turn and a newer accepted Turn
  always beat an older runtime event. Apply that shared baseline only to composer fields the
  local user has not edited; local unsent choices remain a private draft until
  send freezes them into a Turn. Never infer runtime config from a permission
  click or its history outcome: consent is not proof that the agent applied the
  change, and click-local state does not synchronize collaborators. Explicit
  execution actions (Implement Plan, Create PR, Commit & Push, conflict/CI/review
  fixes) are different: they create a new user Turn and must freeze a supported
  non-Plan mode into that Turn's `inputConfig`; they still must not mutate local
  composer state as a substitute for agent-confirmed runtime projection.
  Sending does not require a `sessionConfiguration` capability: [#2185](https://github.com/LodyAI/Lody/pull/2185)
  reverted confirmed-revision admission because it blocked existing execution machines.
  [#2211](https://github.com/LodyAI/Lody/pull/2211) fixes the demonstrated Plan hydration
  case through indexed Turn identity while retaining legacy behavior.
  `DesktopMachineMenu` is the matching elevated machine picker used by chat landing.
  Both render on the app-wide `Menu` surface (color-mix bg + layered
  float shadow). The old bottom bar row is gone: machine name + workdir badge moved to
  `SessionHeaderMenu` (`machineName` prop). Mobile keeps the single
  `MobileSessionRunConfig` button + sheet.
  Images and files stay as local drafts until Send. Oversize images
  (>5 MiB; JPEG photos up to 50 MiB stay images and are compressed at Send)
  degrade to files. On Send the composer hands the
  complete input to the shared send admission and clears. A send with unready
  attachments is held in the workspace runtime's memory, and its pending row owns
  progress, retry, and cancellation. Existing-session direct/queue/guide and new
  or child-session sends share this boundary, including attachment-only input.
  Same-session text waits behind a held send. A held new conversation's metadata
  is an in-memory placeholder until its first turn is written. Held sends do not
  survive the page; leaving asks first.

The workspace Effect owner joins upload, local handoff, store borrows, and warmup
cleanup before closing their dependencies. Successful attachment receipts survive
retry; cancellation prevents stale completion from publishing history. Desktop
same-machine files still use `localProjects.sendSessionFileLocal`, including its
existing cloud fallback and backfill policy. Permanent local references remain a
[separate proposal](../../specs/local-attachment-references.md).

See the [draft Spec](../../specs/session-files.md) for ownership, accepted loss,
and acceptance boundaries. Implementation and deterministic tests do not establish
packaged-device or native-mobile-shell acceptance.
