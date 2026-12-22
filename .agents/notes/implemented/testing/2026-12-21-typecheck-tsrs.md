# Typecheck with tsrs --fast; components stays checked by each consumer

Status: implemented
Translation: current
Supersedes: [2026-11-23-ci-typecheck-tsgo.md](../../archived/testing/2026-11-23-ci-typecheck-tsgo.md)

English | [中文](2026-12-21-typecheck-tsrs.zh.md)

## Abstract

Every Lody-owned typecheck script now runs `tsrs --noEmit --fast` from the root
`tsrs@7.1.0` dev dependency in place of `@typescript/native-preview` (tsgo
`7.0.0-dev.20251217.1`). tsrs ports TypeScript 7.1.2, and its fast preset adapts
checker counts to the machine and enables extra caches. On a 14-core macOS arm64
host the workspace typecheck at concurrency 2 dropped from 27.7 s to 7.0 s and the
largest process from 7.4 GB to 2.2 GB; `packages/components` alone dropped from
6.2 s to 0.9 s. Workspace concurrency stays 2 because concurrency 4 measured no
faster. TypeScript 7.1's DOM library narrows `Crypto.getRandomValues` to
`ArrayBufferView<ArrayBuffer>`, so the e2ee-client test override now uses that
constraint.

## Evidence

Local measurement, 2026-12-21, 14-core Apple Silicon (arm64), 36 GB, macOS, Node
26.13.1, one run per row. Peak RSS is the largest single child reported by
`/usr/bin/time -l`, not a sum across processes.

| Program | Checker | Wall | Peak RSS |
| --- | --- | --- | --- |
| workspace, concurrency 2 | tsgo `7.0.0-dev.20251217.1` | 27.68 s | 7.37 GB |
| workspace, concurrency 2 | tsrs 7.1.0 `--fast` | 6.99 s | 2.19 GB |
| `packages/components` | tsgo `7.0.0-dev.20251217.1` | 6.24 s | 7.00 GB |
| `packages/components` | tsrs 7.1.0, default | 1.28 s | 1.50 GB |
| `packages/components` | tsrs 7.1.0 `--fast` | 0.86 s | 2.17 GB |

The workspace row ran
`pnpm -r --no-sort --filter "!{**/acp-extension-*}" --workspace-concurrency=2 run typecheck`
without `prepare:acp-adapters`; the whole `pnpm typecheck` including adapter
preparation finished in 7.8 s. The components row ran the package typecheck both
times. Concurrency 4 finished the same workspace packages in 6.91 s against 6.99
s at 2, so the setting stays 2.

The e2e program lists the same 264 files under tsrs and tsgo once the bundled
library paths are set aside.

TypeScript 7.1's `lib.dom.d.ts` types `getRandomValues` over
`ArrayBufferView<ArrayBuffer>` rather than `ArrayBufferView`. The e2ee-client
browser test override and `createTodayAssetId`'s random callback in
`packages/shared/src/today-rich-node.ts` compile only with the narrower generic
constraint.

pnpm's seven-day `minimumReleaseAge` (10080 minutes) rejected tsrs 7.1.0, which
was published on 2026-12-18. `pnpm-workspace.yaml` lists `tsrs@7.1.0` and its
eight platform packages in `minimumReleaseAgeExclude`; they can be removed after
the window on 2026-12-25.

## Decision

Every Lody-owned typecheck script runs `tsrs --noEmit --fast`, resolved from the
root `tsrs` dev dependency like the other workspace tools; the multi-tsconfig
parallel helper is `scripts/run-tsrs-parallel.mjs`. ACP adapter submodules
keep their own `tsc` builds: they emit artifacts and are maintained independently.
The root `typecheck` script, `.github/scripts/run-ci-typecheck.mjs` and
`scripts/run-local-check.mjs` keep `--workspace-concurrency=2`.

## Rejected alternatives

- **Keep tsgo or move to the latest `@typescript/native-preview`.** tsgo lacks a
  fast preset and is a 7.0 development build; tsrs 7.1.0 tracks TypeScript 7.1.2
  and was measured at a fraction of the time and memory on this workspace. The
  newer tsgo was run only to separate TypeScript 7.1 library behavior from tsrs
  behavior.
- **Consumers check components declarations instead of its source.** Emitting
  declarations for components takes 20 s and reported 13 errors: inferred types
  that cannot be named in stories, `src/ui/drawer.tsx`, and electron main modules
  that components imports. A prototype mobile program pointed at those
  declarations dropped from 68 to 37 CPU seconds but reported 207 errors, from
  types the failed emits degraded and from modules still resolved to source. The
  gain was about 15 s of wall time on a 4-vCPU runner. The cost is a build order
  (consumers wait for the emit) and lost coverage: mobile's
  `@/components/settings/account-setting` override and each consumer's stricter
  options (`noUnusedLocals`, lib and JSX settings) are checked against components
  call sites only because the consumer checks that source. Revisit only if
  components stops importing electron main modules and the consumers no longer
  override components modules.
- **Raise workspace concurrency to 4.** It measured no faster than 2 on the same
  host while allowing more concurrent checker processes.

## Verification

- `pnpm typecheck` passes for every workspace package outside the ACP adapter
  submodules. An injected type error in `@loro-dev/ignore` was reported by
  `tsrs --noEmit --fast`.
- `e2e/tsconfig.json` typechecks with tsrs and lists the same 264 files as tsgo apart from
  the bundled library paths.
- `@lody/e2ee-client` typechecks under tsrs 7.1.0 and tsgo
  `7.0.0-dev.20260707.2`; the retired tsgo `7.0.0-dev.20251217.1` rejects the
  narrowed override because it still bundles the earlier DOM library.
- Not verified: wall time and memory on the 4-vCPU CI runner, and the full test
  suites.