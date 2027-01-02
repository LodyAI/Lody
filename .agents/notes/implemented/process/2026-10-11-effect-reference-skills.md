# Official Effect skills and version-matched references

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/1410

[中文](2026-10-11-effect-reference-skills.zh.md)

## Abstract

Agents need Effect guidance that matches Lody's dependency rather than a moving
upstream API. The repository adapts two official skills into one Effect workflow
and a reference for explicit v3 migrations. Both preserve locked versions and
behavioral acceptance. Effect 4.0.2 already ships its guide,
examples and implementation source, so a tracked source subtree is not recommended
for this purpose. No subtree was added; supplementary upstream tests and migration
guides can be fetched at an explicit release tag/commit when needed.

## Evidence and ownership

- `pnpm-workspace.yaml` pins Effect and its test helper to 4.0.2. The original
  inspection used the public npm tarball in a temporary directory.
- That release contains `AGENTS.md`, `ai-docs` and `src` (about 20 MiB of source,
  356 KiB of examples on the inspection filesystem). Its guide links services,
  Layers, resources, testing and existing-application integration examples.
- Both resources derive from [the official repository at the recorded commit](https://github.com/Effect-TS/skills/tree/155c50c911f9c99c294ef8a4461981c5bbe6453e).
  The upstream setup installs latest and the migration considers tests optional.
  Local overrides preserve the catalog and require relevant behavioral tests.
- Root instructions require the consuming dependency's guide. Claude links to
  the same [Effect skill](../../../skills/effect-ts/SKILL.md). The
  [skill README](../../../skills/README.md) records provenance and local changes.
  Existing [Effect guidance](../../../docs/cli-effect-ts.md) owns Lody semantics.

## Alternatives and recommendation

A subtree makes references available before dependency installation and can include
upstream tests and migration data absent from the npm release. It also adds a
second source version, tracked third-party files, and manual update/review work.
Pinning a subtree solves drift only if every dependency update also updates it;
tracking main instead increases the chance of using an API outside Lody's release.
No recurring gap requiring a tracked copy was demonstrated here.

Prefer installed references for normal work. For implementation debugging or v3
migration, fetch only the needed upstream material into a temporary untracked
checkout, pin it to the target release tag/commit, and verify signatures against
the actual dependency. Revisit a subtree if repeated work needs upstream tests or
an installation-free reference and has an owner for version synchronization.

## Later guidance revision

The [charter revision](../../proposed/architecture/2026-09-27-effect-lifecycle-migration-roadmap.md#migration-guidance-and-progress)
adapts the general effect-ts entry into a contract-first Lody lifecycle workflow,
replacing conflicting upstream installation steps while retaining provenance and
MIT licensing. Keeping the [v3 migration reference](../../../skills/effect-ts/references/v3-to-v4.md)
under that entry keeps version upgrades out of routine Promise-to-Effect work.
Responsibility splitting remains optional for large mixed modules.

The follow-up in [#1452](https://github.com/LodyAI/Lody/pull/1452) selects the task
mode before migration planning and reads the resolved release guide fully once
per version in the current context. The owning guide defines five applicable
behavior questions; the charter separates delivery state from verification and
records synthetic guidance-evaluation cases. This avoids repeating a full migration
workflow during review/debug while retaining lifecycle acceptance for implementation.

Factual correction: v4.0.2 `src/internal/effect.ts` implements `runPromise` rejection
through `causeSquash`, so a single typed failure is already the original error,
not a `FiberFailure` wrapper. `runPromiseExit` remains useful for inspecting the
complete Cause before a domain-specific projection; plain squash can lose combined
failures and recovery ownership. `Stream.runCollect`/`runDrain` return Effects and
are composition operators, not runtime execution entries.

## Verification limits

Inspection of the 4.0.2 tarball established which references ship with Effect.
Temporary probes on Node 22.22.0 used explicit signals to exercise single-failure
projection, lazy Promise retry, late writes after a caller stops waiting,
cooperative cancellation and ManagedRuntime sharing and release order.
These probes cover upstream semantics only. Lody integration, lifecycle behavior
and the effectiveness of the guidance require separate evidence.
