# Provider quota overview

Status: draft
Translation: current

[中文](provider-quota-overview.zh.md)

A person scanning configured Providers needs to identify the Provider and judge its remaining subscription quota directly from authoritative upstream rate-limit windows.

## Row structure

A Provider row presents identity and model/usage metadata, read-only remaining quota when reported, and a persistent named Provider management menu. All reported windows retain their names and percentages. Quota takes its own line beneath the identity rather than squeezing the name; additional windows wrap without hiding data behind a count or an intermediate details popover.

The quota group explicitly labels percentages as remaining quota. Refresh models/modes and delete belong to the Provider menu; deletion retains confirmation. Clicking the identity area still opens Provider configuration. Hover must not move or cover controls or reserve empty hidden-action slots. No quota is fabricated when usage is unavailable.

## Evidence

- [Provider row](../packages/components/src/components/settings/provider-row.tsx)
- [Read-only quota summary](../packages/components/src/components/settings/provider-usage-summary.tsx)
- [Browser behavior](../packages/components/tests/e2e/desktop-settings-layout.spec.ts)
- [Provider tests](../packages/components/tests/provider-row-reauthentication.test.tsx)

## Capability-gated refresh

Subscription quota requires the Provider’s advertised Core `rateLimits` capability. Active refresh additionally requires `query: true`; builtin account-mode applicability remains enforced. Opening the composer or Agent settings and opening the usage popover revalidates through the existing Machine RPC route while keeping cached values visible. Unsupported providers show no subscription quota; context occupancy retains its independent eligibility. Failure or ambiguous empty v1 results preserve cached quota.
