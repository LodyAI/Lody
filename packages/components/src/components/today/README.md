# Today

Daily outline notes ([Spec](../../../../../specs/today-outline.md)).

| File                                                          | Role                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `today-page.tsx`                                              | Full-page route surface                                                                                                                                                                                                                                                                      |
| `today-pinned-column.tsx`, `use-open-today.ts`                | Column pinned beside the sidebar; `use-open-today.ts` opens a day in it or as the page                                                                                                                                                                                                       |
| `today-window.tsx`                                            | Desktop standalone Today window (route `$workspaceName/today-window`): pin keeps it on top                                                                                                                                                                                                   |
| `today-view.tsx`                                              | Day stream shell: calendar, member menu, surface, picker, drag layer; window-top toolbar                                                                                                                                                                                                     |
| `today-day-section.tsx`                                       | One day: lazy page store, rows with inline mentions, to-do checkboxes, the trailing "+" row; 200+ visible rows are virtualized                                                                                                                                                               |
| `today-breadcrumb.tsx`                                        | Focus view breadcrumb ("Today › date › ancestors"); the view and its node menu live in `today-view.tsx`                                                                                                                                                                                      |
| `today-selection-bar.tsx`                                     | Floating actions of a block selection (to-do step, Convert to task, Move to today, Copy, Delete); a bullet click selects, so also its menu                                                                                                                                                   |
| `outline.stylex.ts`                                           | Outline geometry shared by rows and the surface (the fold toggle's overhang)                                                                                                                                                                                                                 |
| `today-stream.ts`                                             | Which days show, local date and midnight math                                                                                                                                                                                                                                                |
| `today-session-mention.tsx`, `today-session-status.ts`        | Inline conversation and member mentions; a conversation's sidebar-derived status                                                                                                                                                                                                             |
| `today-mention-picker.tsx`, `today-members.ts`                | The `@` picker (All / People / Conversations) and the workspace members it and member mentions read                                                                                                                                                                                          |
| `today-mention-status-menu.tsx`                               | Status menu a mention's icon opens (`useSessionActions`)                                                                                                                                                                                                                                     |
| `today-dnd.ts`                                                | Drop projection for node and sidebar drags                                                                                                                                                                                                                                                   |
| `today-convert-dialog.tsx`, `today-convert-dialog-header.tsx` | Convert to task: desktop dialog under a breadcrumb header, or on a phone a near-full-height Vaul sheet holding the mobile new-chat page, whose prompt takes over the open keyboard before Today's row lets go                                                                                |
| `today-mobile-chrome.tsx`                                     | Mobile Today header (editing Undo/Redo/Done), keyboard accessory bar, batch bar, calendar/more/node/mention/ancestor sheets                                                                                                                                                                  |
| `today-links.ts`, `today-links-view.tsx`                      | Links recognized in node text at render time (never stored), and the YouTube / X embed under a node that is only such an address                                                                                                                                                             |
| `today-node-link.ts`                                          | Node links: "Copy link" label and clipboard forms, and which pasted Today links become `today` mentions ([contract](../../../../../.agents/docs/today-rich-nodes.md#2-links-and-anchors))                                                                                                    |
| `today-rich-blocks.tsx`                                       | Code blocks (chat highlighter in every state, copy, fold past 20 lines, header language picker) and table grids read from the structure, with in-place cell editing and the row/column menu (desktop/Web); the edited code block lays the editor transparent over the same highlighted lines |
| `today-image-assets.ts`                                       | Image compression (`planTodayImageUpload`), upload to the cloud client or the desktop daemon store, and `resolveTodayImage` through the shared image blob cache ([contract](../../../../../.agents/docs/today-rich-nodes.md#3-image-assets))                                                 |
| `today-image-view.tsx`                                        | An image under its node's text: column fit, 480 px collapse with Expand, lazy load into a reserved box, the zoom viewer, corner resize written once on release                                                                                                                               |
| `editor/`                                                     | Single Lexical editor, rich LoroText binding, outline and mention keys, mention decorators, block selection, caret geometry, link highlights                                                                                                                                                 |

Data model and undo: `packages/shared/src/today-outline.ts` (a mention is one marked U+FFFC;
[decision](../../../../../.agents/notes/implemented/architecture/2026-11-20-today-inline-mentions.md)); identity and links:
`packages/shared/src/today-types.ts`, `packages/shared/src/session-link.ts`; page stores and mobile append helper:
`src/lib/today/today-page-store.ts`, `src/lib/today/append-session-to-today.ts`, `src/providers/today-page-store-cache.ts`.

Desktop window cold-open phases: `src/lib/today/today-window-boot-timeline.ts`; main logs them with its own
milestones as one `[today-window] boot timeline` JSON line per open.

The top day opens from the workspace's local page store as soon as the matching runtime is ready.
The local standalone window starts the conversation metadata scan after the first day paints.
Mentions use the projection as it becomes available. Earlier days acquire their page stores
near the viewport.

The local desktop can retain one previously opened Today renderer while another product window
remains. The hidden window goes to the root route and releases its workspace runtime. Reopening
binds a new day and shows the window once its local outline or retry UI commits. If the binding
times out, main replaces the renderer with a cold open. Cloud windows use the normal close path.

The local primary window can open a [same-renderer companion](../../../../../.agents/notes/implemented/architecture/2026-11-25-today-shared-renderer.md).
The companion mounts the note surface in a second native window and shares the primary runtime's
page cache. The standalone route handles opens without that runtime and can take over when
the primary window closes or reloads. Both window types use the same saved position and size.
The global toggle raises or closes the existing window of either type. When no Today window
is open, it opens the standalone route for the active workspace.
