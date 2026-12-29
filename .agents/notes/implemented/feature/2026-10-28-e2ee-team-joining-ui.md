# Team invitation and admission surfaces

Status: implemented
Translation: current

[中文](2026-10-28-e2ee-team-joining-ui.zh.md)

## Abstract

Personal-device pairing and ordinary organization membership do not provide a complete encrypted-team joining flow. Members join through email invitations or shared links, and an Owner or Admin approves each request explicitly. These surfaces retain pending progress, distinguish admission from key delivery, and reuse existing seat explanations. An unavailable applicant or optional directory stays separate from other members and ordinary workspaces. Installed desktops and the live service are unverified.

## Decisions and boundaries

- Email invitations and revocable shared links expire after 48 hours. The native host prepares the signed KeyPackage; a link alone grants no membership. All invitations admit Member, and only Owner can promote to Admin. The existing ordinary invitation cap and seat policy remain service-owned.
- The independent invitation pin survives login, desktop deep links, and switching between tokens. Pending native originals are recovered before treating a source as expired. A failed submission, offline device, unknown append, and delayed key delivery expose resumable states rather than replacing the original request.
- There is no background admission. The original design admitted email requests automatically; that was removed on 2026-11-23, and email and link requests both wait for explicit approval ([whitepaper §4](../../../../specs/e2ee/whitepaper.md#4-how-encrypted-collaboration-works)). Each member failure is isolated.
- The encrypted account directory supplies navigation and display labels, never device authorization. Optional directory failure cannot unload healthy ordinary work. Returning to a known ordinary route clears encrypted selection even when the route remounts during an outage; unresolved encrypted targets fail closed.
- The [native team runtime](2026-10-28-e2ee-team-joining-native.md) signs and retains requests; an older host shows an upgrade message.
- Settings provides invitations, a per-request approval list, revocation, and Owner promotion. Pending requests reuse the settings attention marker, scoped to the verified manager/account/workspace; a queue failure cannot hide key-update attention. Member removal and rotation are owned elsewhere.
- Role changes use the `setMemberRole(workspaceId, membershipId, role)` port and native management journal. The UI declares no role-management port or signer and waits for the result before showing promotion success. Joining transport DTOs have one canonical module, `packages/cloud-api/src/e2ee-members.ts`. Ledger decoding stays in core.

## Evidence and limits

The surfaces are `packages/components/src/components/settings/e2ee-team-settings.tsx` and `packages/components/src/components/pages/e2ee-member-join.tsx`. `packages/components/tests/e2ee-team-joining.test.tsx` covers retained progress, explicit approval, failure isolation and recovery with synthetic data.

Real email delivery, Stripe charging, installed desktop deep links, native keychain behavior, two-account end-to-end joining and cross-platform behavior are unverified.
