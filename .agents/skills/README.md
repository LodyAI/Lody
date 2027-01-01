# Repository Effect skills

`effect-ts` and `effect-v3-to-v4` are installed from
[Effect-TS/skills](https://github.com/Effect-TS/skills/tree/155c50c911f9c99c294ef8a4461981c5bbe6453e)
at commit `155c50c911f9c99c294ef8a4461981c5bbe6453e` (retrieved 2026-10-11).
The upstream MIT license is preserved in [LICENSE.effect-skills](LICENSE.effect-skills).

Local changes: effect-ts is a Lody lifecycle workflow derived from the upstream
reference entrypoint; it replaces upstream installation steps with version-matched
lookup, task-mode selection, progressive reading, contract-based primitive selection
and behavioral acceptance. Review/debug do not initiate migration; implementation
uses the guide's five contract questions and precise runtime execution boundary.
The explicit v3-to-v4 skill retains its upstream body with Lody overrides. On refresh, review
the upstream diff and preserve these adaptations; do not overwrite them blindly.
The [charter decision](../notes/proposed/architecture/2026-09-27-effect-lifecycle-migration-roadmap.md#migration-guidance-and-progress)
records the later guidance revision; the recorded source and license stay unchanged.
`.claude/skills/effect-ts` and `.claude/skills/effect-v3-to-v4` link to these canonical
copies. Root `AGENTS.md` supplies the required read even without skill discovery.

Reference the consuming package's installed Effect guide and source, rather than
vendoring another runtime checkout. See the
[installation and reference decision](../notes/implemented/process/2026-10-11-effect-reference-skills.md).

## Lody skills

[`session-sync-debugging`](session-sync-debugging/SKILL.md) traces Session races
across clients, hosts and history backends. It uses event ordering and baseline
comparisons to separate necessary fixes and regressions from independent defects.
`.claude/skills/session-sync-debugging` links to it.

`failure-containment-review` is authored in this repository. It is the review
procedure for [failure containment](../docs/failure-containment.md); the rules
stay in that page and the root `AGENTS.md`. `.claude/skills/failure-containment-review`
links to it. See the
[decision note](../notes/proposed/process/2026-10-16-failure-containment.md).

`archive-agent-notes` is authored in this repository. It is the supersession and
archive procedure for [Agent Notes](../notes/AGENTS.md#supersession); the rules stay
in that file. `.claude/skills/archive-agent-notes` links to it. See the
[decision note](../notes/implemented/process/2026-10-28-agent-note-memory-hygiene.md).

`lody` and `lody-cli` live in the [`skills`](../../skills/README.md) submodule (`LodyAI/skills`) at the repository root:

- [`skills/skills/lody`](../../skills/skills/lody/SKILL.md) is the user-facing product guide: Lody concepts, actionable in-app links, UI/preview/shortcut references, Agent Config/Role/MCP boundaries, orchestration, E2EE workspaces, troubleshooting, and source-code lookup in `LodyAI/Lody`. `.agents/skills/lody` links to it.
- [`skills/skills/lody-cli`](../../skills/skills/lody-cli/SKILL.md) is the operating guide for the `lody` CLI: runtime prerequisites, sign-in recovery, work-context selection, selector and environment conventions, the schedule draft format, and confirmation-worthy commands. Built-in `--help` remains the flag authority. `.agents/skills/lody-cli` and `.claude/skills/lody-cli` link to it. See the [decision note](../notes/implemented/process/2026-10-21-lody-cli-skill.md).

## Session execution verification

[`verify-session-execution`](verify-session-execution/SKILL.md) covers one historically
error-prone subsystem: Session Inbox delivery, admission, submission, reply waiting
and continuation scheduling. [The explanation](../docs/app-state-machines.md) records
the history-based selection, failure isolation, current statecharts and verification
limits. The default verifier checks current code and catches deliberately broken
variants; failed current properties remain nonzero. Dependencies and raw output stay
outside the app workspace.

`delete-comment` is authored in this repository. It is a manual comment audit
procedure backed by `scripts/scan-comments.mjs`; comment counts are not enforced
(see [scripts/AGENTS.md](../../scripts/AGENTS.md)).
`.claude/skills/delete-comment` links to it.
