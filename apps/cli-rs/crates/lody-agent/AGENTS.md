# lody-agent

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

ACP client runtime, managed binary/runtime preparation, capability probing,
authentication flows, and launch resolution for Rust Lody.

## Architectural boundaries

- `lody-agent` depends only on `lody-ports`, `lody-telemetry` and
  `lody-win-pipe-acl` among workspace crates. Never depend on `lody-core`, `lody-client`, `loro*`, `*e2ee*`,
  `lody-daemon`, `lody-runtime`, `lody-entry`, `portable-pty`, `rquickjs`,
  `axum`, or `native-tls`.
- Internal modules return `Result<T, AcpFailure>` and convert to `PortError`
  only at public port boundaries (`From<AcpFailure>`), never erasing structured
  codes via `to_string()`.
- `sorbet` launch resolution only provides the connector launch spec; internal
  control and credential/provider management remain exclusively behind
  `SorbetControlPort`. `NodeSorbetControl` must never read or write Sorbet's
  files itself; it goes through Sorbet's control library or service.

## Launch and quirks invariants

- A tool detail already carries status. Forward it once, preserving absent
  titles on sparse updates. Link ACP v2 exits by session and terminal ID,
  discard the link on replacement or completion, and never buffer stdout here.
  See [command history](../../../../.agents/notes/implemented/bug-fix/2026-10-22-bound-child-tool-history.md).
- Emit a single prompt for each ACP permission request. Include the supplied
  options in that event so a second publication cannot race the user's reply.
- All builtin and registry launch metadata must come from the shared JSON
  single source of truth (`packages/shared/src/acp/builtin-acp-launch.json` and
  `packages/shared/src/acp/registry-generated.json`), never duplicated in ad-hoc
  hardcoded tables.
- Never search `current_dir()` (`cwd`) for bundled JS ACP adapters (`*-acp.js`).
  Resolve bundled adapters only from explicit installation/env layout or
  executable-relative `dist` directories.
- Provider-specific protocol quirks (for example Antigravity `update_steps`
  to `plan` translation) live exclusively under `src/quirks/`. Neutral launch,
  transport, and session code must not embed inline provider quirks.
- Reconcile outgoing ACP `image` block `mimeType` from Base64 bytes via
  `lody_ports::SessionImageMime::heal_from_base64` before writing JSON-RPC
  frames so legacy history self-heals.
- Authentication child processes (both builtin CLI login and protocol auth) must
  apply `SuppressedBrowserEnv` before spawning so host OS browser launches are
  suppressed (`BROWSER=none`, never `NO_BROWSER`) while preserving Linux keyring
  D-Bus variables and removing temporary opener shims on drop.
- On `session/new`, `session/resume`, `session/load`, or `session/fork`, if the agent rejects
  initial model/config (`AcpFailure::is_initial_session_config_rejection`, never auth/verification),
  retry once omitting initial config while preserving non-config `_meta` (provider quirks and `forkAtTurn`).
- ACP v2 steering fails closed to `SteerConfigPolicy::Active` unless
  `ai.lody/steering` or `lody.steering` explicitly advertises `apply`;
  `current_config_options()` returns normalized `AcpLiveConfigOption` values so
  V1/V2 wire keys (`id`/`configId`) never leak across `AcpSessionPort`.
