# First-class per-user Bot Inbox store

Status: implemented
Translation: current

[中文](2026-12-30-bot-inbox-first-class.zh.md)

## Abstract

Bot action cards previously lived across three competing surfaces: `SessionMeta.bot.pendingDecision*`, `bot_message.actionResolutions`, and client-side `localStorage` dismissals. Bot Inbox cards are now first-class per-user records in `{workspaceId}:bi:{userKey}` written exclusively by the CLI daemon, with typed settlement paths per domain and deterministic root wakes.

## Decision

- **Per-user store**: Store canonical `BotInboxCardDoc` records in the lazy per-user Flock document `{workspaceId}:bi:{userKey}` instead of projecting metadata, history actions, or per-Bot task rooms. Private cards stay scoped to their human owner and avoid opening per-Bot Flock rooms on the first screen.
- **Single daemon writer and settlement ordering**: `BotInboxService` owns agent and human card mutations through `lody_bot_inbox` and `session/bot-inbox`. Agent writes preserve `engagementSource` and `engagedAt`. Human actions persist card settlement before enqueuing a deterministic root wake (`botInboxResolve:<cardId>`), avoiding partial-success races where dismissal clears a card before delivery.
- **Unified producers**: `lody_bot_send_message` creates and links canonical cards via `inboxCardId`, while `BotCollabRequestService` syncs incoming `pending` colleague requests into the recipient's Inbox store. `BotCollabInboxSource` keeps only outgoing notices and owner-local `draft_ready` review (sharing `dedupeKey: bot-collab:<requestId>` so no request appears twice and draft text never syncs into Flock).
- **Domain ownership**: Cards with domain kinds (`permission`, `secret`, `pr_gate`, `question`) or domain `subjectRef` prefixes reject generic `resolve`/`dismiss`. Permissions settle through the live ACP interaction response path, inline questions live in `SessionDoc.botQuestion` (`botQuestionAnswer:<questionId>`), and PR gates keep GitHub `headSha` guards.
- **Attention lifecycle**: Daemon sweeps (`BotInboxSweep`) expire due snoozes with deterministic wakes (`botInboxSnooze:<cardId>:<snoozeUntil>`), reset stale non-zero priorities after 24h (or for archived Bots and failed trees), reconcile automatic pacing around the top 3 non-protected active cards, escalate `effort` from real subject size, and prevent conflicting open PR cards.
- **System prompt discipline (approved 2026-12-31)**: `bot-system-prompt.md` adopts DevinBot's `bot_main` communication, voice/formatting, Needs-you hygiene, two-way vs one-way authorization doors, and scale examples verbatim with Lody tool names mapped; builtin Bot skills (including `bot-onboarding`) remain deferred.

## Alternatives rejected

- **Keeping metadata/history projections**: Preserved conflicting dismissal states and prevented snooze, pacing, and independent card lifecycle.
- **Per-Bot Flock rooms**: Violates lazy first-screen Inbox loading and mixes private owner cards with Bot task state.
- **Generic PATCH resolve for domain cards**: Lets chat actions bypass ACP permission handling, PR head-SHA verification, or credential flows.
- **Porting a Go/PostgreSQL control plane or removing the beta gate**: Lody remains local-first on Loro/Flock and the TypeScript CLI daemon; `botModeFeatureEnabledAtom` stays permanently gated off by default.

## Limits and trade-offs

- `lody_bot_inbox` and `lody_bot_question` run on the owner daemon in this version; shared-member routing is deferred.
- Legacy `bot_message.card` / `actionResolutions` remain read-only for older history rows without `inboxCardId`; no new card writes use `SessionMeta.bot.pendingDecision*`.
- Cross-member collaboration requests do not carry machine-local attachment refs because there is no cross-member attachment blob store here.
- Agent-facing secret request/vault cards remain deferred; connectors keep their native credential dialogs.
- Rust CLI parity (`apps/cli-rs/**`) is out of scope for this stack.

## Owners

- [CLI Bot rules](../../../../apps/cli/src/bot/AGENTS.md)
- [Bot UI rules](../../../../packages/components/src/components/bot/AGENTS.md)
- [Inbox rules](../../../../packages/components/src/inbox/AGENTS.md)
- [Loro Streams UserSpace](../../../docs/loro-streams-user-space.md)
