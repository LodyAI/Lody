# Code validation

[`ci.yml`](ci.yml) runs static checks and affected package tests on ready PRs,
full required checks on code merge groups and manual dispatch, and a strict
docs-only fast path on merge groups when every changed file against
`merge_group.base_sha` is pure documentation (failing open to full for any code,
test, config, site-docs content, or unreadable diff). Core JS/TS CI jobs and
[`rust-lody-rs.yml`](rust-lody-rs.yml) run on `ubuntu-24.04-arm`. The `ready_for_review`
event starts PR validation even without a new commit. Drafts run static checks
and report a successful `Tests` aggregate without test runners. `Plan tests` selects
the six [runner groups](../../.agents/notes/implemented/testing/2026-09-26-ci-test-groups-and-pnpm-store-cache.md)
(`components 1/2`, `components 2/2`, `cli 1/2`, `cli 2/2`, `rest`, `electron-e2ee`)
once per ready PR or merge group. Empty plans still report `Tests`, and uncertain plans run all groups.
[Merge admission](../workflow-security.md#merge-admission) uses both required
checks on each queued commit without cancelling in-flight merge groups. See the
[queue and test planning decision](../../.agents/notes/implemented/testing/2026-12-05-merge-queue-ci.md).
Every Lody typecheck uses tsgo ([typecheck decision](../../.agents/notes/implemented/testing/2026-11-23-ci-typecheck-tsgo.md)).
`Tests (components 1/2)` and `Tests (components 2/2)` restore `main`'s content-addressed
Vitest `fsModuleCache` read-only (populated by [`pnpm-store-cache.yml`](pnpm-store-cache.yml)).

The queue replaces repeated static checks and test groups on main pushes. Main
keeps additional coverage rather than rerunning the required checks. Linux iroh
native coverage runs on relevant main pushes (including uncertain diffs) and
manual dispatch. Main pushes have independent concurrency groups so a later push
cannot replace a pending run responsible for a different native diff. The advisory E2EE browser job runs on affected non-draft
PRs, relevant main pushes (including uncertain diffs) and manual dispatch, not merge groups. It reuses matching Chromium
and WebKit downloads by Playwright version on the same image and architecture.
`Tests (rest)` restores main-built `e2ee_xcheck` binaries read-only (populated by
[`rust-lody-rs.yml`](rust-lody-rs.yml) on `main`) when the `lody-core` Rust closure is
unchanged, and otherwise falls back to reading `main`'s cargo cache without writing
per-branch Rust caches.

[`conversation-acceptance.yml`](conversation-acceptance.yml) runs the Storybook
hydration, history-header and scrolling browser regressions on manual dispatch.

[`e2e-smoke.yml`](e2e-smoke.yml) runs desktop journeys on Linux under Xvfb on manual
dispatch or on PRs that opt in: an `E2E: <feature>, ...` body line (targeted: those
features plus every P0 feature), `e2e` (smoke) or `e2e-full` (full); see
[PR journey selection](../../e2e/README.md#pr-journey-selection). Subsequent commits
keep running the selected suite. Open, reopen and synchronize only allocate a gate
runner when the body contains `E2E` or an opt-in label is present. Unrelated label changes and body edits that leave
the `E2E:` line unchanged do not start or cancel desktop runs. [`e2e-daily.yml`](e2e-daily.yml) retains the
existing daily full regression on macOS, Linux and Windows.

[`e2ee-acceptance.yml`](e2ee-acceptance.yml) runs the additional Node runtime
signature vectors and browser crypto, IndexedDB and custody acceptance checks
only on manual dispatch. Select **E2EE acceptance → Run workflow** in GitHub
Actions and choose the branch to verify. The separate manual matrix is not a dependency of the required `Tests` check.

The [PR validation decision](../../.agents/notes/implemented/testing/2026-11-05-pr-ci-specialist-acceptance.md)
explains why specialist acceptance is opt-in while ordinary affected tests remain
automatic.

## Cloud client releases

[`nightly-cloud.yml`](nightly-cloud.yml) and
[`release-clients.yml`](release-clients.yml) publish the public cloud clients.
The five `publish-*.yml` workflows provide commit-pinned single-platform recovery.
Nightly, Stable/Next, and manual mobile recovery all build and publish the pinned
native mobile submodules (`apps/mobile/ios` and `apps/mobile/android`): Nightly iOS
calls [`publish-ios-native.yml`](publish-ios-native.yml), while Stable and manual
recovery build native iOS and Android directly.
They remain disabled until `CLIENT_RELEASES_ENABLED=true`. See the
[integration and cutover guide](../client-releases.md) for A/B dependencies,
environments, npm OIDC, version reservation and rollback.
