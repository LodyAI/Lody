# PowerContext as an agent-connect memory provider

Status: implemented
Translation: current

[中文](2026-11-28-powercontext-memory-provider.zh.md)

## Abstract

PowerContext keeps memory on the user's own Server, and an agent reaches it through the
integration that `powercontext setup` writes into that agent's global configuration. Lody
adds it as a second agent-connect provider beside [EverMe](2026-11-03-everme-memory-provider.md):
every step delegates to the `powercontext` CLI, setup is accepted only on the machine itself,
and ACP startup injects nothing. Automatic recall and capture under Lody were confirmed for
only some agents, so the panel promises `hook` only for Claude Code and OpenCode. Connected
state is read from doctor check names, because PowerContext does not yet report a stable
per-agent "set up" field.

## Decision

- **The CLI does every step.** The probe runs `powercontext doctor <hosts...> --json`,
  connect runs `powercontext setup <host> --json`, and disconnect runs
  `powercontext setup <host> --remove --json`, one host per call. Lody adds no memory
  pipeline and no ACP environment.
- **Integration level follows a run under Lody, not what setup installs.**

  | Lody agent | Host | Level | Why |
  | --- | --- | --- | --- |
  | `claude`, `claude-p` | `claude-code` | hook | Recall and capture ran under the SDK agent and the PTY agent. |
  | `opencode` | `opencode` | hook | Recall and capture ran under Lody. |
  | `codex` | `codex` | mcp | Hooks run only after the user trusts them in Codex's TUI; Lody has no trust step. |
  | `kimi`, `kimi-code` | `kimi-code` | mcp | Hooks authenticate only with `POWERCONTEXT_KIMI_TOKEN` in the agent's environment. |
  | `pi` | `pi` | mcp | Lody's Pi loads only extensions selected in its provider; unselected, the Server saw no request. |

  DeepSeek Harness has no row: `setup dsh` targets DSH's `web` and `desktop` profiles, while
  Lody runs DSH with its own `DSH_HOME` and the `lody-acp` profile.
- **Kimi resolves the workspace Scope.** Kimi setup refuses to run without `--scope-id` or
  `--workspace-scope`, and Lody has no Scope of its own to name, so it passes
  `--workspace-scope`: the workspace binding, then the Server's default Scope.
- **State comes from check names and statuses.** Doctor's envelope is
  `hosts.<host>.checks.<name>.status` (`ok`, `degraded`, `failed`, `skipped`); details are
  free text. An agent is connected when its registration check (`plugin`, or `package` for
  Pi) is `ok` or `degraded`, and connectable when the check for the host's own command
  (`claude_code`, `codex`, `kimi_code`, `opencode`, `pi`) passes. The provider is ready when
  any host's `server_liveness` check (Kimi's `server`) passes, `not_running` when none does,
  and `not_installed` when the command is absent. A setup that registered the agent but
  exited 1, as Kimi does when its Scope check cannot authenticate, reads as connected.
- **An older PowerContext asks to be updated.** Before `setup --remove` existed, Typer
  rejected the option with exit 2 and `No such option: --remove`; that answer becomes the
  `provider_outdated` notice instead of a plain disconnect failure. Older doctors return the
  same envelope, so the probe needs no version check.
- **The first connection says what it does.** Prompt capture is on by default, the
  connection lives in each agent's global configuration and so applies outside Lody, and in
  a shared session a connected agent captures every participant's prompts into this machine
  owner's PowerContext.

Role-bound identities, as Nowledge Mem uses, were rejected: injecting a Scope at ACP launch
overrides PowerContext's workspace bindings, and Lody's memory association follows a Role and
a machine rather than a project. Reading doctor's detail text was rejected because it is not a
contract. Marking every agent `hook` because setup installs hooks was rejected: the Codex, Kimi
and Pi hooks do nothing under Lody until a step outside it is taken.

## Consequences

The connection is global, as EverMe's is, and Lody sessions land in PowerContext's default
Scope because Lody's per-session worktrees carry no binding. "Connected" does not by itself
mean recall and capture work under Lody for the `mcp` agents above. Lody's title-generation
agent runs the same agent type in a temporary directory, so a connected agent also captures
Lody's title prompts. Removal deletes the stored credential, so connecting again to an
authenticated Server needs `POWERCONTEXT_CLIENT_API_TOKEN` in Lody's environment; Lody never
asks for a token.

Doctor runs every host's own command. OpenCode's `plugin` check starts `opencode serve` and
waits up to 15 s for the plugin to activate, so a five-host read took about 20 s when OpenCode
was present but not activated, and the panel repeats it every 30 s while Settings → Memory is
visible. Doctor gets a 60 s runner budget and setup ten minutes. Because that check is a live
activation probe, an OpenCode that cannot install its plugin dependency reads as not connected.
PowerContext needs a per-agent set-up signal in doctor JSON before Lody can drop the name-based
reading. Jobs are Promise work held by the provider's closure, with EverMe's restart limits.

## Verification

`apps/cli/src/lib/memory-providers.test.ts` covers the check-name reading, a missing CLI versus
an unreachable Server, connecting one host per call with Kimi's flag, a registered agent whose
setup exited 1, the outdated-removal notice, and the relay refusal.
`packages/components/tests/memory-setting.test.tsx` covers the PowerContext copy and
first-connection notice. These use fake runners.

The commands ran against PowerContext at oceanbase/powercontext#2889 (c67226e93) with Claude
Code 2.1.277, Codex 0.167.2, Kimi Code 0.6.0, OpenCode 1.19.5 and Pi 0.82.1 and 1.6.1, in a
throwaway home with an enforced-auth Server on loopback and no network. Setup, doctor and
removal produced the check names above; PowerContext 1.4.1 rejected `--remove` with exit 2.
Without network, OpenCode could not install its plugin dependency and Codex could not build its
plugin runtime, so neither reached a passing state there. The `hook` levels come from a run with
Lody 0.117.0; a full run of this provider inside the Lody app remains unverified.
