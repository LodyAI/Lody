# Internal client extensions

[中文](README.zh.md)

Extensions are product-owned and statically compiled. `builtins/catalog.ts` imports client definitions; manifests and machine catalog responses never authorize loading code. There is no third-party package installation, npm distribution, machine package sync, dynamic module evaluator, or public SDK compatibility promise.

The workspace host combines two sources: compiled client definitions (InstaBox, Worktrees, Aqua, Inline Attachments, Pulse and Feedback Triage) and authenticated daemon catalogs for machine-owned internal extensions (`instabox` and `feedback-triage`). Manifests may declare optional `author` (string or `{ name, url?, official? }`) and `stage` (`experimental | beta | internal | stable`) metadata for catalog cards. **Settings → Plugins** provides a host-level enable/disable switch for every compiled client definition (persisted per workspace and enforced via `AbortSignal` teardown) and opens each extension's preferences and diagnostics in a detail dialog. Machine-only entries remain visible even when disabled and never execute a client registry. Settings retains enable/disable, configuration, secrets and explicit workflow grant controls. Enabled owner-visible entries supply Role prompts and ACP provider metadata to the existing role and workflow catalogs, while registered machine tools enter Sessions through `lody-plugin-tools` rather than `manifest.mcpServers`. Grant issuance continues through the owning machine's authorized RPC; a catalog declaration alone grants nothing.

A declared `config` renders as settings rows: `settings-fields.tsx` draws every field with `@lody/ui` controls inside the settings `CompactSection`/`CompactRow` grammar, and a custom page draws itself the same way. An extension's page is therefore never a second design language of bare labels and browser controls.

With Developer mode and **Beta → Internal extensions** enabled, open **Settings → Plugins → Aqua** and toggle **Aqua Classic**. This light theme is a window-local preview: toggling it off, choosing a built-in appearance, or closing the workspace restores the host appearance. A theme declares its material paints as `tokens.paint` values that the host writes to documented `--lody-paint-*` root variables; component token groups read them, so themes never select host DOM and new components inherit the finish. Top-level `styles` remains for extension-owned markup, not themes. The [Aqua paints](builtins/aqua/index.ts) adapt [Igor Duca’s Aqua registry](https://github.com/igorfelipeduca/aqua/tree/d72926188b9b7259bd513f1502ba8c75e60a09df) under its [MIT license](builtins/aqua/LICENSE); the [theme-paint decision](../../../../.agents/notes/implemented/feature/2026-12-15-theme-paint-tokens.md) records the material contract and why selection stays window-local.

## Module map

| Module                                                 | Responsibility                                                                               |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `builtins/`                                            | Compiled product client definitions                                                          |
| `catalog-subscriber.tsx`                               | Workspace reads, machine catalog polling and workflow catalog publication                    |
| `workspace-catalog.ts`                                 | Authenticated machine metadata and control/query ports; no executable bytes                  |
| `client-host-provider.tsx`                             | Workspace admission, catalog reconciliation and independent teardown                         |
| `client-host.ts`                                       | Static registration, query invalidation, abort and retryable cleanup                         |
| `workspace-plugin-registry.ts` / `surface-factory.tsx` | Query, command, configuration and UI extension bindings                                      |
| `workspace-client.ts` / `workspace-resources.ts`       | Visible workspace projections and authorized resource reads                                  |
| `shell-surfaces.tsx` / `plugin-route.tsx`              | Sidebar, screen, project-page, settings and Session-panel surfaces                           |
| `../components/settings/plugin-inspector.tsx`          | Internal extension controls, lifecycle/fence diagnostics and portable workflow sharing entry |

## Lifetime and calls

Workspace admission owns registration. Disable, identity replacement and close abort that registration. Failed cleanup remains owned for retry; closing independent siblings still proceeds and errors are aggregated. Static client assets are compiled inputs, not downloaded bundles.

Machine queries and mutations select the enabled target machine's catalog generation and transport. Offline targets report `machine_offline`; unavailable or disabled target entries report `not_found`. There is no fallback to another machine. The Worktrees client page instead reads visible Session worktrees and uses the existing authorized project Git-state operation; it needs no daemon extension installation.

Screens use `/$workspaceName/p/$pluginId/$screenId`; `nav: "sidebar"` adds sidebar and Command Palette entries. Project pages have their own routes and switcher. Session panels use `?panel=<pluginId>:<panelId>`, beside the conversation or in a compact drawer. `lody.screens.setParams` changes active-screen search parameters.

Register a text editor with `lody.files.registerEditor({ extensions: ['.excalidraw'], Component: CanvasEditor })`. Suffix matching ignores case. The existing viewer passes `FileEditorProps` with `session`, `path`, the complete `text` and `active`. When `onChange` is present, call it with the full updated text to use the host’s save flow. Previewable text attachments are read-only and use their file name as `path`. Binary, paged and truncated content keeps its built-in viewer. The preview toggle returns to source.

Workspace editors can provide a file icon with `lody.files.registerEditor({ extensions: ['.board'], icon: 'board.svg', Component: BoardEditor })`. Declare the relative path in the manifest’s `assets` and supply its bytes through the installation’s asset reader. File trees, tabs and file mentions use the matching editor’s icon. If the editor has no icon or is disabled, the built-in mapping applies.

Prefer normalized `lodyQueries` for offline UI. `sessionSetAnnotation` and `projectSetAnnotation` accept `{ value }`, limited to 4 KiB UTF-8 JSON. The host chooses the extension namespace; summaries expose `annotations[pluginId]`.

For normalized workspace reads, [`workspace-client.ts`](workspace-client.ts) receives every change from the workspace store; their `refresh` callback is therefore a no-op.

Project configuration is keyed by machine, extension and project in workspace Flock. Cached reads do not require an online machine. Encrypted writes require current workspace write access and verified machine-owner or shared-project authorization. The complete configuration is limited to 16 KiB UTF-8 JSON; rejection preserves the prior value. Machine invalidation revisions refresh retained query caches without re-registering static client code.

With explicit `unstable.rawState` permission, `lody.unstable.readSnapshot` and `useUnstableLodySnapshot` return detached, recursively frozen projections capped at 512 KiB, including their envelope. Field names are not SemVer-stable. An unobserved hook does not open a source; the last subscriber releases the lease. [`raw-snapshots.ts`](raw-snapshots.ts) resolves the shared lease when subscribing, not during render: multiple consumers can render before either mounts. Source commits only mark the slice dirty; reading the external store starts snapshot materialization.

- `workspace-state`: `path: [collection, key, ...fields]` selects one visible entity from `sessions`, `projects`, `machines`, `roles`, `schedules`, or `rateLimits`. Local project and rate-limit keys are machine-qualified (`machineId:localProjectId`, `machineId:rateLimitEntryKey`).
- `project-state`: provide a visible project and nonempty field path. `session-meta` selects a single visible Session. `businessKey` is visible only to its creating plugin.
- `session-transcript`: request either 1–100 explicit `turnIds` or a recent `limit` of 1–100, not both. The host reads only that window from the Session's history reader.

`composer.beforeSend` receives the expanded execution text on the personal device, including applicable first-turn Agent Config, Role, and skill instructions. The user confirms the final replacement, not an intermediate draft. Escape, rejection, timeout, or an installation unloading during its hook stops the send. Scheduling a message signs a schedule declaration instead of submitting a member input.

`composer.inlineAttachments.configure` activates inline positioned image and file chips inside the composer when **Beta → Internal extensions** is enabled and **Inline Attachments** (default off) is turned on in **Settings → Plugins**. Preferences (`enabled`, `autoInsert`, `chipDetail`, `atMenuMode`) live under **Settings → Plugins → Inline Attachments** and abort cleanly when disabled or when Internal extensions is turned off.

`builtins/pulse` (disabled by default; opt in under **Settings → Plugins**) contributes the `/$workspaceName/p/pulse/overview` observability screen (weekly recap, live active runs, and per-session execution trace waterfall), an optional sidebar header row, and a session-header Trace drawer backed by bounded `lodyQueries` reads. Preferences (`showSidebarEntry`, `showSessionHeaderAction`, `defaultRange`, `sampleLimit`) live under **Settings → Plugins → Pulse**. The recap's turn sampling merges refetched pages by `turnId` and dampens active-session revalidation — see the [sampler-merge decision](../../../../.agents/notes/implemented/bug-fix/2026-12-29-pulse-sampler-turn-merge.md).

`builtins/feedback-triage` (disabled by default; opt in under **Settings → Plugins** on both workspace and target machine) contributes the `/$workspaceName/p/feedback-triage/deck` swipeable triage deck, a sidebar header entry with pending count, a workspace settings page for target Agent Role and custom swipe/reply prompt presets, and an enhanced transcript preview for `plugin__feedback-triage__upsert_card`. Its machine half stores deduplicated cards in `ctx.dataDir/triage.sqlite` and exposes `upsert_card`, `list_cards`, and `update_card` through `lody-plugin-tools`.
