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
- **Integration level follows a run under Lody, not what setup installs.**

  | Lody agent | Host | Level | Why |
  | --- | --- | --- | --- |
  | `claude`, `claude-p` | `claude-code` | hook | Recall and capture ran under the SDK agent and the PTY agent. |
  | `opencode` | `opencode` | hook | Recall and capture ran under Lody. |
  | `kimi`, `kimi-code` | `kimi-code` | hook | Hooks and the MCP entry both authenticate with `POWERCONTEXT_KIMI_TOKEN`; Lody passes the login shell's environment to agents. |
  | `pi` | `pi` | hook | The package's extension registers native `pc_*` tools; selected in Lody's Pi settings, recall and capture ran. |
  | `codex` | `codex` | mcp | Hooks run only after the user trusts them in Codex's TUI; Lody has no trust step. |

  A connected Pi row carries a `select_extension` reminder: Lody's Pi loads only the extensions
  selected in that agent's settings, and the daemon has no accessor for that selection.
  DeepSeek Harness has no row: `setup dsh` targets DSH's `web` and `desktop` profiles, while
  Lody runs DSH with its own `DSH_HOME` and the `lody-acp` profile.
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
  then `absent_on_machine`, then `check_failed`, then the Pi reminder.
- **An older PowerContext asks to be updated.** Before `setup --remove` existed, Typer
  rejected the option with exit 2 and `No such option: --remove`; that answer becomes the
  `provider_outdated` notice. Older doctors return the same envelope, so connecting needs no
  version check.
- **The first connection says what it does**: prompt capture is on by default, the connection
  lives in each agent's global configuration and so applies outside Lody, and in a shared
  session a connected agent captures every participant's prompts into this machine owner's
  PowerContext. **Disconnecting asks first** (the `confirmsDisconnect` capability, which EverMe
  lacks): it removes PowerContext from the agent outside Lody too, connections made in a
  terminal included, deletes the stored credential, and reconnecting to a Server that requires
  a token needs that token in the login shell, since Lody never asks for one.

Role-bound identities, as Nowledge Mem uses, were rejected: injecting a Scope at ACP launch
overrides PowerContext's workspace bindings, and Lody's memory association follows a Role and
a machine rather than a project. Reading doctor's detail text was rejected because it is not a
contract. Codex stays `mcp` because its hooks do nothing under Lody until trusted outside it.

## Consequences

The connection is global, as EverMe's is, and Lody sessions land in PowerContext's default
Scope because Lody's per-session worktrees carry no binding. Lody's title-generation agent runs
the same agent type in a temporary directory, so a connected agent also captures Lody's title
prompts.

Doctor runs every host's own command. Offline, in an empty home, a five-host doctor took about
19 s, `doctor opencode` alone 17–19 s and each other host 1.6–2.8 s: OpenCode's check starts
`opencode serve` and waits up to 15 s before it looks for the plugin. Online was not measured.
The panel asks on a 30 s interval and on focus, so the provider caches the result for five
minutes while ready and one minute otherwise, shares one in-flight read between overlapping
asks, and re-reads only the hosts a job touched. The gate before a job uses the cached
readiness; a Server that died since then fails the setup visibly. A change made in a terminal
shows up once the cache expires. Doctor gets a 60 s runner budget and setup ten minutes.
PowerContext needs a per-agent set-up signal in doctor JSON before Lody can drop the name-based
reading. Jobs are Promise work held by the provider's closure, with EverMe's restart limits.

## Verification

`apps/cli/src/lib/memory-providers.test.ts` covers the check-name reading, a missing CLI versus
an unreachable Server, connecting one host per call, Kimi's flag only without a saved choice,
`check_failed` after a job and on a plain read, the Pi reminder, the shared and expiring doctor
read, the outdated-removal notice, and the relay refusal.
`packages/components/tests/memory-setting.test.tsx` covers the PowerContext copy, the
first-connection notice, and the disconnect confirmation that PowerContext shows and EverMe
does not. These use fake runners.

The commands ran against PowerContext at oceanbase/powercontext#2889 (c67226e93) with Claude
Code 2.1.277, Codex 0.167.2, Kimi Code 0.6.0, OpenCode 1.19.5 and Pi 0.82.1 and 1.6.1, in a
throwaway home with an enforced-auth Server on loopback and no network. Setup, doctor and
removal produced the check names above; PowerContext 1.4.1 rejected `--remove` with exit 2.
Without network, OpenCode could not install its plugin dependency and Codex could not build its
plugin runtime, so neither reached a passing state there. The `hook` levels come from runs with
Lody 0.117.0; a full run of this provider inside the Lody app remains unverified.
