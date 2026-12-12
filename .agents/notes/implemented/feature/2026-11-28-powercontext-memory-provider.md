# PowerContext as an agent-connect memory provider

Status: implemented
Translation: current

[中文](2026-11-28-powercontext-memory-provider.zh.md)

## Abstract

PowerContext keeps memory on the user's own Server, and an agent reaches it through the
integration that `powercontext setup` writes into that agent's global configuration. Lody
adds it as a second agent-connect provider beside [EverMe](2026-11-03-everme-memory-provider.md):
every step delegates to the `powercontext` CLI, setup is accepted only on the machine itself,
and ACP startup injects nothing. Connected state is read from doctor check names, because
PowerContext does not yet report a stable per-agent "set up" field.

## Decision

- **The CLI does every step.** The probe runs `powercontext doctor <hosts...> --json` for all
  five hosts in one call; connect runs `powercontext setup <host> --json` and disconnect
  `powercontext setup <host> --remove --json`, one host per call. Every command runs in an
  empty directory under Lody's data directory, because setup reads `.env` from its working
  directory and Kimi's doctor resolves its workspace from it. Lody adds no memory pipeline and
  no ACP environment.
- **Integration level follows a run under Lody, not what setup installs.** `hook` means
  PowerContext's hooks prepare context and capture the prompt on every turn under Lody.

  | Lody agent           | Host          | Level | Why                                                                                                                            |
  | -------------------- | ------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------ |
  | `claude`, `claude-p` | `claude-code` | hook  | Recall and capture ran under the SDK agent and the PTY agent.                                                                  |
  | `opencode`           | `opencode`    | hook  | Recall and capture ran under Lody.                                                                                             |
  | `kimi`, `kimi-code`  | `kimi-code`   | hook  | Hooks and the MCP entry both authenticate with `POWERCONTEXT_KIMI_TOKEN`; Lody passes the login shell's environment to agents. |
  | `pi`                 | `pi`          | hook  | The package's extension registers native `pc_*` tools; selected in Lody's Pi settings, recall and capture ran.                 |
  | `codex`              | `codex`       | mcp   | Hooks run only after the user trusts them in Codex's TUI; Lody has no trust step.                                              |

  A connected Pi row carries a `select_extension` reminder: Lody's Pi loads only the extensions
  selected in that agent's settings. Connect leaves that selection to the user: Lody's Pi
  settings ask for each extension under a notice that selected extensions run with the user's
  permissions, and a machine may have several Pi providers, each with its own selection.
  Disconnect does change it. Lody passes each selected path to Pi with `-e`, and Pi refuses to
  start with a path that no longer exists. So once `setup pi --remove` has deleted it, even in a
  removal that then fails, the daemon unselects, in every Pi provider on the machine in the
  workspace that asked, the selected paths that existed before the removal and are gone after it;
  other selections stay. A removal run in a terminal, a Pi provider in another workspace, or a
  Disconnect that could not update Lody's settings keeps its selection.
  DeepSeek Harness has no row: `setup dsh` targets DSH's `web` and `desktop` profiles, while
  Lody runs DSH with its own `DSH_HOME` and the `lody-acp` profile.
  OpenCode's row covers OpenCode 1.x only. PowerContext requires OpenCode 1.18.21 or newer in
  the 1.x line, and its setup and doctor both check the `opencode` on PATH, which is also what
  Lody's `opencode` agent runs, although Lody's registry lists OpenCode 2.4.1. With OpenCode 2.x
  there, doctor reports the `opencode` check as failed, so the row reads as not available on
  this machine and its Connect stays disabled. Unlike EverMe, this provider does not map the
  legacy `opencode-v2` agent, which runs the OpenCode 2.4.1 that Lody downloads, so the panel
  shows that agent as not available through PowerContext.

- **Kimi keeps a saved Scope.** Kimi setup refuses to run without `--scope-id` or
  `--workspace-scope` unless a choice is saved, and the flag replaces a saved one. Doctor reports
  Kimi's `configuration` check as failed while nothing valid is saved and omits it once a choice
  is saved, so Lody passes `--workspace-scope` only when that check failed.
- **State comes from check names and statuses.** Doctor's envelope is
  `hosts.<host>.status` plus `hosts.<host>.checks.<name>.status` (`ok`, `degraded`, `failed`,
  `skipped`); details are free text. An agent is connected when its registration check
  (`plugin`, or `package` for Pi) is `ok` or `degraded`, and connectable when the check for the
  host's own command passes. The provider is ready when any host's `server_liveness` check
  (Kimi's `server`) passes, `not_running` when none does, and `not_installed` when the command
  is absent. A connected host whose own status is `failed` carries `check_failed`: setup exits 1
  not only when it could not install but also when it installed and a check failed, as Kimi does
  when its Scope check cannot authenticate. In the real runs, healthy connected hosts reported
  `ok`.
- **One notice per row**, most specific first: the job's own outcome (`connect_failed`,
  `disconnect_failed`, `provider_outdated`, dropped once the row reached the asked-for state),
  then `absent_on_machine`, then `check_failed`, then the Pi reminder. The reminder is shown in
  the panel's plain style, the others as warnings. The status line for `not_running` names the
  Server and its URL rather than this machine, since PowerContext's Server may be remote.
- **An older PowerContext asks to be updated.** Before `setup --remove` existed, Typer
  rejected the option with exit 2 and `No such option: --remove`; that answer becomes the
  `provider_outdated` notice. Other usage errors also exit 2 and may name `--remove`, such as
  `--env-file cannot be combined with --remove`, so only Typer's unknown-option message counts.
  Older doctors return the same envelope, so connecting needs no
  version check.
- **Every connect and disconnect asks first** (the `confirmsEveryChange` capability; EverMe keeps
  asking only before its first connection). An agent set up in a terminal already reads as
  connected, so a first-connection rule would skip the notice for most PowerContext users. The
  connect notice says that prompt capture is on by default, that the connection lives in each
  agent's global configuration and so applies outside Lody, and that in a shared session a
  connected agent captures every participant's prompts into this machine owner's PowerContext.
  The disconnect notice says that it removes PowerContext from the agent outside Lody too,
  connections made in a terminal included, deletes the stored credential, and that reconnecting
  to a Server that requires a token needs that token in the login shell, since Lody never asks
  for one.

Role-bound identities, as Nowledge Mem uses, were rejected: injecting a Scope at ACP launch
overrides PowerContext's workspace bindings, and Lody's memory association follows a Role and
a machine rather than a project. Reading doctor's detail text was rejected because it is not a
contract. Codex stays `mcp` because its hooks do nothing under Lody until trusted outside it.

## Consequences

The connection is global, as EverMe's is, and Lody sessions land in PowerContext's default
Scope because Lody's per-session worktrees carry no binding. For Codex, it lives in the Codex home that
PowerContext's setup and doctor see in Lody's environment: `CODEX_HOME`, or `~/.codex` when that
is unset. A session under a Codex account profile runs with the profile's private `CODEX_HOME`,
so it does not load PowerContext while the Codex row reads as connected, as with EverMe's
connections; Lody's builtin Codex title agent, when `CODEX_HOME` is unset, also runs with a home
under its working directory. Each agent reads its hooks, plugins, extensions and MCP
configuration when its process starts, so a running session picks up a new connection only
after its agent process restarts. That follows from how the agents load their configuration;
no run under Lody tested it. Lody's title-generation agent runs
the same agent type in a temporary directory. In dev-build runs, Claude Code's title generation
added no Source, while Pi's title agent, a separate Pi process, loaded the selected extensions
and captured its title prompt as a Source. Lody appends its MCP-tool instruction to every user prompt, so a
connected agent's prompt hooks capture that instruction with each prompt and send it as part of
the recall query.

Doctor runs every host's own command. Up to PowerContext 1.6.1, OpenCode's check starts
`opencode serve` and waits up to 15 s for the plugin whenever PowerContext is not active in
OpenCode; 1.6.2 skips that wait until the plugin is configured. At oceanbase/powercontext#2889
(c67226e93), in a throwaway home with network, `doctor opencode` took 17.6 s before setup and
3.1–4.9 s once setup had activated the plugin, and a five-host doctor with OpenCode connected
took 4.2 s; offline, where the plugin dependency could not install, a five-host doctor took about
19 s. Offline with 1.6.2, `doctor opencode` took 2.5 s and a five-host doctor 2.8 s. Each other
host took 1.6–2.8 s. The panel asks on a 30 s interval and on focus, so the provider caches the
result for five minutes while ready and one minute otherwise, shares one in-flight read between
overlapping asks, and re-reads only the hosts a job touched. A missing CLI is never cached: that
answer is instant, and installing is usually followed by a window focus. A job whose re-read
fails or finds no CLI drops the cache, so the next read runs doctor again instead of showing rows
from before the setup. The
Refresh button sends `list` with `fresh: true` (memory-provider protocol v4), which skips the
cache but still shares a read already running; the RPC facade drops the field for an older
daemon, whose schema rejects it. The gate before a job uses the cached readiness; a Server that
died since then fails the setup visibly. A change made in a terminal shows up on Refresh or once
the cache expires. Doctor gets a 60 s runner budget and setup ten minutes.
PowerContext needs a per-agent set-up signal in doctor JSON before Lody can drop the name-based
reading. Jobs are Promise work held by the provider's closure, with EverMe's restart limits.

OpenCode can be configured but not activated: setup wrote the plugin entry, but OpenCode cannot
load the plugin, for example because its `@opencode-ai/plugin` dependency is missing. Doctor then
reports `plugin` as `failed`, so Lody shows the agent as not connected and offers only Connect,
which runs setup again; Lody cannot disconnect it. `powercontext setup opencode --remove`, run
in a terminal, removes the entry.

## Verification

`apps/cli/src/lib/memory-providers.test.ts` covers the check-name reading, a missing CLI versus
an unreachable Server, connecting one host per call, Kimi's flag only without a saved choice,
`check_failed` after a job and on a plain read, the Pi reminder, the shared and expiring
doctor read, a fresh read on request, an uncached missing CLI, a job whose re-read failed or
found no CLI, the outdated-removal notice against another usage error, unselecting only the Pi
extension a removal deleted, also when the removal then failed, and the relay refusal.
`apps/cli/tests/agent-config-machine-flock.test.ts` covers dropping a path from every Pi provider
while each keeps its other selections.
`packages/components/tests/memory-setting.test.tsx` covers the PowerContext copy, the connect
and disconnect confirmations that PowerContext shows on every click and EverMe does not, and the
reminder's plain style; `use-memory-provider.test.tsx` covers a fresh read only after a Refresh
click, and `workspace-machine-rpc-facade.test.ts` covers dropping `fresh` for a v3 daemon. These
use fake runners.

The commands ran against PowerContext at oceanbase/powercontext#2889 (c67226e93) with Claude
Code 2.1.277, Codex 0.167.2, Kimi Code 0.6.0, OpenCode 1.19.5 and Pi 0.82.1 and 1.6.1, in a
throwaway home with an enforced-auth Server on loopback. Setup, doctor and removal produced the
check names above; PowerContext 1.4.1 rejected `--remove` with exit 2. Offline, OpenCode could
not install its plugin dependency and Codex could not build its plugin runtime. An offline rerun
against the `powercontext-v1.6.2` release (e1dc57bde), the first release with `setup --remove`,
with OpenCode 1.19.6 and Pi 1.6.1, reported the same check names. After setup, Claude Code,
Codex and Pi reported every check `ok`, Kimi Code failed only `scope` without its token, and
OpenCode failed `plugin`, since `opencode serve` could not start offline. Every removal succeeded,
and removing again reported `not_set_up`. With network,
OpenCode setup exited 0 in 50.9 s, and doctor then reported `ok` for `opencode`,
`plugin_memory_protocol`, `plugin`, `skill`, `service_support`, `service_registration`,
`server_liveness`, `server_readiness` and `server_memory_protocol`. With the plugin dependency
then removed, doctor reported `plugin` as `failed` and `setup opencode --remove` removed the
entry. With network, Codex setup exited 0 in 3.0 s, and doctor then reported `ok` for `codex`,
`mcp_full_profile`, `plugin`, `plugin_runtime`, `mcp_configuration`, `authorization`,
`mcp_tools`, `service_support`, `service_registration`, `server_liveness`, `server_readiness`
and `server_memory_protocol`, taking 2.1–2.6 s.

A Lody dev build (`dev:local`) ran this provider with a throwaway home and the same Server.
Settings → Memory listed Claude Code and Kimi Code as `hook` rows. Each Connect asked first,
including Kimi's while Claude Code was connected. Claude Code connected; Kimi Code connected
with the `check_failed` notice, since its token was not set. Claude Code's disconnect asked
first and removed the connection. After a removal in a terminal, an interval read kept the
cached row, and Refresh showed the change 20.9 s later. Codex and Pi were not added to Lody
there: Lody's Codex account profile needs its managed Codex runtime. The `hook` levels come from
runs with Lody 0.117.0.
