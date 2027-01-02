# Repository skills

Choose the entry that matches the question. Review changed failure paths
when relevant. Use a verifier only if its model covers the disputed ordering.
Each contributor skill lives here with a relative symlink in `.claude/skills/`.

## Lody skills

`failure-containment-review` is authored in this repository. It is the review
procedure for [failure containment](../docs/failure-containment.md). Use the
[skill](failure-containment-review/SKILL.md) to trace how a changed wait, retry
or release affects independent work. See the
[review decision](../notes/proposed/process/2026-10-16-failure-containment.md).

[`verify-session-execution`](verify-session-execution/SKILL.md) checks a specific
ordering against an Inbox or Roost index model. The [verification directory](../verification/state-machines/)
owns the models, maps, charts and replay tools. The [state machine guide](../docs/app-state-machines.md)
explains the assumptions and limits.

[`lody-loro-sync-stack`](lody-loro-sync-stack/SKILL.md) helps choose a transport
or diagnose an offline machine that still syncs history. The
[presence decision](../notes/implemented/architecture/2026-09-20-ephemeral-presence-channel-budget.md)
explains why the heartbeat needs a bounded share of the channel.

## Effect

[`effect-ts`](effect-ts/SKILL.md) selects the review, debug, feature or migration
workflow for Lody lifecycle code. Only explicit version migrations also use the
[v3-to-v4 reference](effect-ts/references/v3-to-v4.md). Read the
[reference decision](../notes/implemented/process/2026-10-11-effect-reference-skills.md)
and [charter](../notes/proposed/architecture/2026-09-27-effect-lifecycle-migration-roadmap.md#migration-guidance-and-progress)
for the rationale.

Both resources adapt [Effect-TS/skills](https://github.com/Effect-TS/skills/tree/155c50c911f9c99c294ef8a4461981c5bbe6453e)
at `155c50c911f9c99c294ef8a4461981c5bbe6453e` (retrieved 2026-10-11).
Preserve the [MIT license](LICENSE.effect-skills), version-matched lookup,
task scope and behavioral acceptance rules when refreshing them.

## Maintenance

- [`archive-agent-notes`](archive-agent-notes/SKILL.md) handles supersession
  and archival under the [note rules](../notes/AGENTS.md#supersession).
  See the [decision](../notes/implemented/process/2026-10-28-agent-note-memory-hygiene.md).
- For a manual comment audit, use the [scanner guide](../../scripts/scan-comments.md).

## Product skills

The [`LodyAI/skills` submodule](../../skills/README.md) owns
[`lody`](../../skills/skills/lody/SKILL.md) for product guidance and
[`lody-cli`](../../skills/skills/lody-cli/SKILL.md) for CLI operation.
Both link into this directory. Claude also links to `lody-cli`.
See the [CLI skill decision](../notes/implemented/process/2026-10-21-lody-cli-skill.md).
