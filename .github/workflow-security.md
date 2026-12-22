# Workflow security guidelines

Binding constraints for `workflows/`. Root and `.github/AGENTS.md` instructions
apply; read this file before changing a workflow.

- `workflows/pr-policy.yml` is the only PR policy event entry point.
  `workflows/pr-policy-reconcile.yml` is callable only through `workflow_call`.
- Workflows that pass signing or update keys to a third-party Action must pin that
  Action to a reviewed full commit SHA. Scope signing secrets to the exact trusted
  preparation, packaging, or signing step that consumes them; never place them in a
  job-level environment inherited by unrelated actions and dependency scripts.
- `pull_request_target` provides a write-capable token. For PR events, checkout
  policy from trusted `github.sha`; scheduled and manual audits use
  `github.event.repository.default_branch`. Never checkout or execute the PR
  head, and never use the possibly stale `pull_request.base.sha`.
- Code CI runs on `pull_request` with read-only repository permissions and
  checks out all public submodules recursively.
- A fork pull request can restore any Actions cache saved on the default branch,
  and the Rust workspace in `apps/cli-rs` compiles private `loro-dev` crates. No
  workflow caches `~/.cargo/git`, a cargo `target` directory, prebuilt Rust binaries
  or `Swatinem/rust-cache`; the only Rust cache allowed is crates.io's
  `~/.cargo/registry/index` and `~/.cargo/registry/cache`.
  `.github/scripts/workflow-cache-safety.test.mjs` enforces this.
- Desktop journey authoring runs on a maintainer machine. GitHub workflows never
  receive Codex credentials or publish author output; an ordinary PR exposes the
  reviewed patch to the existing read-only code checks.

## Darwin coverage

`macos-product-tests.yml` preserves full Darwin product coverage on hosted ARM64 macOS,
including the iroh native module, once a day on the latest main. Keep read-only
permissions, no production credentials, adapter preparation before tests, and
non-canceling concurrency. Neither pull requests nor main pushes start macOS jobs:
per-push runs saturated the shared macOS pool and starved the release gate's iOS
jobs. Darwin-only failures are detected within a day by the full product suite,
which includes CLI and Electron release/packaging tests. The release workflows'
macOS build and archive jobs remain the evidence for each published candidate. The
[release gate stability note](../.agents/notes/implemented/process/2026-12-02-release-gate-stability.md)
records the failure evidence and the alternatives considered.

## Merge admission

Repository rules enforce merge admission. The `main-branch` ruleset requires
`Static checks` and `Tests` from GitHub Actions and does not require authors to
update their branches. The merge queue validates the combination of the latest
base and queued changes with both required checks on the `merge_group` SHA.
Enable the rule only after both checks' workflow handles `merge_group` on the
default branch. Keep the check names and integration unchanged.

Require pull requests, block force pushes and deletion, and do not grant routine
bypass. Do not use `Restrict updates` as a CI gate: without bypass actors it also
blocks PR merges. Enabling the queue is a repository settings change, not a side
effect of this workflow. Native, advisory browser and daily macOS product
coverage remain independent from the required `Tests` check.

## Private composition builds

`build-private-composition.yml` runs the private Lody composition's own build on
standard hosted runners. The [decision note](../.agents/notes/implemented/process/2026-11-11-private-composition-public-runners.md)
explains why the build is not reproduced from public configuration.

- It starts only by `workflow_dispatch` on `main`. Its credentials live in the
  `private-build` environment, whose deployment branch policy allows only `main`;
  pull requests and other branches never receive them.
- The source credential is a GitHub App installation token with Contents: read on
  `loro-dev/lody` only. Checkout uses `persist-credentials: false`, and no step
  receives the token afterwards.
- Build steps belong to the private repository's `public-runner-build` action at
  the requested SHA. This workflow validates inputs, checks out, runs that action
  and uploads; do not add build logic, source printing or environment dumps here.
- The build output leaves the runner only encrypted, through the pinned Buildgraph
  `upload` Action with `BUILDGRAPH_ARTIFACT_KEY`. The only plaintext artifact is the
  per-target index of artifact ID, digest and source SHAs. Run logs stay public.
- This legacy cross-repository build receives no signing, notarization, update-feed,
  storage or registry credentials. New cloud release workflows use the isolated
  environments described below.

## Cloud client releases

- Client release entry points run only on trusted `main` or `release`, never on PR
  events or `pull_request_target`. Every remote Action is pinned to a full commit SHA.
- `CLIENT_RELEASES_ENABLED` must equal `true` before any release admission proceeds.
  Keep it disabled until Track A/B integration and owner cutover are complete.
- Cloud Nightly uses `cloud-nightly` on `main`; Next uses `cloud-staging` on `main`;
  stable uses `cloud-production` on `release`, with owner-configured required reviewers.
  Manual production recovery also dispatches from `release` and pins its full SHA.
- Signing, notarization and storage credentials belong only to consuming steps;
  workspace installation precedes signing-material creation. npm uses OIDC without
  a static token. Do not print environment dumps or secret values.
- Preserve non-canceling release locks, same-run immutable retry artifacts, reserved
  Nightly versions, immutable-object conflict checks and assets-before-feed ordering.
  Every client publisher waits for public SEA installation checks for its exact version.
- `release-runner-retry.yml` checks out only the default branch, holds `actions: write`
  and no release secret, and reruns only runs whose failed jobs never reached a runner.
- Private and public publishers must never write the same channel concurrently.
  Cutover disables the private writer first; rollback disables the public writer first.

The [migration guide](client-releases.md) records entry points, A/B script contracts,
configuration and validation limits.
