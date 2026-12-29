# Lody automatic notifications and independent channel delivery

Status: implemented
Translation: current

[简体中文](2026-10-13-agent-native-attention.zh.md)

## Abstract

Lody determines notification eligibility from trusted execution outcomes and input authors, without an agent notification tool, Inbox UI or new Web delivery. Desktop and mobile submit independently and may both alert. The one exception (2026-11-17, widened 2026-12-22) is that an open Lody desktop of the recipient suppresses their mobile pushes. The implementation keeps a small shared policy and compatible adapters, with no notification heartbeat table, retry queue or general cross-device arbitration. Live Activity producers are silent. Local tests cover the policy and transport; device display, sound and click behavior are not verified.

## Source policy and minimal contracts

The [shared module](../../../../packages/shared/src/notifications/index.ts) holds source facts, AttentionItem, a shared terminal payload schema and stable provider identity. MessageHandler uses the actual policy result's recipient, source and outcome. It does not import a generic intent/router/receipt framework or create an Inbox store.

The execution owner emits succeeded, failed, cancelled or unknown from the real terminal path, freezing requester and exact input author per invocation. Human success/failure/unknown outcomes may alert; cancellation, ordinary delegated output and unknown audiences do not. RPC provenance remains unknown until the existing history writer reads that exact input, without a new pre-prompt scan.

Session containment does not determine audience. A user request contributes its exact input id as a result origin. The Host exposes those origins only in active invocation context; MCP freezes them in the existing Operation configuration. RPC/steer may start before input history sync: before accepting an Operation, MCP resolves pending provenance from the exact input or rejects retryably without creating the Operation. This does not block ordinary prompt startup. A synthetic summary inherits the complete, recipient-scoped batch membership, without pretending it has a human author. Human input carrying a batch combines its own origin with inherited origins. Successful completion requires at least one of these requests to have neither active Operations nor unconsumed results; partial summaries and further delegation retain the same origins. Failed/unknown summaries need attention immediately. Missing old provenance remains unknown. Steer uses the current requester for completion queries and cannot inherit another recipient's origins.

The sole publication boundary runs after physical execution cleanup and Inbox settlement, rechecks Stop, and freezes the fact before releasing the prompt slot. Notification delivery is tracked by the existing Host work drain, independently of visible execution and automatic Inbox launch; a slow send cannot block either successor path. Failure bookkeeping cannot skip Inbox release. Each background desktop projection holds its own document lease; phone delivery holds none. Provenance lookup failure is fail-closed for notification, never a reason to fail or replay Agent work. No scheduling predicate, database table, notification queue or polling loop is added. User-owned Goal set/resume actions explicitly retain user audience; the active provider prompt already spans internal Goal continuations. See [session relations](../../../../specs/session-relations.md) and [orchestration rules](../../../../apps/cli/src/orchestration/AGENTS.md).

Schedules produce ordinary user turns. Success/failure/unknown follow the same policy and cancellation is silent; high-frequency schedules may alert every run. Conditions, digests, health episodes and prehandoff alerts are not implemented.

Success publication has gained two later gates, owned by `session/turn-completion.ts` and described in the [notification rules](../../../../apps/cli/src/lib/notifications/AGENTS.md): it first confirms history sync for up to 30 seconds, and it waits for agent-native work that outlives the prompt.

## Independent best-effort delivery

Each permitted target receives one bounded attempt. Failure, timeout, reconnection or a later lock does not retry or switch channels. Desktop DND, disabled desktop notifications or a visible source cannot suppress mobile. The only exception is the open-desktop rule below. Otherwise, two devices each alerting is accepted normal behavior, not only a rare race.

The control document stores only the latest terminal notification. Metadata carries a low-frequency 36-byte UUID activation index; the desktop reads only changed sources, with four concurrent reads. Each read waits up to ten seconds for the matching projection, because metadata and the control document sync separately, and a notification older than 60 seconds is dropped. Startup/reconnection establishes a baseline instead of replaying history. Recipient, identity, freshness, current settings and current source visibility are checked before display.

Mobile remains an optional authenticated cloud capability and carries optional bounded conversation/task and project display names. These names cross the cloud/provider boundary; raw tool commands, filesystem paths and errors do not. A bounded reply excerpt was added later ([decision](../feature/2026-10-23-notification-reply-preview.md)). Current protocols target permitted native subscriptions; legacy protocols retain their existing target behavior. Acceptance is not proof of device display or user reading. Local-only composition never acquires product-cloud notification capability.

The removed desktop sampler, notification heartbeat table, arbitration and notification journal are not reserved as empty interfaces. The open-desktop rule below reuses ordinary workspace presence instead. There is no outbox, route epoch, claim, cross-device read protocol or dedicated notification runtime.

## Open-desktop mobile suppression (2026-11-17, widened 2026-12-22)

The owner reversed part of the independent-channel decision. While any of the user's Lody desktop apps is open (not merely its daemon running), pushes to their phones are skipped: terminal outcomes, permission requests and questions. The desktop's own notification is unchanged. The first version (2026-11-17) required a focused window with recent input and skipped only terminal outcomes; the owner found phones still ringing while the desktop app was open and widened it on 2026-12-22.

- **Desktop side:** an Electron window publishes a `desktop-foreground` presence entry `{userId, instanceId, updatedAt}` into its active workspace room. It does so only when all of these hold:
  - the platform has the cloud `notifications` capability;
  - the per-computer setting (localStorage, default on) allows it;
  - the computer is awake and unlocked.

  Window focus, visibility and input do not matter; a window closed to the Dock or tray keeps its renderer, so it still counts. The kind keeps its original `desktop-foreground` name so older Hosts read new entries.

- **Write rate:** the entry is written once when the app opens and rides the existing 30s presence heartbeat. Quit, sleep, lock and teardown delete it actively.
- **Sleep and lock:** Electron main forwards `powerMonitor` suspend/resume and lock/unlock as `app.powerState`. Suspend or lock deletes the entry immediately. Suspend and lock are tracked separately, so a resume while the screen stays locked does not restore suppression. Linux has no lock events and relies on suspend and the TTL.
- **Host side:** `MessageHandler` checks the recipient across the presence replicas of every workspace the daemon hosts. A fresh entry skips `notifySessionCompleted` and `notifyPermissionRequested`; the permission Inbox record and the silent Live Activity summary still sync.
- **Fail-open:** only a fresh entry suppresses. Absence, staleness, an unjoined room and read failures all send.

Alternatives considered:

- **Convex heartbeat table (the cancelled M2):** rejected again. It needs continuous authenticated writes and a persisted schema, and Convex must not read Streams.
- **Reusing `session-viewing`:** rejected. It is published only from a mounted session view, and cannot distinguish a desktop from Web.

Remote Hosts see the entry because the renderer publishes to the cloud presence room, not only the local plane. Encrypted workspaces carry it under the minimal allowlist (user/instance IDs and a timestamp).

Accepted gaps:

- A desktop whose active workspace the finishing Host does not host is invisible to it, so the phone still rings.
- Old CLIs and old desktops keep sending.
- A crashed desktop, or one whose suspend event never reaches the renderer, may suppress pushes for up to the 90s TTL.
- A user who leaves the desktop app open and walks away without locking the screen gets no phone push; on Linux, without lock events, this also covers a locked screen.
- The entry tells workspace members and the Streams service that the user has a desktop open.

Tests cover freshness/recipient filtering, the minimal schema, transport heartbeat/teardown, the publisher's open/sleep/lock behavior, Host permission and completion suppression, and Host fail-open behavior. Real Electron lock behavior on each OS, and device delivery, are not verified.

## Compatibility and silent activity

`terminalNotifications` capability disables idle-completion inference for new CLI peers. `LegacyElectronSessionNotifier` isolates old idle completion and current permission observation, using the same host snapshot. Remove idle fallback only when the minimum supported CLI has the capability; retire permission observation separately when typed request projections replace it.

New producers require the outcome/versioned-permission protocol. The absence of capability negotiation prevents a transient probe failure from causing a lifetime downgrade or private-title fallback. Each new event attempts its own request even after an earlier transport failure; it never retries that event. The compatible backend must be deployed before such a CLI. Existing cloud action/port and IPC names remain transport boundaries for old callers, rather than a second internal finalization path. Desktop and mobile use one presentation catalog; legacy inputs without display context retain generic fallback copy.

The mobile summary hook never attaches permission alerts and keeps updating other work while permission is pending. Permission candidates only flush the throttled snapshot. Keep the original one-second input throttle, 250ms bridge debounce, native/settings gates, empty-summary behavior and scope teardown. The optional bridge alert field remains readable for legacy clients. Ordinary Push owns reminders independently of activity success.

## Architecture and verification limits

Ordinary types and pure functions suffice; no XState or new Effect Runtime is introduced. Existing SessionDocument/CloudPort and React bridge ownership are not a completed native Effect unit; wrapping those unfinished lifecycles would not complete a migration. Existing Effect execution/Inbox scopes retain resource, cancellation and recovery ownership; the change adds synchronous completion queries and uses the existing Promise delivery boundary. Tests exercise policy, real execution and schedule preparation, shared CRDT compatibility, mounted desktop/activity consumers and versioned transport. Regression traces cover five children returning in multiple batches, follow-up delegation, summary failure, Goal completion, full membership beyond the preview, and recipient isolation.

Global and per-source mute controls, mobile foreground-source suppression, fine-grained activity subscriptions and remote activity ordering are not implemented. Source pages retain their existing errors and requests. Native display, sounds, click navigation and mixed-version devices are not verified; local tests and builds do not establish delivery. The [native notification lifetime fix](../bug-fix/2026-09-20-notification-click-lifetime.md) remains valid.

## Concise presentation

The shared presentation module uses the conversation title as the notification title
(with a localized untitled fallback). The body contains outcome, optional project,
PR number and scheduled task name, omitting the task name when it equals the title.
Conversation title and schedule name are separate bounded fields. Successful work,
including schedules, omits status copy; failures, interruptions and attention requests
retain it. When all body context is absent, an open-conversation hint keeps the
push content nonempty. Desktop registers its catalog with i18next; native
push uses the same catalog, which now covers eight locales. A Schedule freezes its name on the exact user input as
`scheduleRun`, including that input id so manual edit-and-resend cannot inherit the
label accidentally. Automatic summaries use the frozen origin ids already tracked
by execution, selecting completed origins for success. Missing, mixed or more than
32 origins fall back to conversation copy. These bounded, leased reads happen after
execution release and never fetch GitHub or scan the transcript.

Display context remains optional on terminal projections and cloud DTOs; no history
backfill or new metadata index is required. It changes neither eligibility nor
provider identity. Mobile distinguishes approval/question; the existing desktop
status observer says “Attention needed” because it cannot prove the request kind.
Tests cover real history/control persistence, origin retention, mixed/manual inputs,
Unicode length bounds, bilingual payloads and unchanged destinations. Device layout
and truncation are not verified.

Associated PRs remain visible as `lody PR #1555` in the body. The optional bounded `pullRequestNumber` crosses the desktop projection and native push context. Prefer the latest open/draft association, otherwise the latest closed/merged association; modern records use array order and legacy records retain reportedAt/number compatibility, with URL-derived numbers preferred. This uses existing metadata without GitHub requests and preserves the conversation click route.
