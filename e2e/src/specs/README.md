# Desktop E2E specs

The active suite contains 42 scenarios: 6 `@P0` smoke journeys and 36 `@P1` deeper journeys.

Every spec runs against the real built OSS Electron desktop and bundled CLI via Playwright Test ([`playwright.config.ts`](../../playwright.config.ts)). Non-onboarding scenarios enter the workspace directly (`forceOnboarding: false`) and seed prerequisite agents/projects through the unpackaged `LODY_E2E=1` bridge (`window.__LODY_E2E_BRIDGE__`) backed by production atoms/commands, while simulating only external ACP wires through [`ScriptedAcpServer`](../harness/scripted-acp-server.ts).

| Spec                                                                       | Journeys                                                                                                                                |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [`agent-provider-lifecycle.spec.ts`](./agent-provider-lifecycle.spec.ts)   | `LODY-AGENT-001` custom command provider validation, CRUD, isolated dispatch, deletion                                                  |
| [`agent-role.spec.ts`](./agent-role.spec.ts)                               | `LODY-ROLE-001` Agent Role target freezing into a Session and cleanup                                                                   |
| [`bot-collaboration-ui.spec.ts`](./bot-collaboration-ui.spec.ts)               | `LODY-BOT-004` Team Bots isolation and cross-member collaboration settlement in `BotNeedsYouDeck`                                       |
| [`bot-dispatch-and-inbox.spec.ts`](./bot-dispatch-and-inbox.spec.ts)           | `LODY-BOT-002` Bot Inbox `BotNeedsYouDeck`, `replaces`/`turnState`, tucked inline questions, snooze guard, and reload persistence        |
| [`bot-group-chats.spec.ts`](./bot-group-chats.spec.ts)                         | `LODY-BOT-010` Bot group chats (`{workspaceId}:bc`), dual-view `BotChatsHost`, `<group_chat_members>` injection, and destructive delete |
| [`bot-kanban-and-child-gates.spec.ts`](./bot-kanban-and-child-gates.spec.ts)   | `LODY-BOT-009` Kanban dependency DAG, atomic dispatch, child Bypass default vs Ask domain permission gate, and ticket release           |
| [`bot-lifecycle.spec.ts`](./bot-lifecycle.spec.ts)                             | `LODY-BOT-001`, `LODY-BOT-005` Bot beta flags, filter, lists, settings, switching, child permission policy, and reset                   |
| [`bot-memory.spec.ts`](./bot-memory.spec.ts)                                   | `LODY-BOT-006` Lody Memory SOUL.md editing, MCP write/search, Git history, and sharing                                                  |
| [`bot-session-placement.spec.ts`](./bot-session-placement.spec.ts)             | `LODY-BOT-007` Bot child placement, links, full page, Today drag; `LODY-BOT-008` `Hand to Bot` handover and coordinator wake            |
| [`bot-triggers-panel.spec.ts`](./bot-triggers-panel.spec.ts)                   | `LODY-BOT-003` Schedule connector, Sweep preset, zero-token local Preflight deduplication, and routine vs decision receipts             |
| [`conversation-context-copy.spec.ts`](./conversation-context-copy.spec.ts) | `LODY-CONTEXT-001` Markdown context export across message boundaries and streaming cancel                                               |
| [`desktop-windows.spec.ts`](./desktop-windows.spec.ts)                     | `LODY-WINDOW-001` (`@P0`) multiple workspace windows sharing isolated sync caches                                                       |
| [`lifecycle.spec.ts`](./lifecycle.spec.ts)                                 | `LODY-SESSION-001` (`@P0`), `LODY-REVIEW-001`, `LODY-WORK-001` (`@P0`) lifecycle & cleanup                                              |
| [`mcp-catalog-editing.spec.ts`](./mcp-catalog-editing.spec.ts)             | `LODY-MCP-002` edit, disable, and re-enable workspace MCP catalog entry                                                                 |
| [`mcp-catalog.spec.ts`](./mcp-catalog.spec.ts)                             | `LODY-MCP-001`, `LODY-MCP-003` MCP catalog CRUD, per-turn dispatch, and cleanup                                                         |
| [`onboarding.spec.ts`](./onboarding.spec.ts)                               | `LODY-ONBOARDING-001` (`@P0`) first-run onboarding and cold restart cache isolation                                                     |
| [`project-lifecycle.spec.ts`](./project-lifecycle.spec.ts)                 | `LODY-PROJECT-001` add local project folder and safely remove from catalog                                                              |
| [`project-reopen.spec.ts`](./project-reopen.spec.ts)                       | `LODY-PROJECT-002` switch projects and preserve identity on reopen                                                                      |
| [`session-agent-switch.spec.ts`](./session-agent-switch.spec.ts)           | `LODY-SWITCH-001` in-place mid-Session Agent switch, sanitized handover, and action gates                                               |
| [`session-follow-up.spec.ts`](./session-follow-up.spec.ts)                 | `LODY-SESSION-005` (`@P0`) follow-up message in an idle Session                                                                         |
| [`session-fork.spec.ts`](./session-fork.spec.ts)                           | `LODY-FORK-001` fork completed Session to an independent git worktree                                                                   |
| [`session-goal.spec.ts`](./session-goal.spec.ts)                           | `LODY-GOAL-001` Session goal state machine, controls, and isolation                                                                     |
| [`session-management.spec.ts`](./session-management.spec.ts)               | `LODY-SESSION-002`, `LODY-SESSION-004` metadata, archive/restore, opener/child relations                                                |
| [`session-queue.spec.ts`](./session-queue.spec.ts)                         | `LODY-QUEUE-001`, `LODY-QUEUE-002` queue follow-up deletion and steer force-interrupt                                                   |
| [`session-read-state.spec.ts`](./session-read-state.spec.ts)               | `LODY-SESSION-003` mark Session unread and clear unread state on open                                                                   |
| [`settings-appearance.spec.ts`](./settings-appearance.spec.ts)             | `LODY-SETTINGS-001` preview, cancel, and commit appearance theme                                                                        |
| [`shortcuts.spec.ts`](./shortcuts.spec.ts)                                 | `LODY-SHORTCUT-001` (`@P0`), `LODY-SHORTCUT-002` rebinding, reload persistence, digit tabs                                              |
| [`sidebar-search.spec.ts`](./sidebar-search.spec.ts)                       | `LODY-SEARCH-001` sidebar search across three Sessions, rename reindex, and archive                                                     |
| [`text-attachment.spec.ts`](./text-attachment.spec.ts)                     | `LODY-ATTACHMENT-001` local text attachment across turns, reopen, and Session isolation                                                 |
| [`turn-lifecycle.spec.ts`](./turn-lifecycle.spec.ts)                       | `LODY-TURN-001`..`LODY-TURN-005` permissions, agent crash, cold restart, and SIGKILL resume                                             |
