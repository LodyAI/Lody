# Lody Mobile

Lody pins each native mobile client as a submodule. Read
[iOS rules](ios/AGENTS.md) or [Android rules](android/AGENTS.md) before editing.
Rules both clients share live in [cross-platform rules](docs/rules/cross-platform.md);
both platform indexes link them.

- Keep iOS and Android builds independent of the root pnpm workspace. Run the
  platform commands in [README.md](README.md) from their documented directories.
- `android/` is the [LodyAI/lody-android](https://github.com/LodyAI/lody-android) submodule. Commit Android changes there before updating its pointer here.
- `ios/` is the [LodyAI/lody-ios](https://github.com/LodyAI/lody-ios) submodule.
  Commit iOS changes there first, then update this pointer; ChatKit is lody-ios's
  own nested submodule. Android snapshots and scripts read paths inside it.
- Preserve upstream licenses, copyright notices, and the attribution to Innei's
  lody-ios.
- Platform appearance code and bundled resources live with each native client;
  there is no shared design generator or preview project.
- Mobile may use its public cloud protocol clients. Never import private backend
  implementation, credentials, or captured user transcripts.
- Nested iOS GitHub workflows are lody-ios's own CI and do not run here.
  Root checks do not replace native build and platform verification.
- Confirmed actions follow the root [interaction rule](../../AGENTS.md#interaction): a
  sheet or dialog closes on the tap, and its write continues in an owner that outlives
  the sheet.
- Only live session presence establishes ongoing work. Keep unfinished turns stoppable without presence, and queue follow-ups behind them.
- Historical turn diff requests preserve unavailable results, matching Web. Never
  silently substitute the current workspace diff for a requested turn.

- Backend origins come from `backend-config.mjs`: optional ignored `.env.local`,
  process environment overrides, production defaults. Both platforms must use
  the same resolver and endpoint-tuple storage namespace, including persistent
  Roost history and pending inputs. Never inject secrets
  or disable TLS validation. See README.md#backend-configuration.

- iOS opens encrypted workspaces; Android does so only with the opt-in Rust runtime. Keep an E2EE workspace that cannot be opened visible with a lock, but block its runtime and sending. Confirm unknown workspace modes through `e2eeWorkspaces:describe` before opening plaintext transport. Retain encrypted mode/genesis observations independently of account/catalog caches across logout and restart; server replies can never downgrade them. An explicit `legacy-unclassified` descriptor admits ordinary workspaces only without mode/crypto fields or retained encrypted evidence. Unreadable encrypted pins fail closed; optional plaintext cache failures never revoke online admission. Mode retries preserve account, credentials and workspace selection. Gate native creation and Outbox persistence before writing plaintext, and exclude blocked workspaces from Share snapshots and attachment uploads.

- Android Nightly sends full Firebase Crashlytics reports only after the same
  verified account allows usage sharing on the following launch. Keep automatic
  SDK uploads disabled and preserve the separate sanitized local export.
