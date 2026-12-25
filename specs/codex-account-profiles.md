# Codex account profiles

Status: draft
Translation: current

[中文](codex-account-profiles.zh.md)

A user adds named Codex providers such as Work, Personal, and Custom API through
the existing machine/provider settings. ChatGPT uses the existing device-login
interaction; Custom API confirms a Base URL and receives its key through the
existing secret-input interaction. Local and remote machines retain the same
setup, verification, retry, cancellation, and session-selection workflow.

## Ownership and transport

The execution machine owns each opaque profile, its isolated Codex home, and its
credentials. Shared provider state contains only the profile reference, mode, and
normalized endpoint. New ChatGPT profiles use Codex's native credential-storage
default inside their private home; a machine without a keyring can store
`auth.json` there. Existing keyring-backed profiles keep using keyring so an
upgrade does not disconnect them. Lody never swaps or copies a global auth file
between profiles. API keys are stored in owner-only private files (`0700`
directory, `0600` atomic files, non-symlink verification, Windows owner-only
DACL) under the host's Codex profile directory and fail closed when storage
checks fail. Existing providers without a profile keep their native behavior
and history.

Remote secret input uses the existing request-bound encrypted Machine RPC. No
hosted credential service or model proxy is introduced. OSS composition remains
local-only. API traffic passes through a per-process loopback broker on the user's
execution machine; it supplies the real key only to the confirmed endpoint and
rejects redirects. The native process receives an ephemeral broker capability,
not the upstream key. This does not sandbox malicious code running as the same OS user.

## Identity and lifecycle

One provider owns one immutable account binding. Changing endpoint or account
requires a new provider; existing sessions cannot silently change identity. New
profiles contain no copied global auth, history, or session database. Managed
profiles reject custom runtime and identity-changing environment overrides.
Preparation, start, resume, fork, edit/resend, verification, and title fallbacks
resolve the same host binding before launch.

Provider rate-limit snapshots use that same binding. The execution machine stores
each snapshot under the owning provider configuration and limit tier, so one Codex
account cannot replace or display another account's quota. A bound provider never
claims a legacy machine/type-wide snapshot whose account is unknown. Removing the
provider also removes its scoped snapshots.

Both distinct profiles and multiple native processes for the same ChatGPT profile
may run concurrently. Per-process use records only delay deletion cleanup until
every native process has exited; unknown orphans never block another session.
Lody does not add credential-refresh coordination or account scheduling.
When a managed ChatGPT session opens with a confirmed reused refresh-token
error, Lody keeps the shared credentials, ends the failed native process, waits
briefly, rechecks the live provider binding, and retries once with a new process.
Other refresh failures do not trigger this retry. This is startup recovery, not cross-process refresh serialization. Re-authentication in place
is permitted inside the profile's private home (see also
[builtin agent account profiles](agent-account-profiles.md) for cross-provider rules and
optional read-only shared host assets); changing endpoint or mode still requires a new
provider.

API key replacement stages a new vault generation, verifies a tools-free synthetic
Responses request, and only then atomically changes the active generation. Failure
or cancellation before commit preserves the old key and propagates the original
authentication error, even if cleanup also fails. Inactive generation records stay
discoverable for cleanup retries; cleanup must not activate a failed candidate.
Running processes retain their original generation. Host readiness precedes
catalog publication; failed publication is retryable. Deletion records local
removal, rejects future launches, and reconciles credential cleanup without
deleting history or killing sessions.

The daemon advertises `codexAuthProfiles` v1. Persisted managed providers carry an
invalid executable-path guard for older daemons; supported readers normalize it
only as part of the typed profile contract. Old peers must fail, not use native auth.

## Evidence and remaining validation

Owners: [profile store](../apps/cli/src/agent/codex-profile-store.ts),
[credential broker](../apps/cli/src/agent/codex-credential-broker.ts),
[decision and validation limits](../.agents/notes/implemented/architecture/2026-09-26-codex-account-profiles.md),
[rate-limit isolation](../.agents/notes/implemented/bug-fix/2026-09-30-provider-rate-limit-isolation.md),
[credential failure recovery and ablations](../.agents/notes/implemented/bug-fix/2026-10-07-codex-credential-failure-recovery.md).
This draft does not assert completion of all lifecycle or platform acceptance tests.
