# PR status follows GitHub events through `gh event listen`

Status: implemented
Translation: current

[中文](2026-12-23-pr-event-listeners.zh.md)

## Abstract

The PR reconciler read every active PR on a 20 or 60 second timer, so a few viewed
repositories emptied the shared GraphQL bucket and most reads found nothing new. The
Node daemon now follows up to five active PRs with `gh event listen` and reads a PR when
GitHub reports a change. Events only decide when to read; the existing query stays the one
source of PR state, and any PR without an attached listener is polled exactly as before.
The cost is one small process per followed PR and a `gh` of at least 2.105.

## Decision

- `pr-event-listeners.ts` owns the processes and reports `attached`, `changed` or
  `detached` per PR. A PR must stay wanted for ten seconds before a process starts. An
  exited listener restarts after one minute, or after a doubling delay up to an hour when
  it never attached, which covers a missing or old `gh`, no login, no access and refusal.
- Attachment is recognised only by the two status lines `gh` prints when it is ready.
  Every other line counts as detached, so a reworded message costs polling, not freshness.
- A signal is a time stamp in scheduler memory. A PR stays due until a query that started
  after the stamp succeeds. GitHub replays nothing, so attaching also counts as a change.
- Event reads keep the high-lane spacing of 20 seconds, pass the same quota gates, and
  can exceed the old background rate during bursts.
- An attached PR is still read every 60 seconds while checks run, the merge state is
  unknown or queued, or an automation waits on it, and every five minutes otherwise.
  Commit statuses set through REST, CI starts and merge-queue moves send no event.
  Looking for a newer PR on the same branch shares those reads; a branch without a PR
  keeps its own timer, because no listener would report its first one.

## Evidence

Observed on 2026-12-23 with `gh` 2.106.1 against public pull requests:

- The same token that lets `gh` subscribe gets `403 Event subscriptions are not enabled for
this account` when the request carries another User-Agent, including `gh api` with that
  header changed. GitHub's preview admits the client, not only the account.
- 42 check-suite events arrived 0.9 s (median) to 1.7 s (95th percentile) after their
  time stamp. A GraphQL read sent on arrival showed the finished suite all 42 times, so no
  settling delay is needed.
- One listener uses about 20 MB of physical memory on macOS.

## Alternatives

- **Subscribe over HTTP from the daemon.** One connection could serve every PR without
  extra processes, but it is refused for accounts outside the preview. Sending `gh`'s
  User-Agent would bypass GitHub's admission rule. Revisit when the API is generally open.
- **Hosted webhooks only.** They need the GitHub App and the cloud, so local projects and
  repositories without the App would keep polling.
- **Drop the timer while attached.** Several changes send no event, and an automation needs
  evidence younger than two minutes.
- **The Rust daemon as well.** It has its own poller and is opt-in; it keeps polling.

## Consequences

- A manual check re-run on a settled PR can appear up to five minutes late; its completion
  is still reported at once.
- A daemon killed without cleanup can leave listeners for at most an hour.
- Subscriptions count against the limit of 100 active ones per user and client.
- The status lines are not a documented contract. If they change, PRs return to polling
  and logs omit subprocess output.

## Verification

`pr-event-listeners.test.ts` pins the process lifecycle and backoff,
`pr-poll-scheduler.test.ts` ("PR event listeners") the read rate, in-flight events, failed
reads and the full path through a fake `gh`. A manual run of the poller against live public
PRs confirmed attachment, event-driven reads and shutdown on macOS. Windows was not tried.
