# Stop exhausted authentication recovery

Status: implemented
Translation: current

[中文](2026-10-10-bounded-auth-recovery.zh.md)

## Abstract

Authentication recovery capped its delay but not its attempts, leaving clients in
an endless loading loop when session and Convex identity disagreed. The supervisor
permits six attempts of up to 15 seconds each. A disconnected Convex socket
pauses new attempts even when the browser reports it is online. The page stays
mounted and offers retry and sign-in actions after exhaustion. Only sustained
healthy authentication restores the automatic budget for the same session.

## Decision and evidence

The [supervisor](../../../../packages/components/src/lib/auth-recovery-supervisor.ts)
owns scheduling, timeouts and session fencing. When a proxy fails,
`navigator.onLine` can stay true for the entire outage. Using it alone spent all
six attempts before the network returned. Convex reconnects its own socket.
While disconnected, the supervisor pauses new attempts and cancels the healthy
interval. Reconnection resumes any remaining attempts when visible and online.
It neither confirms identity nor replenishes attempts. Loading and visibility
changes also preserve the budget. Timed-out session
requests may still finish in the underlying SDK, but cannot restart Convex through
this supervisor. The deadline also covers a missing Convex loading transition.
A new session retires old work before starting a fresh budget.

Immediate sign-out was rejected because authentication mismatch does not prove
that the underlying session is invalid. Keeping infinite capped backoff was
rejected because it provides no stable failure or user-controlled escape.
The [sidebar entry](../feature/2026-10-25-nonblocking-auth-recovery.md)
preserves the mounted route and uses the existing sign-out action.
The [behavior contract](../../../../specs/auth-recovery.md) remains a draft.
This complements the [telemetry filter](2026-10-09-posthog-auth-error-filter.md),
which does not control recovery itself.

## Verification

[Provider tests](../../../../packages/components/tests/authenticated-convex-provider.test.tsx)
cover a prolonged socket outage with no browser online event, repeated disconnects,
hanging requests, stale completions, session replacement, transient authentication
success, exhaustion and explicit retry. They simulate SDK events and do not test
live credential expiry.

## Ablation evidence

In [PR #1382](https://github.com/LodyAI/Lody/pull/1382), removing the cached
pending Promise and the second in-flight guard kept all 36 auth/session/query
tests passing. The scheduling effect is the sole caller and already checks the
pending attempt, so that duplicate bookkeeping was removed. As negative controls,
removing last-non-null session retention failed the transient-session-budget test;
removing generation fencing failed the session-replacement test. Both protections
remain. Each variant was tested independently against the restored baseline.
