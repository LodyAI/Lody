# Remove the product telemetry allowlist

Status: implemented
Translation: current

[中文](2026-12-05-remove-telemetry-allowlist.zh.md)

## Abstract

Since [PR #3354](https://github.com/LodyAI/Lody/pull/3354), every PostHog upload was limited to 29
registered event names and, per event, a few closed enum or boolean properties. Most of the events
the code captures never arrived: CLI session lifecycle events such as `session/init_completed` and
`session/turn_completed`, onboarding and referral events, and fields such as `submit_route` or
`session_id` on registered events. The product owner decided on 2026-12-05 to remove both the
event-name and the property allowlist, so application events now upload with the properties their
callers capture. The shared key denylist, `$` SDK-field limits, fixed exception categories, disabled
replay/autocapture/pageview capture, the usage sharing switch and the local-build hard disable all
remain. The trade-off is that privacy now depends on callers: a sensitive value under a key that the
denylist does not name is uploaded.

## Decision

- There is no event-name allowlist on any surface. The browser upload projection
  (`packages/components/src/lib/posthog-privacy.ts`) still drops SDK-reserved `$` events other than
  `$identify` and `$exception`; the CLI (`apps/cli/src/lib/analytics/posthog.ts`) only ever sends its
  own events.
- There is no per-event property allowlist. Non-`$` properties upload as captured, including opaque
  workspace, session and machine identifiers, model and mode selections, custom `agent_type`
  values and nested objects.
- `POSTHOG_PROPERTY_DENYLIST` moved to `@lody/shared/analytics` so the browser capture helpers, the
  browser upload projection and the CLI apply one list. It removes credentials, URLs, paths, names,
  branch and repository names, and error text by exact top-level key.
- `$` fields stay limited to ingestion and coarse platform/OS/SDK metadata, and `$exception` keeps
  only its fixed redacted categories (no application properties except `user_id`).
- Call sites that the allowlist used to sanitize stop sending what would now leak: open-in-IDE and
  open-in-file-manager failures carry raw launcher and OS error text under `error_message` (removed),
  viewer tab events no longer send `viewer_tab_id` (it can be a workspace file path), and managed
  runtime install failures no longer send the runtime host.
- The public privacy policy and CLI reference describe the new collection in every locale.

## Alternatives considered

- Remove only the event-name allowlist and keep the per-event property projection. This would have
  kept the published "minimal counts" promise, but most diagnostic value (route, durations,
  identifiers, reasons) would still be dropped. The owner chose full removal.
- Also remove the `$` SDK-field limits. This would upload URLs, page titles, element text and screen
  fingerprints that the SDK attaches automatically; the owner kept those limits.

## Consequences

- Adding an event or a property no longer needs a change in shared analytics code. A caller that
  captures user-authored text, paths, hostnames or raw errors under a key outside the denylist leaks
  it; the denylist is the only structural guard.
- Events that were previously dropped start arriving with no history before this change, so trend
  comparisons across the release boundary are not meaningful.
- Older clients keep the allowlist until updated.

## Verification

- `packages/components/tests/posthog-provider.test.ts` pins the browser upload projection: unknown
  application events and properties pass, `$snapshot`/`$autocapture`/`$pageview` and extra `$` fields
  are dropped, denylisted keys are removed.
- `packages/components/tests/posthog-analytics.test.ts` pins the capture-time denylist.
- `apps/cli/tests/instrument.test.ts` pins CLI batches: properties upload, denylisted and `$` keys are
  removed, SDK attribution cannot be overridden.
- `pnpm --filter @lody/components test:posthog-browser` exercises the real SDK in Chromium/WebKit;
  its negative control still fails.
- Unverified: no production ingestion was observed.
