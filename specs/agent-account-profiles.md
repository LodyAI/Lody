# Builtin agent account profiles

Status: draft
Translation: current

[中文](agent-account-profiles.zh.md)

Users can run multiple subscription accounts side by side on the same machine for
builtin coding agents (`codex`, `claude`, `grok`, and `minimax`) by adding separate
provider entries in Settings. A machine's first provider of an agent type defaults
to the machine's native home so existing terminal logins continue to work; adding
another provider defaults to a new isolated account profile, while existing
providers without a profile retain their legacy default-home behavior and history.
`antigravity` and `kimi` remain excluded from isolated multi-account support per
vendor Terms of Service, and Settings explains that restriction directly.

## Ownership and isolation

Each managed provider owns one immutable account profile on its execution machine
under `<LodyDataDir>/agent-profiles/<agentType>/<profileId>/` (and `<LodyDataDir>/codex-profiles/`
for Codex per the [Codex profile Spec](codex-account-profiles.md)). Directories use
mode `0o700`, reject symlinks on private roots, and stay blocked from remote file
preview. Shared provider state in Machine Flock carries only the opaque profile
reference and shared-asset flag (`accountProfile`, `profileSharedAssets`), never
credentials or filesystem paths.

Each agent isolates credentials through its unmodified official runtime:

- **Codex**: `CODEX_HOME` (`codex-default` file or legacy keyring) plus per-process
  API-key loopback broker ([Codex profile Spec](codex-account-profiles.md)).
- **Claude Code**: canonical `CLAUDE_CONFIG_DIR` (stripped of trailing slashes so
  macOS Keychain path-hash entries match across CLI auth and ACP), scrubbing inherited
  OAuth and provider-routing environment variables, and running `claude auth logout`
  during profile removal so macOS Keychain items do not linger.
- **Grok**: `GROK_HOME` inside private homes.
- **MiniMax Code**: official `MINIMAX_DATA_DIR` inside private homes (scrubbing
  `MINIMAX_*`/`MCODE_*` while preserving host runtime-locator paths), marking profiles
  ready after protocol-driven ACP authentication completes.

Managed profiles reject custom binary overrides and identity-changing environment
overrides. The daemon advertises `agentAccountProfiles` v1; persisted managed
configs carry an invalid NUL-prefixed legacy launch guard (encoded on `runtimeOverrides`
for `claude`/`grok` and on `env.MINIMAX_CODE_PATH` for `minimax`) stripped only by
profile-aware readers so older daemons fail closed rather than falling back to
global native auth.

## Lifecycle, sign-in UX, and shared host assets

Different isolated profiles of the same agent authenticate concurrently (keyed by
provider config rather than agent type), while shared default-home providers retain
per-agent serialization. Re-authentication in place is allowed on all managed
profiles inside the profile's own isolated home (updating stale scoped quota
snapshots); switching provider mode or custom API destination still requires adding
a new provider. Deletion persists a removal tombstone, waits for active tracked
processes to exit, clears credentials/logouts, and preserves conversation history.

During authorization, the sign-in panel offers a **Copy link** action (including
**Authorize and copy link** when URL consent is pending, accepting consent without
opening the browser) alongside opening the browser, and suppresses automatic browser
launch for isolated accounts so users can paste the authorization link into another
browser profile or private window. Isolated-account forms display a concise
compliance notice reminding users to separate distinct accounts without sharing or
circumventing usage limits, and disabled ToS agents (`antigravity`, `kimi`) explain
why machine-default login is used.

Each profile's `home/` remains a real directory (preserving sandboxes and path-hashed
keyrings). An optional **`profileSharedAssets`** setting (default `false`, editable
at creation or later) selectively links or copies allowlisted read-only host skills
and instruction files (`CLAUDE.md`, `AGENTS.md`) using Lody ownership markers
outside `home/`, using NTFS junctions for directories and copy fallback for files on
Windows. Credentials, lockfiles, settings, and session histories are never shared.

## Evidence, quota, and remaining validation

Grok and Codex OAuth profiles support per-`agentConfigId` subscription quota. Isolated
Claude profiles intentionally remain ineligible for subscription quota until
`acp-extension-claude`'s usage reader honors `CLAUDE_CONFIG_DIR` and its macOS
Keychain path hash rather than reading the default global home; MiniMax Code does
not advertise `rateLimits`.

Owners: [shared contract](../packages/shared/src/agent-account-profile.ts),
[profile store](../apps/cli/src/agent/agent-profile-store.ts),
[profile lifecycle facade](../apps/cli/src/agent/managed-profile.ts),
[shared host assets](../apps/cli/src/agent/agent-profile-shared-assets.ts),
[file-preview denylist](../packages/shared/src/node/file-preview-path-policy.ts).

Empirical macOS (`darwin-arm64`) checks executed against pinned `claude 2.1.337`
and `grok 1.0.104` confirmed `.claude.json` containment and `CLAUDE_CODE_OAUTH_TOKEN`
precedence under `CLAUDE_CONFIG_DIR`, and `GROK_HOME` directory isolation. Windows
host execution, live `mcode` (`MINIMAX_DATA_DIR`) probing, and live end-to-end
multi-account browser login flows remain unverified in this work.
