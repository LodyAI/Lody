# Harness map

| Component                                            | Responsibility                                                                      |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `electron-harness.ts`                                | Isolated Electron/CLI process lifecycle, crash watchdog, logs, traces, and teardown |
| `resource-probe.ts`                                  | Structured main, renderer, DOM, CPU, and memory snapshots                           |
| `world-utils.ts`                                     | Stable artifact paths, port reservation, and cleanup assertions                     |
| `../harness/fixtures.ts`                             | Playwright Test worker/test fixtures, warm worker pool, and artifact retention      |
| `../harness/desktop-app.ts`                          | Bridge-backed agent/project seeding and shared desktop interactions                 |
| `../harness/desktop-target.ts`                       | Desktop targets: per-composition workspace entry, `oss-local` by default            |
| `../harness/scripted-acp-server.ts`                  | In-process HTTP controller for `fixtures/unified-acp.mjs` (one-shot and interactive multi-step ReAct turns + ACP permission modes) |
| `../harness/bot-llm-simulator.ts`                    | Stateful, non-idealized, non-destructive Bot Coordinator / Child Worker / Trigger ACP+MCP simulator                                 |
| `../harness/interaction-perf.ts`                     | Authored user action -> observable response latency attribution, long-task deltas, and baseline regression evaluator                |
| `../harness/failure-index-reporter.ts`               | Playwright reporter writing `failure-index.json` for video rendering                |
| `../harness/git-fixture.ts`                          | Fast synthetic Git repository builder                                               |
| `fixtures/synthetic-review-repository.ts`            | Deterministic large Git diff fixture                                                |
| `pages/onboarding-page.ts`                           | First-run user interaction and local bootstrap contract                             |
| `pages/desktop-window-cache-page.ts`                 | Auxiliary renderer readiness and IndexedDB cache-namespace evidence                 |
| `pages/review-page.ts`                               | Review-panel project setup and observable diff interactions                         |
| `pages/session-page.ts`                              | Deterministic ACP conversation and Stop lifecycle                                   |
| `pages/load-session-page.ts`                         | Synthetic persisted-session load seeding and warm-reopen usability                  |
| `pages/work-session-page.ts`                         | Worktree Session, terminal, deletion, and cleanup contract                          |
| `pages/agent-role-page.ts`                           | Agent Role settings, accepted invocation evidence, and cleanup                      |
| `pages/agent-provider-lifecycle-page.ts`             | Invalid draft, rollback, two-Provider dispatch, revisit, and deletion               |
| `pages/bot-page.ts`                                  | Bot beta-flag activation, desktop `BotNeedsYouDeck`, inline question, Kanban, and `BotChatsHost` helpers |
| `pages/context-copy-page.ts`                         | Visible copy anchors, Markdown prefixes, streaming, and isolation                   |
| `pages/mcp-catalog-editing-page.ts`                  | MCP catalog editing, state toggles, reopen checks, and deletion                     |
| `pages/mcp-catalog-page.ts`                          | MCP settings, Turn selection, ACP startup, and cleanup                              |
| `pages/add-local-folder.ts`                          | Project-menu Add folder answered through the system folder dialog                   |
| `pages/project-lifecycle-page.ts`                    | Local project picker, sidebar, catalog, and removal lifecycle                       |
| `pages/project-reopen-page.ts`                       | Two-project switching and duplicate catalog identity checks                         |
| `pages/session-queue-page.ts`                        | Queued follow-up removal and ordered ACP dispatch evidence                          |
| `pages/turn-lifecycle-page.ts`                       | Permission approval, crash release, restart reopen, and ordered dispatch evidence   |
| `pages/session-management-page.ts`                   | Session metadata, Archive restore, history, and deletion                            |
| `pages/session-relation-lifecycle-page.ts`           | Archive cascade, containment deletion, provenance, and hydration isolation          |
| `pages/session-read-state-page.ts`                   | Unread state, sidebar navigation, and two-Session cleanup                           |
| `pages/session-fork-page.ts`                         | Native ACP fork, origin, worktree, and source isolation                             |
| `pages/session-agent-switch-page.ts`                 | Two-Provider setup, switch Revert, sanitized handover, Fork/Edit boundary gates     |
| `pages/session-goal-page.ts`                         | Goal state machine, Session isolation, revisit, Archive, and wire evidence          |
| `pages/settings-appearance-page.ts`                  | Theme commit, live preview, cancellation, and persisted state                       |
| `pages/shortcut-page.ts`                             | Default shortcuts, cross-window rebinding, renderer reload, and digit tabs          |
| `pages/sidebar-footer.ts`                            | Opening Archive through the sidebar footer's More menu                              |
| `pages/sidebar-search-page.ts`                       | Query variants, rename reindexing, UI revisit, Archive, and cleanup                 |
| `pages/text-attachment-page.ts`                      | Picker cancel, multi-turn history, UI revisit, Archive, and isolation               |
| `fixtures/work-session-fixture.ts`                   | Synthetic Git workspace and scripted ACP evidence                                   |
| `fixtures/agent-role-fixture.ts`                     | File-signaled scripted ACP and Role execution evidence                              |
| `fixtures/agent-provider-lifecycle-fixture.ts`       | Invalid command plus two Provider variants and ACP dispatch evidence                |
| `fixtures/agent-provider-lifecycle-scripted-acp.mjs` | Deterministic edited and alternate Agent Provider runtime                           |
| `fixtures/context-copy-fixture.ts`                   | Rich Markdown, protocol observations, and two-Session boundaries                    |
| `fixtures/context-copy-scripted-acp.mjs`             | Deterministic completed and user-cancelled context-copy turns                       |
| `fixtures/mcp-catalog-editing-fixture.ts`            | Synthetic editable MCP catalog values                                               |
| `fixtures/mcp-catalog-fixture.ts`                    | ACP and stdio MCP process evidence                                                  |
| `fixtures/project-reopen-fixture.ts`                 | Two isolated Git repositories for duplicate and switching checks                    |
| `fixtures/session-management-fixture.ts`             | UI-created Session identity and deterministic ACP command                           |
| `fixtures/load-session-fixture.ts`                   | Bounded large-message load profile and persisted-session seed                       |
| `fixtures/load-scripted-acp.mjs`                     | Deterministic ACP responses sized from the load prompt                              |
| `fixtures/session-relation-lifecycle-fixture.ts`     | Synthetic containment, provenance, and cold-cache metadata                          |
| `fixtures/session-read-state-fixture.ts`             | Two UI-created Session identities and deterministic ACP command                     |
| `fixtures/session-queue-fixture.ts`                  | File-signaled queue ACP event and release evidence                                  |
| `fixtures/session-queue-scripted-acp.mjs`            | Deterministic held and completed queue turns                                        |
| `fixtures/turn-lifecycle-fixture.ts`                 | Turn lifecycle ACP event log: prompt modes, processes, and permission outcomes      |
| `fixtures/turn-lifecycle-scripted-acp.mjs`           | Deterministic permission request, mid-prompt process exit, and marked replies       |
| `fixtures/session-fork-fixture.ts`                   | Synthetic Git repository and retained per-scenario fork ACP events                  |
| `fixtures/session-fork-acp.mjs`                      | Fork-capable deterministic ACP provider                                             |
| `fixtures/session-agent-switch-fixture.ts`           | Two-variant scripted ACP driver and sanitization assertions for mid-session switch  |
| `fixtures/session-agent-switch-scripted-acp.mjs`     | Deterministic Provider A (thought/tool) and held Provider B ACP runtime             |
| `fixtures/session-goal-fixture.ts`                   | Two-Session goal capability, controls, prompt metadata, and snapshots               |
| `fixtures/session-goal-scripted-acp.mjs`             | Deterministic goal state machine and Session-isolated ACP evidence                  |
| `fixtures/sidebar-search-fixture.ts`                 | Three named UI-created Session identities and scripted ACP command                  |
| `fixtures/text-attachment-fixture.ts`                | Two Session identities, local text path, and scripted ACP command                   |
| `fixtures/synthetic-text-attachment.txt`             | Synthetic local text attachment payload                                             |

The harness passes only an explicit environment allowlist into Electron. Linux
runs under `xvfb-run`, so both its `DISPLAY` endpoint and generated `XAUTHORITY`
file must cross that isolation boundary.
