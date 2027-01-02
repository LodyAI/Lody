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
- Settings provides invitations, a per-request approval list, revocation, and Owner promotion. Each request says what this device can check: it came through the link; this device cannot tell, so the two people compare a code over the phone; or the check failed, which offers no approval.
- That code is the safety number the native apps show and ask for on the same request: 30 digits from a hash of the key package (`memberSafetyNumber`, and `derive_invite_safety_number` in the Rust client), so any two clients can be compared. Each side takes it from the key package it holds itself: the approver from the one that would be let in, the applicant from the one this device retained. Asking “was that you?” is not enough, because a dishonest relay can list a real person with a key of its own, and that person truthfully says yes. The usual 8 digits are too few, because a relay can try keys until they match.
- A new link carries the offer that this device signed, because the relay could name another genesis or checkpoint under the same token. The device keeps that offer beside the link’s secret, and copying the link again from the list uses it, never the relay’s entry. A link made on another device, or before the offer was kept, cannot be copied. After a revocation only the secret stays: it still checks requests that came through the link.
- A refusal refuses nothing once this device has signed the admission: the host answers `allowed`, Settings says so, and approving again finishes it. Every host reads the member limit and payment state before signing, so a full or unpaid workspace signs nothing and its request can be refused. Once signed, the relay’s word about seats no longer counts: it may keep the admission and append it later.
- Only the join page continues a request. Someone who was allowed after leaving it is led back there, on the device that asked, from Home and from the workspace’s own page. Both ask the relay first, because the account may be a member through another device while this request still waits or was refused; the join page verifies the admission. In a browser one invitation carries one request, so after a cancel the page asks for a new link. A workspace that was joined there opens by itself once the workspace directory lists it, because its route sends an unlisted workspace elsewhere. A link offer without its fragment secret is not submitted: the device that made the link would read that request as tampered. The relay preview names no inviter, so the page says “the person who invited you”.
- Pending requests reuse the settings attention marker, scoped to the verified manager/account/workspace; a queue failure cannot hide key-update attention. Member removal and rotation are owned elsewhere.
- Role changes use the `setMemberRole(workspaceId, membershipId, role)` port and native management journal. The UI declares no role-management port or signer and waits for the result before showing promotion success. Joining transport DTOs have one canonical module, `packages/cloud-api/src/e2ee-members.ts`. Ledger decoding stays in core.

## Evidence and limits

The surfaces are `packages/components/src/components/settings/e2ee-team-settings.tsx` and `packages/components/src/components/pages/e2ee-member-join.tsx`. `packages/components/tests/e2ee-team-joining.test.tsx` covers retained progress, explicit approval, failure isolation and recovery with synthetic data.

Someone who was allowed after leaving the invitation gets back to it on that device through a card on Home, or by opening the workspace from the list or its address. If the relay takes longer than 5 seconds to confirm that, the workspace’s own page shows device pairing until it does, which a new member without another device cannot complete.

Real email delivery, Stripe charging, installed desktop deep links, native keychain behavior, two-account end-to-end joining and cross-platform behavior are unverified.
