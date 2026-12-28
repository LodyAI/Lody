# lody-app-server invariants

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and [`apps/cli-rs/AGENTS.md`](../../AGENTS.md) also apply.

## `UiClient` surface

- Restrict `UiClient` `client/execute` dispatch to `e2ee` actions listed in `UI_CLIENT_ALLOWED_E2EE_ACTIONS` (matching [`ui-allowed-e2ee-actions.json`](../../crates/lody-app-protocol/contracts/ui-allowed-e2ee-actions.json) one-to-one) and `extended` commands in the `desktopWorkspace` namespace.
- Do not reintroduce retired `doc-bridge/*` RPCs, `Today` forwarding, `profile/switch`, or retired client-inbound binary frame kinds (`DocLocalUpdate`, `DocOpenSnapshot`, `DocRemoteUpdate`, `RpcJson`, `Ack`, `Ping`, `Pong`, and `Close`), which `router_dispatch.rs` rejects with `FORBIDDEN`.
- Reject `host/*`, `e2ee/*`, `pairing/*`, `recovery/*`, key-custody, and key-exporting actions on `UiClient` through `is_app_server_ui_forbidden_method` and `authorize_e2ee_action`.

## `desktop_window()` fail-closed guarantee

- Both `execute_authorized_ui_command` and `execute_desktop_workspace` in `src/router_dispatch.rs` require `self.desktop_window()` to return `Some(Arc<DesktopWindow>)` and must fail closed with `PortError::capability_unavailable("desktopWorkspace")` when it returns `None` (for example under `StubLodyClientPort` or after subscription teardown).
- Once `abort_all` marks subscriptions closed, `open_desktop_window` must not create a new `DesktopWindow`.

## Local agent shutdown and storage lock order

- During `server/shutdown`, `src/main.rs` derives `drain_timeout` from `drainTimeoutMs` (default `3_000` ms), bounds `state.agent_subsystem.shutdown()` and then `state.shutdown_storage()` with that timeout, calls `state.shutdown.shutdown_scope(drain_timeout)`, and drops `state` before releasing `data_dir_lock`.
- `AgentSubsystemController::shutdown` sets `closed` before acquiring `transition_lock` so queued `enable` calls cannot start a new daemon during teardown.
- `AgentSubsystemController::disable_locked` transitions through `SubsystemState::Draining`, shuts down `ipc_handle` before `runtime.shutdown()`, and must remove `run/daemon.json` and local control sockets so disabling the local agent leaves no stale run file or socket behind. On current `main`, `AgentSubsystemController::disable` accepts `AgentSubsystemDisableParams` as `_params` and uses a fixed 3-second `ipc_handle.shutdown` budget rather than applying per-call `drainTimeoutMs`; do not assume `disable` honors a custom `drainTimeoutMs` unless that parameter is wired through.

## Headless tests and Unix socket paths

- Headless tests that spawn `lody-app-server` or its embedded daemon set `LODY_DISABLE_SHELL_ENV=1` so login-shell probing does not delay or contaminate test runs.
- On Unix, when `<data_dir>/run/app-server.sock` is not strictly shorter than `max_sun_path_bytes()`, reuse `lody_entry::resolve_private_short_socket_dir` with `"app.sock"` instead of truncating paths or creating ad-hoc temporary socket directories.
