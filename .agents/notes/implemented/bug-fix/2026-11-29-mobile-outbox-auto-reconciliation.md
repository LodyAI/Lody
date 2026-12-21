# Automatically reconcile uncertain mobile Outbox and queued sends

Status: implemented
Translation: current

[中文](2026-11-29-mobile-outbox-auto-reconciliation.zh.md)

## Abstract

Native mobile conversations on iOS and Android intermittently stalled indefinitely on `"正在确认发送结果…"` (`phase = "unknown"` or `"uploaded"`), even across app restarts, and queued sends (`排队消息`) were worse because a landed `mq` entry hid the unconfirmed turn from the transcript while the persisted Outbox record continued locking the composer's Send button. Both clients now run bounded, non-replaying automatic `retryPendingInput` reconciliation for uncertain Outbox records in foreground and background, keep pre-invocation iOS host readiness failures as `not_sent` instead of `unknown`, bound foreground `previous_input_pending` waits, and keep unconfirmed or failed queued sends visible and actionable in the transcript until reconciliation confirms `:meta.messageQueueUpdatedAt` or settles the turn.

## Decision

- **Bounded non-replaying Outbox auto-reconciliation (`OutboxDispatcher.swift`, `SessionOutbox.kt`, `network.mjs`, `SessionController+Send.swift`)**:
  - *Trigger*: An Outbox record enters `unknown` or non-guide `uploaded` (for example after app suspension during `sending`, a bridge `send_timeout`, WebView replacement, or `:meta` dispatch-pointer failure after `:s:<id>` / `mq` append), or a foreground `waiting` record finds its `sendId` already cached in the transcript.
  - *Spread*: Scoped strictly to that conversation's Outbox slot; other conversations, unsent composer drafts, and active `sending` writes are unaffected.
  - *Recovery and dependencies*: Both foreground (live session) and background (connected catalog, within background slot budgets) call `ensureSession` followed by `retryPendingInput` at most 3 times per live/connected epoch (`0 ms`, `1 s`, `2 s`), releasing `inflight` between backoff sleeps so manual local removal remains responsive and resetting the 3-attempt budget only on a new `sendId` or an offline-to-live transition. Outcomes map deterministically by exact `sendId`/`turnId`: `settled` removes the record, `accepted` unlocks the composer (`rpcAccepted = false` without inferring active execution), `queued` transitions to `queued` after repairing `:meta.messageQueueUpdatedAt`, `not_saved` transitions to retryable `failed` keeping payload and ID, and `terminal` transitions to retryable `failed` with a fresh UUID.
  - *Base behavior and hazard*: Previously neither native client ever invoked `retryPendingInput` automatically, and `OutboxRecord.restore` / `SessionOutbox.loadInitial` preserved `unknown` across restarts, leaving `:meta.latestUserMsgId` or `:meta.messageQueueUpdatedAt` un-updated so online desktop daemons never woke up. Automatic recovery calls only `retryPendingInput`, which reads authoritative server state and repairs `:meta` pointers with newer-pointer guards without ever re-appending history or `mq`.
- **Keep pre-channel iOS readiness refusals out of `unknown` (`DataRuntime+Sessions.swift`)**: Pre-invocation `not_ready` and `invalid_params` guards before `channel.call(SendTurn)` return canonical `{"state":"not_sent","reason":"session_not_ready"}` (or `"invalid_params"`) instead of throwing after `OutboxDispatcher` set `started = true` or returning localized strings that bypassed background `session_not_ready` waiting.
- **Resume Roost inputs and repair non-dispatching pointers (`cloud-runtime/src/runtime/{index,session}.ts`)**: `watch('meta')` resumes `acceptedInputs` whenever the `meta` Flock replica is replaced or recovers from an unhealthy/failed read (not only on the first bootstrap), and `recoverRoostInput` repairs `:meta.latestUserMsgId` under a newer-pointer guard when an accepted Roost turn on a non-dispatching owner lacks its metadata pointer.
- **Keep unconfirmed queued sends actionable and bound `previous_input_pending` (`ChatTranscript.swift`, `LodyChatView+Transcript.swift`, `SessionEnvelope.swift`, `ChatScreen.kt`)**:
  - Unconfirmed (`unknown` / non-guide `uploaded`) and `failed` queued sends remain rendered in the transcript with their recovery action (and omitted from the passive queue sheet) even if `mq` already projected a `status == "queued"` entry, preventing `LodyChatView` or `ChatScreen` from hiding recovery UI while `canSend` is locked.
  - Confirmed `queued` Outbox records acknowledge once `queuedMessages` / `status == "queued"` carries the turn ID, while `"queued"` is excluded from `SettledUserStatuses` so unconfirmed queued turns reconcile `:meta.messageQueueUpdatedAt` before clearing. Deleting or promoting a queued row also discards any matching Outbox record.
  - Foreground `previous_input_pending` retries are bounded (`maxForegroundPendingWaits = 2` / `MAX_PREVIOUS_INPUT_WAITS = 2`) and fail retryably instead of holding `inflight` indefinitely.
  - Resting `unknown` rows on iOS display explicit `"消息尚未确认 · 核对并继续"` (`send.recover.title · send.recover.action`) copy when not actively reconciling, and omit duplicate `:delivery` rows when `pendingRoostInputs` already projects `inputState == "unknown"` or `inputRetryable == true`.

### Rejected alternatives

- **Automatically replay `sendTurn` for `unknown` Outbox records on restart**: Rejected because an interrupted `append` may already have committed on Loro Streams or the Roost owner; re-running `sendTurn` risks duplicate user turns or reviving tombstoned IDs.
- **Acknowledge `unknown` queued Outbox records as soon as `mq` contains the item**: Rejected because `sendTurn` appends `mq` before writing `:meta.messageQueueUpdatedAt`; dropping the Outbox record before `retryPendingInput` repairs `:meta` leaves an idle online computer unaware of the queued work.

## Verification

- iOS runtime & native checks: `apps/mobile/ios` `pnpm check`, `pnpm test` (`session-runtime.test.mjs`), `native.py --case outbox`, `native.py --case chat-delivery`, `native.py --case session-feed`, and `build.py`.
- Android mirrored runtime & Gradle suite: `apps/mobile/android/runtime` `npm run snapshot:check`, `npm test` (`create-send-protocol.test.mjs`), `npm run build`, and `./gradlew :app:testDebugUnitTest :app:assembleDebug :app:lintDebug` (`SessionOutboxTest.kt`).
- Limits: Exercised against deterministic synthetic Streams/Roost transports, injected clocks, and simulator/JVM harnesses; live cloud packet-loss scenarios on physical devices were not re-run here.
- Pull requests: [LodyAI/lody-ios#229](https://github.com/LodyAI/lody-ios/pull/229), [LodyAI/lody-android#110](https://github.com/LodyAI/lody-android/pull/110).
