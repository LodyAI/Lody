# lody-app-server invariants

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and [`apps/cli-rs/AGENTS.md`](../../AGENTS.md) also apply.

## `UiClient` surface

- Restrict `UiClient` `client/execute` dispatch to `e2ee` actions listed in `UI_CLIENT_ALLOWED_E2EE_ACTIONS` (matching [`ui-allowed-e2ee-actions.json`](../../crates/lody-app-protocol/contracts/ui-allowed-e2ee-actions.json) one-to-one) and `extended` commands in the `desktopWorkspace` namespace.
- Do not reintroduce retired `doc-bridge/*` RPCs, `Today` forwarding, `profile/switch`, or retired client-inbound binary frame kinds (`DocLocalUpdate`, `DocOpenSnapshot`, `DocRemoteUpdate`, `RpcJson`, `Ack`, `Ping`, `Pong`, and `Close`), which `router_dispatch.rs` rejects with `FORBIDDEN`.
- Reject `host/*`, `e2ee/*`, `pairing/*`, `recovery/*`, key-custody, and key-exporting actions on `UiClient` through `is_app_server_ui_forbidden_method` and `authorize_e2ee_action`.

- Keep the experimental `desktop-next` commands on the authenticated `UiClient` connection. Derive the local owner and machine from the active daemon, bind watches and cursors to that window, and release them when the connection closes. Never let the renderer choose a storage path or executable.
- For project registration, redeem a single-use native folder selection through `host/take-project-directory` with the server-assigned connection ID. Keep the selected path out of UI replies.
- Share list indexes only across windows with the same owner and live Meta source. Recheck visibility for every changed session and rebuild from a fresh snapshot on a gap. Keep cursors local to the requesting window and query.

## `desktop_window()` fail-closed guarantee

- Both `execute_authorized_ui_command` and `execute_desktop_workspace` in `src/router_dispatch.rs` require `self.desktop_window()` to return `Some(Arc<DesktopWindow>)` and must fail closed with `PortError::capability_unavailable("desktopWorkspace")` when it returns `None` (for example under `StubLodyClientPort` or after subscription teardown).
- Once `abort_all` marks subscriptions closed, `open_desktop_window` must not create a new `DesktopWindow`.

## Local agent shutdown and storage lock order

- During `server/shutdown`, `src/main.rs` derives `drain_timeout` from `drainTimeoutMs` (default `3_000` ms), bounds `state.agent_subsystem.shutdown()` and then `state.shutdown_storage()` with that timeout, calls `state.shutdown.shutdown_scope(drain_timeout)`, and drops `state` before releasing `data_dir_lock`.
- `AgentSubsystemController::shutdown` sets `closed` before acquiring `transition_lock` so queued `enable` calls cannot start a new daemon during teardown.
- `AgentSubsystemController` tracks `SubsystemState` as `Disabled`, `Enabling`, `Enabled`, `Disabling`, and `Closed` (only the reported status string remains `"draining"`). `disable` honors `drainTimeoutMs` (`> 0`) solely to bound the wait for active turns before teardown (omitted or `0` starts teardown immediately), and `daemon/stop` forwards its `drainTimeoutMs` to `disable`. After that wait expires, or when `shutdown()` cancels `shutdown_token` to cut it short, `disable_locked` must always give cleanup its own full budgets—`DEFAULT_AGENT_SUBSYSTEM_DRAIN_MS` (`3_000` ms) for `ipc_handle.shutdown`, followed by `runtime.shutdown()` with its default budget—because `run/daemon.json` and the local control sockets are removed at the end of IPC cleanup, and shrinking or aborting that budget leaves them behind.

## Headless tests and Unix socket paths

- Headless tests that spawn `lody-app-server` or its embedded daemon set `LODY_DISABLE_SHELL_ENV=1` so login-shell probing does not delay or contaminate test runs.
- On Unix, when `<data_dir>/run/app-server.sock` is not strictly shorter than `max_sun_path_bytes()`, reuse `lody_entry::resolve_private_short_socket_dir` with `"app.sock"` instead of truncating paths or creating ad-hoc temporary socket directories.
