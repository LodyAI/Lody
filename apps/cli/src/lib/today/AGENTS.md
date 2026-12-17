# Today service, CLI & MCP invariants

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Parent [CLI library](../AGENTS.md) and [Today Spec](../../../../../specs/today-outline.md) apply.

- **Read-purity**: `list`, `read`, `search`, and `export` must check `isTodayPageRegistered` first and return empty without calling `openPersistedDoc` or `upsertDocMeta` on unregistered days. Writes register doc meta only on first non-empty write (`!wasRegistered && !isEmpty`).
- **Write authorization**: Every mutation must obtain `WritableTodayContext` via `authorizeTodayWrite` (rejecting read-only workspace roles such as `guest` and `viewer`) before opening or writing a page. Authorized workspace members may read and write any member's Today page.
- **Single lifecycle boundary**: Open and dispose `TodayOutline` only through `withExistingTodayOutline` (reads) or `withWritableTodayPage` (writes, pre-syncing with `:prewrite`, committing only when mutated, and disposing in `finally`).
- **Session mention redaction**: Resolve session mentions through `resolveSessionVisibilityState` and fail closed to `accessible: false` / `[Unavailable session](...)` so hidden or deleted session titles never leak. Derive persistent status only via `statusViewTier`, `statusViewUnread`, and `getServerNow()`; never invent live `idle` status.
- **Same-page move only (v1)**: Reject cross-day and cross-member moves before opening or mutating any page; cross-day moves lose concurrent offline edits in `loro-crdt`.
- **E2EE export permissions**: Encrypted workspaces (`contentMode === 'e2ee'`) write exported files and manifests through `writeTodayExportFile`, enforcing `0600` files (including overwrites via `chmod`) and `0700` directories on POSIX.
- **Daemon-routed MCP identity**: `lody_today` (`readOnlyHint: true`), `lody_today_edit`, and `lody_catalog.members` route through the daemon replica via `runTodayMcpContext`, defaulting `member` to the active Turn's `source.userId` (never the daemon owner) and passing `offline: true` in local OSS sessions.
- **Non-owner shell isolation**: `non-owner-shell-env.ts` scrubs Lody credential environment variables and redirects `LODY_DATA_DIR` to an isolated `0700` directory so collaborator shells cannot read the machine owner's `~/.lody` CLI login.
