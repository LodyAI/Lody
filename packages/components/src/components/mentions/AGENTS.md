# src/components/mentions

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Mention sources on `src/ui/mention`. Files: [README.md](README.md).
Pipeline background: [ui-mentions.md](../../../../../.agents/docs/ui-mentions.md).

## Triggers, menu, and candidates

- `@` reaches every mention type through the two-level menu. Skills keep their
  direct `$`/`￥`/`¥` menu, `/` and `、` open commands directly, and `#` opens no menu but
  keeps hydration, so pasted `#123` still expands before send.
- `enableAtMentions` is the ONE list of what `@` reaches, gating both trigger
  registration and mounting `<Mention>`; every source with its own `enabled`
  rule (sessions: having any) belongs there too. Placeholder hints advertise `$`
  only when Skill mentions are enabled.
- Main desktop menus follow the caret and prefer above while a heading and row
  fit; inline/dialog menus prefer below and flip to fit. All cap/scroll within
  available room and `var(--mention-input-width)`. The mobile dock stays above the frame.
- `insertText` keeps its prompt form (`@path`, `#123`, `$token`, `/cmd`).
  Directory rows carry `navigateText` (`@dir/`, suppressed inside that folder)
  and `insertText` (`@dir`); slash-delimited `@` paths stay in Files and step
  back via `resolveFilePathNavigateBack`.
- `getCandidates` stays lazy; bare `@` ranks nothing. File menus index/search
  in a Worker, cancel stale work, and publish current-source results only; no
  UI-thread fallback. Aggregate results are capped; Roles list all readable entries.
- Issues and PRs rank over their own slice of the shared cache, partitioned once
  by `useMentionCategories`. Only workspace-linked GitHub repositories enable
  Issue/PR mentions; unlinked local remotes and `repo_not_linked` /
  `installation_not_found` / `repo_not_authorized` token responses hide both
  categories. Inline list blocks (`groupLabel`, `message`, `notice`) keep
  `flexShrink: 0` so wrapped copy scrolls instead of overlapping neighbouring
  rows.
- Files, Sessions, Roles, Issues, and PRs use vendored VS Code `scoreFuzzy`
  with source ordering. Skills rank alone; typed slash queries merge Commands
  and Prompt Shortcuts after source gates.
- Typed `@` results rank across categories: selectable rows first, Agent Roles
  next, then descending fuzzy score. Category links follow matching rows.
- Side panels render neutral `MentionCandidateDetail` fields with i18n'd text
  (never raw enums), or `sessions/agent-role-detail-pane.tsx` for
  `detail.agentRole`. Desktop second-level and detail views lock to 280px
  height within available room; `hasDetail` categories reserve 536px width when
  loading or empty.
- Lazy work is `MentionCategory.activation`; category navigation starts its
  destination synchronously through `MentionItem.onMentionNavigate`, while
  `selectMentionViewActivations` covers typed/pasted prefixes, direct triggers,
  and aggregate views. Both share the menu's once-per-menu-open latch; the menu
  stays source-agnostic and shared sources reuse one `sourceKey`.
- Activation loads missing data without revalidating fresh entries: Issues
  and PRs gate on `ISSUE_PR_FRESH_FOR_MS`, `fetchedAtMs` persists in the cached
  entry, and only explicit gestures pass `refresh({ force: true })`. An unasked
  source reports `loading`, never `ready` with zero rows. See
  [ui-mentions.md](../../../../../.agents/docs/ui-mentions.md#activation-is-not-revalidation).
- Skills are the exception to lazy activation: a composer with a skill source
  preloads its catalog in the background, shares one in-flight load per cache
  key with other hooks (including before-send expansion), and seeds the first
  paint from the memory cache, so `$` and `@skill:` read a warm list instead
  of starting a scan on open. The menu still reports `loading` until that first
  cache entry or result arrives.
- The file index loads only on Files activation or an `@` in the draft. Remote
  projects use `local-project/search-files` after checking the
  `localProjectFileSearch` capability, falling back to the full list only for
  older daemons.
- File fetch accounting follows [its contract](../../../../../specs/mention-file-fetch.md).

## Hydration and drafts

- Hydrators only add ranges for known tokens/items, preserve existing external
  `pasted_text` ranges, and must record a `kind`. Hydration latches the first
  NON-EMPTY text, not the first render's.
- Composers persist narrow `PersistedMentionRange` entries with drafts and
  restore them via `PersistedMentionHydrator` before text fallback;
  `mergeHydratedMentions` rejects any range that overlaps an existing one.
- Composers that swap drafts in place must pass `draftKey`; the reset runs during render.
- Locale files are flat dotted-key maps: i18next runs `keySeparator: false`.
- `vscode-fuzzy-score.ts` is vendored: keep Microsoft's copyright header, the
  adjacent MIT license, and the generated third-party attribution when updating
  it.

## Before-send expansion and transcript

- `useMentionPromptExpansion` owns before-send rewrites (`expand` /
  `getRewrites`). Composer copy reuses them via
  `getExpandedClipboardTextForSelection` (session → `[@Title](lody://session/…)`,
  not `@slug`). Rewritten: `REWRITTEN_SPAN_KINDS`; else verbatim.
- The transcript chip comes from `MessageTextSpan.mark`, FROZEN at send time,
  never resolved from the catalog at render. A span field must be declared in
  BOTH `sanitizeMessageTextSpans` and the strict `MessageTextSpanSchema`.
- `agent_role` is the one span kind the message COPY button collapses back to
  its label (`getCopyTextFromMessageItems`); edit-and-resend still reads the
  expanded text through `getTextContentFromMessageItems`. Both chip surfaces
  read one kind → glyph and colour table (`mention-chips.tsx`).

## Skills

- `$` tokens must stay whitespace-free; hydration scans from `$` to the next
  whitespace. Known tokens expand to `use /token [Skill Path](path)` — project
  skills with their project-relative `SKILL.md` path, home-scoped (`global` +
  `system`) skills with the CLI-provided absolute path — ordered project →
  global → system (`compareProjectSkillScope`).
- Paste restores only exact expansions from the destination picker.
- `$` candidates come from `useProjectSkills`, not Codex's runtime registry. One
  CLI `list-global-skills` home scan returns the `global` and `system` scopes,
  each filtered by the provider's `getRegisteredGlobalSkillDirs` /
  `getRegisteredSystemSkillDirs`; `~/.agents/skills` is a provider-specific
  alias, never a universal fallback. The scanner handles flat and catalog
  layouts. Bound Codex-magpie mentions include the gateway's two Magpie entries.
- A registered entry mapping to no dir (`deepagents`) keeps its empty whitelist;
  an unregistered agent type gets `null` (an empty `Set` filters everything).

## Sessions

- `useSessionMentionItems` is the single owner of the mentionable-session list,
  reading child-inclusive `allActiveSessions`, not `sessionListAtom` sidebar
  rows; archived and own sessions stay excluded. Project scope is a menu-only
  filter over that complete list — never scope hydration, expansion, drag
  insertion, slug resolution, or child-session addressing.
- A session mention commits as plain `@<title-slug>` (no `session:` marker); the
  range carries `sessionId`, and expansion rewrites to
  `[@Title](lody://session/<id>?workspace=<id>)`. Paste converts same-workspace
  resource links or app-origin URLs unless Cmd/Ctrl+Shift+V. No range → send
  verbatim; never resolve a slug; hydration skips known file tokens.
  Contract: [deep links](../../../../../specs/deep-links.md).
- Slugs resolve through the live list, then a synchronous `localStorage` slug →
  id map registered in `lib/clear-local-cache.ts`; skip unchanged writes.
- A session dragged from the sidebar or a session tab onto a chat surface
  becomes a mention; the drop must be a REAL range, not `@<slug>` text: use
  `mentionActionsRef.insertSessionMention(sessionId)` (false for unknown, own,
  or already-mentioned). Draft and file/diff tabs are not mention sources. The
  conversation COLUMN paints ONE `ConversationDropOverlay` via
  `SessionMentionDropLayer`, never one per keep-alive tab page.

## Prompt Shortcuts

- Visible labels call a Prompt Shortcut a "Prompt". Its rows show one fixed glyph
  and no emoji; the stored emoji field stays in the schema for old rows.

## Agent Roles

- An Agent Role mention has the session mention's shape (plain `@<token>`; the
  RANGE carries `formatAgentRoleMentionValue`: Role id, plus machine for a
  multi-machine Role), but its rewrite is a reference naming only that id/machine,
  never an instruction to create a Session (root `AGENTS.md` owns MCP create/freeze). An
  unavailable or bare multi-machine Role stays plain text. Tokens come from
  `getAgentRoleTargetMentionSlug`, which Settings also shows; uniqueness uses them.
- A Role candidate's emoji REPLACES the category glyph
  (`MentionCandidate.iconEmoji`), defaulted through `getAgentRoleEmoji`, and its
  candidate sets no detail `title`. The committed range shows that emoji through
  `applyAgentRoleEmojiChip`, boxed to the icon slot and clipped; its agent
  config and machine ride on `AgentRoleMentionItem`.
- Role candidates pass visibility, then executability. Every composer may
  dispatch a Role to any authorized machine; there is no work-context pinning.
  List all readable Roles; disabled rows follow
  available matches with a reason below the name. Only available Roles can be
  selected, hydrated from text, or expanded before send; never fall back.

## [Slash Command Hub](../../../../../.agents/docs/ui-mentions.md#desktop-slash-command-hub)

- On `surface: 'session'`, all `⋯` conversation actions live inside `session-actions`
  and stay directly searchable from root `/` in English, Chinese, and Pinyin;
  `cat:role` stays below core config and `session-actions`, and status evaluates fresh via `getStatusGroup()`.
- Keep mid-sentence triggers safe (`hasBodyText` hides ACP commands; colon-only mid-sentence scopes;
  `⌘Z` config undo clears on any prompt edit), never let local scopes or actions hijack committed
  command mentions or exact-match ACP commands (e.g. `/status`, `/fork`, `/sleep`), and gate Cloud Machine power via `lib/cloud-machines.ts`.
- Pick frequency (`lib/slash-hub-usage.ts`) reorders typed results only within one match
  tier, and an exact ACP command stays first among exact matches.
- Option labels keep `fontWeight: 400` and semantic `@lody/ui` tokens; readable
  descriptions meet WCAG 2.1 AA (`colors.secondaryLabel` or higher, never `tertiaryLabel`).
