# Execution freshness during a backend outage

Status: approved · [approval record](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#ga-control-plane-outage-and-explicit-email-approval) · [prior direction](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#execution-freshness-during-a-backend-outage)
Translation: current

[中文](execution-freshness-outage.zh.md)

## Scenario

A person opens a file preview, or sends a message from their own phone to their
own machine, while the backend cannot be reached. The machine already holds a
verified ledger, and the ledger was current minutes ago. Today the machine's
15-minute grant expires, the refresh fails, and the request is refused. An outage
stops work that the verified ledger still permits.

## Decision

The 15-minute refresh is relaxed in this one case: the machine tried to read the
latest ledger and could not get an answer. The machine then keeps deciding from its
local verified ledger for a longer window:

| Request                                                                      | Window after the last successful latest read |
| ---------------------------------------------------------------------------- | -------------------------------------------- |
| Read (file preview, live status) by the machine's own member                 | 24 hours                                     |
| Execution by the machine's own member                                        | 4 hours                                      |
| Any request from another member, including execution through machine sharing | 15 minutes, unchanged                        |

## Guarantees

- **A refusal is not an outage.** A server reply with an explicit permission refusal
  ends the window at once, as it does today.
- **People can see it.** While a machine relies on a window, the user sees a notice
  that access could not be confirmed.
- **Known revocation still wins.** Every request is checked against the local
  verified ledger. A revocation the machine has ingested stops the affected work
  immediately, whatever remains of the window.
- **A failed read renews nothing.** The window runs from the start of the last
  successful latest read. Only another successful read starts a new one.
- **Count elapsed time without requiring clock agreement.** For the 15-minute,
  4-hour and 24-hour windows, compare `max(wallElapsed, monotonicElapsed)` with
  the limit (strictly less). A paused monotonic clock during suspend and a small
  backward wall-clock correction do not invalidate the window. Monotonic rollback
  still refuses the grant. Offline, simultaneous suspend and wall-clock correction
  cannot be distinguished from less elapsed time; this policy accepts that limit.
- **Restart still needs the network.** The window lives in memory, so a restarted
  machine revalidates online before new remote execution.
- **Machine sharing is unchanged.** Another member's execution keeps both the
  15-minute grant and the sharing policy's cache limit.

The Node CLI and the optional Rust daemon both implement these windows and the ordinary
15-minute ledger refresh. In the Rust daemon, a synced turn, a queued message and a synced
permission answer follow the window of the device that signed them, and work derived from another
turn follows the device that signed that root turn. While access cannot be confirmed, a turn waits
and a permission answer is not applied. A turn offered by RPC is checked again when it starts.

## Changed bound

During an outage, a revocation the machine has not received can take effect as late
as the end of the window. This replaces the 15-minute worst case for reads and
same-member execution only. The existing Specs already say this bound depends on
the server supplying current state; this decision does not change that dependency.

The window applies per member, not per device, so it also covers a revoked device of
the same member. If a partial outage stops the machine's ledger read while that
device can still reach the machine, the device keeps execution for up to 4 hours and
reads for up to 24 hours.

## What counts as an outage

The rule is whether the reply carries an explicit refusal. An explicit refusal wins
over any HTTP status. Without one, a 4xx status other than 408 and 429 also counts
as a refusal.

| Result of the latest read                                                                           | Effect                                   |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| No reply, timeout, 5xx, 408, 429, a server error with no business error code                        | Outage: the window applies               |
| Failure partway through a paged read                                                                | Outage: the read failed                  |
| Explicit refusal: removed, revoked, unauthorized, including an expired sign-in; any other 4xx       | The window ends at once                  |
| A reply the client cannot understand, a reply that fails verification or moves the ledger backwards | Treated as a refusal: nothing is relaxed |

## Existing Specs

These passages keep the 15-minute behavior for ordinary operation and link here:

- [Foundations](../e2ee-foundations.md) and its Chinese version:
  - the "strictly less than 15-minute memory cache" passage;
  - [permission freshness](../e2ee-foundations.md#permission-freshness-and-the-separate-durable-expiry-clock):
    the 15-minute cache and "failed reads cannot renew it".
- [Whitepaper](whitepaper.md) and its Chinese version:
  - "worst-case 15-minute revocation bound" and "failure to refresh by expiry blocks
    new execution";
  - "at most 15 minutes from before its own authenticated latest read" (moved with the
    former §7 paragraph to the [foundations technical appendix](../e2ee-foundations.md#realtime-route-and-presence-approval-record) on 2026-11-11).

[Machine sharing](machine-sharing.md) needs no change.

## Related limits

`FLEET_ENCRYPTED_AUTHORITY_LIMIT_MS` in `apps/cli/src/lib/lody-fleet.ts` keeps an
encrypted remote bridge attached for at most 24 hours without a confirmed ledger read,
the longest window above. It changes with the windows: otherwise a request could be
allowed while the bridge it needs has already detached.

## Evidence

- Implementation: `apps/cli/src/lib/e2ee/execution-authorization.ts`, with the outage rule
  in `ledgerReadFailure` (`apps/cli/src/lib/cloud-e2ee-errors.ts`).
- `authority-clock.ts` uses the greater wall/monotonic elapsed time, with no
  one-minute disagreement cutoff. Synthetic coverage includes 30-minute suspend,
  three-minute NTP rollback and exact execution/read expiry boundaries.
- Rust daemon: `apps/cli-rs/crates/lody-core/src/e2ee/ledger_authority.rs` keeps the windows,
  `apps/cli-rs/crates/runtime/src/e2ee_authority_gate.rs` is the one gate remote requests pass,
  and `apps/cli-rs/crates/backend/src/e2ee_ledger_read.rs` holds the outage rule. Its notice is an
  issue in the daemon state that `lody daemon status --json` prints. The tests beside these files
  use injected clocks and synthetic ledgers.
- The notice is a runtime issue shown by `lody daemon status`. Approved for GA as implemented (2026-11-24 owner decision); desktop and mobile UI outage banners are explicitly deferred Post-GA. The desktop sidebar has since gained an offline mark that shows how long this machine can still execute; mobile has none.
- Executed validation: `apps/cli/tests/e2ee-runtime-execution.test.ts` ("backend outage windows")
  and `apps/cli/tests/lody-fleet-local-catalog.test.ts`, on synthetic ledgers with injected
  clocks. No real backend outage was run.
