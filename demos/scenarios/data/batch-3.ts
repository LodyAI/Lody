import type { DemoSessionSpec } from '../../schema.ts';

export const BATCH_3_SESSIONS: DemoSessionSpec[] = [
  {
    key: 'hist-041',
    title: 'swift 6 actor error in DraftStore',
    agentId: 'demo-claude',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 123,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `Flipped \`SWIFT_STRICT_CONCURRENCY = complete\` on \`RelayApp\` in Xcode 16 and \`DraftStore.swift\` won't build anymore:

\`\`\`
Sources/Sync/DraftStore.swift:48:19: error: sending 'self.pendingDrafts' risks causing data races
        await api.flushDrafts(pendingDrafts)
                  ^~~~~~~~~~~~~~~~~~~~~~~~~~
Sources/Sync/DraftStore.swift:48:19: note: task-isolated 'self.pendingDrafts' is passed as a 'sending' parameter; Uses in callee may race with later task-isolated uses
\`\`\`

How should we isolate \`DraftStore\` cleanly without sprinkling \`@unchecked Sendable\` everywhere?`,
        reply: [
          'The warning triggers because `DraftStore` is an un-isolated `@Observable` class, so passing its mutable `[UUID: ThreadDraft]` dictionary into an `async` call crosses an isolation boundary.',
          '',
          'Make `DraftStore` an `actor` or isolate just the flush method by snapshotting a `Sendable` value array before calling `api.flushDrafts`:',
          '',
          '```swift',
          'actor DraftSyncCoordinator {',
          '  private var pendingDrafts: [UUID: ThreadDraft] = [:]',
          '',
          '  func flush(using api: RelayClient) async throws {',
          '    let batch = Array(pendingDrafts.values)',
          '    try await api.flushDrafts(batch)',
          '    for draft in batch {',
          '      pendingDrafts.removeValue(forKey: draft.id)',
          '    }',
          '  }',
          '}',
          '```',
          '',
          'Wait — if `ThreadDraft` holds an `AttributedString`, make sure you convert it to plain Markdown `String` inside the snapshot so the payload stays `Sendable`.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'try @MainActor instead',
        reply: [
          'Keeping `DraftStore` on `@MainActor` works well if SwiftUI composer views bind directly to `pendingDrafts`. You still want to snapshot the array and check `updatedAt` before removing flushed entries so edits made while the request is in flight don’t get wiped:',
          '',
          '```swift',
          '@MainActor @Observable',
          'final class DraftStore {',
          '  private(set) var pendingDrafts: [UUID: ThreadDraft] = [:]',
          '',
          '  func flush(using api: RelayClient) async throws {',
          '    let snapshot = Array(pendingDrafts.values)',
          '    guard !snapshot.isEmpty else { return }',
          '    try await api.flushDrafts(snapshot)',
          '    for sent in snapshot where pendingDrafts[sent.id]?.updatedAt == sent.updatedAt {',
          '      pendingDrafts.removeValue(forKey: sent.id)',
          '    }',
          '  }',
          '}',
          '```',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `That cleared line 48, but now \`DraftPersistenceTests.swift\` fails to compile when injecting the mock client:

\`\`\`
Tests/SyncTests/DraftPersistenceTests.swift:22:24: error: call to main actor-isolated initializer 'init(storage:)' in a synchronous nonisolated context
    let store = DraftStore(storage: inMemoryDB)
                ^
\`\`\``,
        reply: [
          'Mark the test struct (or the test method) with `@MainActor` since Swift Testing runs `@Test` functions non-isolated by default unless annotated:',
          '',
          '```swift',
          '@MainActor',
          '@Suite("DraftStore")',
          'struct DraftPersistenceTests {',
          '  @Test func keepsNewerEditDuringFlush() async throws {',
          '    let store = DraftStore(storage: .inMemory)',
          '    // ...',
          '  }',
          '}',
          '```',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Okay, updated both `DraftStore.swift` and `DraftPersistenceTests.swift`. Can you add the concurrent edit test case too so we know `updatedAt` prevents clobbering?',
        reply: [
          'Added `keepsNewerEditDuringFlush` in `Tests/SyncTests/DraftPersistenceTests.swift` using a `CheckedContinuation` inside `MockRelayClient.flushDrafts` to pause mid-request, mutate the same `draft.id` on `@MainActor`, resume the network call, and assert the newer body remains in `pendingDrafts`.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'run xcodebuild test',
        reply: [
          'Ran `xcodebuild test -scheme RelayApp -destination "platform=iOS Simulator,name=iPhone 16" -only-testing:SyncTests/DraftPersistenceTests`:',
          '',
          '- `DraftStore.swift` compiled with zero Swift 6 concurrency warnings.',
          '- All 7 tests in `DraftPersistenceTests` passed.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-042',
    title: 'heic share sheet oom crash',
    agentId: 'demo-claude',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 126,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `QA hit an OOM crash attaching 48MP ProRAW/HEIC photos from Photos.app into the Relay Share Extension:

\`\`\`
Exception Type: EXC_RESOURCE
Exception Subtype: MEMORY
Exception Message: (limit 120 MB) Highwatermark reached in RelayShareExtension
0 CoreGraphics  CGImageCreateWithJPEGDataProvider + 44
1 UIKitCore     -[UIImage initWithData:] + 88
2 RelayShare    ShareAttachmentLoader.prepareUpload(url:) + 164
\`\`\``,
        reply: [
          '`ShareAttachmentLoader.prepareUpload(url:)` calls `UIImage(data:)` and then `jpegData(compressionQuality:)`, which decodes the full 48MP bitmap (~192 MB uncompressed RGBA) inside the 120 MB Share Extension ceiling.',
          '',
          'Use `CGImageSourceCreateThumbnailAtIndex` to downsample straight from disk without ever materializing the full pixel buffer:',
          '',
          '```swift',
          'func downsampleImage(at url: URL, maxPixelSize: CGFloat = 2048) throws -> Data {',
          '  let sourceOpts = [kCGImageSourceShouldCache: false] as CFDictionary',
          '  guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOpts) else {',
          '    throw ShareError.unreadableImage',
          '  }',
          '  let thumbOpts = [',
          '    kCGImageSourceCreateThumbnailFromImageAlways: true,',
          '    kCGImageSourceShouldCacheImmediately: true,',
          '    kCGImageSourceCreateThumbnailWithTransform: true,',
          '    kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,',
          '  ] as CFDictionary',
          '  guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOpts) else {',
          '    throw ShareError.downsampleFailed',
          '  }',
          '  return try encodeJPEG(cgImage, quality: 0.85)',
          '}',
          '```',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'still crashing on ios 18 when a user selects 5 photos at once from the share sheet',
        reply: [
          'The loop in `ShareViewController` maps all `NSItemProvider` items concurrently inside a `TaskGroup`, so 5 thumbnails still overlap in memory alongside `UIImage` previews.',
          '',
          'Wrap each iteration in `autoreleasepool` and process attachments sequentially (one at a time, writing each transcoded JPEG straight to the App Group `tmp/pending-uploads/` directory before starting the next). Tested with five 48MP HEIC images on an iPhone 15 Pro simulator: peak footprint stayed around 34 MB.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-043',
    title: 'Universal link drops query params on cold launch',
    agentId: 'demo-codex',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 129,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `Tapping a Slack/email link to a specific comment opens the thread in \`relay-ios\`, but doesn't scroll to the comment. It works fine when the app is already backgrounded, just not on cold launch.

Here's the incoming URL and our AASA snippet:
\`\`\`json
{
  "applinks": {
    "details": [{
      "appIDs": ["9K4M2X8P1Q.com.relayhq.ios"],
      "components": [
        { "/": "/w/*/t/*", "?": { "comment": "?*" } },
        { "/": "/w/*/t/*" }
      ]
    }]
  }
}
\`\`\`
URL: \`https://app.relay.example/w/eng-infra/t/thr_9912?comment=msg_441&from=email\``,
        reply: [
          'On cold launch, `RelayApp.swift` stores `pendingDeepLink` as `URLComponents(url: url, resolvingAgainstBaseURL: false)?.path` in `@SceneStorage`, which strips `queryItems` before `ThreadDetailView` mounts.',
          '',
          'Store the full `url.absoluteString` (or a `DeepLinkTarget` struct encoding `workspaceSlug`, `threadId`, and `commentId`) in `RouterState`, and only clear `pendingDeepLink` once `ThreadDetailView` confirms the target comment row has scrolled into view.',
        ].join('\n'),
      },
      {
        authorId: 'local:hannah-cho',
        authorName: 'Hannah Cho',
        user: 'Wait — on `relay-web` we actually support both `?comment=msg_441` and `#comment-msg_441` anchors in notification emails. Should iOS parse the fragment fallback too so older emails don’t break?',
        reply: [
          'Yes, parsing the fragment keeps older notification links working with zero server change:',
          '',
          '```swift',
          'let commentId = components.queryItems?.first(where: { $0.name == "comment" })?.value',
          '  ?? components.fragment.flatMap { fragment in',
          '    fragment.hasPrefix("comment-") ? String(fragment.dropFirst("comment-".count)) : nil',
          '  }',
          '```',
          '',
          'Added cases for both `?comment=` and `#comment-` in `Tests/RoutingTests/DeepLinkParserTests.swift`.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'what about cold launch when the user isn’t signed in yet?',
        reply: [
          'If `AuthSession.current == nil`, `RouterState.queuePendingLink(url)` holds the parsed `DeepLinkTarget` in memory (and in `UserDefaults` with a 15-minute TTL) instead of immediately trying to navigate. Right after sign-in finishes and workspaces load, `RootView` replays and clears it.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-044',
    title: 'apns sandbox push silently fails',
    agentId: 'demo-claude',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 132,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `Debug builds installed from Xcode aren't receiving any APNs notifications, even though TestFlight builds work fine and \`didRegisterForRemoteNotificationsWithDeviceToken\` returns a hex token. What's missing?`,
        reply: [
          'Check two things in `RelayApp.entitlements` and the registration call:',
          '',
          '1. Debug builds signed with a Development profile use `api.sandbox.push.apple.com`, whereas TestFlight uses production `api.push.apple.com`. If `relay-ios` sends the token to `relay-api` without an `environment: "sandbox" | "production"` field, the backend pushes to the production endpoint and APNs rejects the sandbox token with `BadDeviceToken`.',
          '2. In `PushRegistrationService.swift`, inspect `aps-environment` from the embedded provisioning profile (or `#if DEBUG` as a fallback only for local Xcode runs) and include `apnsEnv` in `POST /v1/devices/push-token`.',
          '',
          '```swift',
          '#if DEBUG',
          'let apnsEnv = "sandbox"',
          '#else',
          'let apnsEnv = Bundle.main.isSandboxReceipt ? "sandbox" : "production"',
          '#endif',
          '```',
          '',
          'Note that `Bundle.main.appStoreReceiptURL?.lastPathComponent == "sandboxReceipt"` is true for TestFlight builds too, which still talk to **production** APNs — so don’t use the receipt check to pick sandbox APNs.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-045',
    title: 'SwiftUI List scroll jumps when syncing thread replies',
    agentId: 'demo-kimi',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 135,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `When a user is scrolled midway up a long thread reading older messages and background sync inserts 3 new replies at the bottom, the SwiftUI \`ScrollView\` + \`LazyVStack\` jumps 200pt down on iOS 18. How do we lock their scroll position?`,
        reply: [
          'On iOS 17+, `scrollPosition(id: $topVisibleMessageId, anchor: .top)` combined with `scrollTargetLayout()` on the `LazyVStack` preserves the viewport anchor automatically when items append below the visible rect, as long as each row uses a stable `Message.id` rather than array index.',
          '',
          '```swift',
          'ScrollView {',
          '  LazyVStack(alignment: .leading, spacing: 12) {',
          '    ForEach(messages) { message in',
          '      MessageRow(message: message)',
          '        .id(message.id)',
          '    }',
          '  }',
          '  .scrollTargetLayout()',
          '}',
          '.scrollPosition(id: $scrolledMessageId, anchor: .top)',
          '```',
          '',
          'Also check whether `withAnimation` wraps the sync array update — removing implicit animation on remote background appends prevents `LazyVStack` from re-estimating offscreen row heights mid-scroll.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Switched to `scrollTargetLayout()` and dropped the `withAnimation` wrapper on remote sync. Now it holds position when reading up top, though tapping "Jump to latest" sometimes lands 40pt short of the newest reply.',
        reply: [
          'Append an invisible 1pt `Color.clear.frame(height: 1).id("thread-bottom-anchor")` below the `ForEach` and call `proxy.scrollTo("thread-bottom-anchor", anchor: .bottom)` instead of targeting the last message ID, since variable-height markdown rows aren’t measured until they enter the viewport.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-046',
    title: 'Coalesce bursty APNs wakes in relay-api push worker',
    agentId: 'demo-claude',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 138,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `When someone pastes 12 rapid messages into a thread, \`relay-api\` fires 12 separate APNs pushes to every follower's iPhone in 2 seconds. Apple throttled a couple devices and users get buzzed 12 times.

Here's one of the raw jobs hitting \`src/workers/push-dispatcher.ts\`:
\`\`\`json
{
  "jobId": "push_81a9c",
  "userId": "usr_0192",
  "threadId": "thr_4481",
  "eventType": "reply.created",
  "collapseKey": null,
  "createdAt": "2026-12-12T14:22:08.412Z"
}
\`\`\``,
        reply: [
          'Two complementary fixes in `src/workers/push-dispatcher.ts`:',
          '',
          '1. Set `apns-collapse-id` to `thread:${threadId}` so APNs replaces unviewed banners on the lock screen for the same thread.',
          '2. Buffer `reply.created` notifications in a short 2.5-second Redis debounce window keyed by `push:debounce:${userId}:${threadId}` before dispatching, while letting `mention.created` bypass the debounce immediately.',
          '',
          '```ts',
          'const debounceKey = `push:debounce:${job.userId}:${job.threadId}`;',
          'const count = await redis.incr(debounceKey);',
          'if (count === 1) {',
          '  await redis.pexpire(debounceKey, 2500);',
          '  await pushQueue.add("flush-thread-push", job, { delay: 2500, jobId: debounceKey });',
          '}',
          '```',
        ].join('\n'),
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'If 4 messages land inside the 2.5s window, does the flushed notification say "4 new replies" or just show the latest message?',
        reply: [
          'Have `flush-thread-push` query the latest unread reply count for `(userId, threadId)` since the debounce started. If `unreadInWindow > 1`, format the `aps.alert.subtitle` as `"3 new replies"` and keep the most recent message snippet in `body` so the user gets context without stale text.',
        ].join('\n'),
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'Don’t forget `jobId: debounceKey` in BullMQ — if `flush-thread-push` stays in `completed` state, can the next burst 10 minutes later fail to enqueue?',
        reply: [
          'Right, BullMQ deduplicates against retained completed jobs unless `removeOnComplete: true` is set (or the `jobId` includes a time bucket). Set `removeOnComplete: true, removeOnFail: 100` on `flush-thread-push` and delete `debounceKey` at the start of the worker handler before reading Postgres.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-047',
    title: 'Retry offline outbox mutations with exponential backoff after 503 errors',
    agentId: 'demo-codex',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 141,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `Right now \`OfflineOutbox.swift\` immediately marks a queued reply as \`.failed\` on any non-2xx HTTP status, so a 3-second deploy blip on \`relay-api\` leaves a red error banner on the user's message until they tap Retry manually.`,
        reply: [
          'Partition status codes in `OutboxTransport.swift`:',
          '',
          '- **Retryable**: `408`, `429`, `500`, `502`, `503`, `504`, plus `URLError` transient codes (`.timedOut`, `.networkConnectionLost`, `.notConnectedToInternet`).',
          '- **Terminal**: `400`, `401` (after token refresh fails), `403`, `404`, `422`.',
          '',
          'Persist `attemptCount: Int` and `nextRetryAt: Date` in the local outbox row so force-quitting the app doesn’t reset backoff. Respect the `Retry-After` header when `relay-api` sends `429` or `503`; otherwise compute `min(300, pow(2, attempt) + jitter)` seconds.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'What if the user regains cell signal in the subway? We shouldn’t make them wait 120 seconds for the backoff timer when `NWPathMonitor` just flipped to `.satisfied`.',
        reply: [
          'Reset `nextRetryAt = .now` for all pending `.retryScheduled` items whenever `NWPathMonitor` transitions from `.unsatisfied` / `.requiresConnection` to `.satisfied` (or when the app returns to `.active` scene phase), while keeping `attemptCount` capped so a permanently broken `500` endpoint still backs off on the next failure.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'can we skip the retry if the user deletes their pending message locally?',
        reply: [
          'Yes — check `outboxStore.exists(mutation.id)` right before firing the request and again before writing the ACK. If the user cancels/deletes a queued draft locally while offline, delete the row directly from `OfflineOutbox` instead of sending a `POST` followed by a `DELETE`.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Added unit tests with a fake clock in `OutboxBackoffTests.swift` — all 9 passing. Ready to wrap up.',
        reply: [
          'Looks clean. One final check: cap `attemptCount` at 8 retries (~15 minutes total span) before moving the row to `.needsManualRetry` so a broken payload doesn’t burn battery indefinitely in the background.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-048',
    title: 'widgetkit timeline stale data',
    agentId: 'demo-claude',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 144,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `The iOS Home Screen unread count widget keeps showing "3 unread" hours after the user cleared everything in the main app.`,
        reply: [
          '`InboxRepository.markAllRead()` updates the main app’s SQLite file, but never writes the updated summary to the shared App Group container or notifies `WidgetCenter`.',
          '',
          'Write a compact `WidgetInboxSnapshot` JSON into `FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.relayhq.ios")` whenever unread counts change, and call `WidgetCenter.shared.reloadTimelines(ofKind: "RelayInboxWidget")` debounced to at most once every 2 seconds.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Also, when `relay-ios` receives a background push while suspended, can the notification extension update the widget snapshot too?',
        reply: [
          'Yes — both `UNNotificationServiceExtension` and the main app share the `group.com.relayhq.ios` container, and `WidgetCenter.shared.reloadAllTimelines()` is safe to call from the extension as long as you write the snapshot file atomically with `.atomic` before calling `reloadTimelines`.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-049',
    title: 'Compare SwiftData vs raw GRDB SQLite for offline thread full-text search',
    agentId: 'demo-gemini',
    mode: 'fast',
    createdAtOffsetHours: 147,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `We're planning offline search across cached Relay threads and messages (up to ~25k messages per workspace on device). Should we stick with SwiftData \`@Model\` predicates or bring in \`GRDB.swift\` with SQLite FTS5?`,
        reply: [
          'For 25k messages with offline prefix/phrase search and snippet highlighting, go with **GRDB + FTS5** (keeping SwiftData only if you want zero-SQL CRUD on tiny settings tables, or replacing it completely for synced entities).',
          '',
          'Why SwiftData falls short here:',
          '- `#Predicate` compiles `localizedStandardContains` down to SQLite `LIKE`, which forces full table scans and lacks tokenization, stemming, or relevance ranking.',
          '- Cross-actor background sync in SwiftData requires juggling separate `ModelContext` instances and manually merging `ModelIdentifier` changes back to `@MainActor`, which is error-prone under Swift 6 strict concurrency.',
          '',
          'With GRDB:',
          '- `DatabasePool` gives concurrent WAL reads from SwiftUI while a single background writer actor imports sync deltas.',
          '- An `fts5` virtual table (`tokenize = "unicode61 remove_diacritics 2"`) supports instant prefix queries (`query*`) and `snippet()` highlights out of the box.',
          '- `ValueObservation` streams reactive updates straight into `@Observable` stores without fighting `@Query` main-thread coupling.',
          '',
          'If you want a migration path, start by indexing `cached_messages` into a dedicated `search.sqlite` GRDB `DatabaseQueue` before deciding whether to move the whole offline cache.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-050',
    title: 'Cancel stale BGAppRefreshTask before sign-out',
    agentId: 'demo-codex',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 150,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `We saw a Sentry error where \`BackgroundSyncTask\` woke up after a user signed out and tried to write sync cursors for the old \`workspaceId\` into the freshly wiped database.`,
        reply: [
          'Cancel pending background tasks in `AuthCoordinator.signOut()` and guard the task handler itself:',
          '',
          '```swift',
          'BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: BackgroundSyncTask.identifier)',
          '```',
          '',
          'Because an already-executing `BGAppRefreshTask` isn’t stopped by `cancel(taskRequestWithIdentifier:)`, also capture the active `userId` at task start, check Keychain credentials before opening the workspace DB, and hook `task.expirationHandler` to cancel the Swift `Task` cleanly.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'What if the user signs out and immediately signs into a different Relay account before iOS schedules the next refresh?',
        reply: [
          'Include `expectedUserId` check inside the background sync entry point: read `AuthSession.loadCurrentUserId()` inside the sync actor, abort if `nil`, and use per-user database directories (`Application Support/Relay/users/<userId>/sync.sqlite`) so two accounts can never share a cursor table.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Makes sense. Can we trigger `e2e` simulate launch on the simulator to test the `expirationHandler` path?',
        reply: [
          'You can trigger it in LLDB during an Xcode debug run:',
          '',
          '```lldb',
          'e -l objc -- (void)[[BGTaskScheduler sharedScheduler] _simulateLaunchForTaskWithIdentifier:@"com.relayhq.ios.bg-sync"]',
          'e -l objc -- (void)[[BGTaskScheduler sharedScheduler] _simulateExpirationForTaskWithIdentifier:@"com.relayhq.ios.bg-sync"]',
          '```',
          '',
          'Added a unit test in `BackgroundSyncTests.swift` that injects a cancelled `Task` and asserts `syncCursor` remains untouched when `AuthSession` is empty.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Ran the LLDB expiration check locally — task sets `setTaskCompleted(success: false)` within 50ms and no leftover DB files get created.',
        reply: [
          'Clean. Watch out for one detail in `BackgroundSyncTask.scheduleNext()`: only schedule the next `BGAppRefreshTaskRequest` when `AuthSession.isAuthenticated` is true, otherwise sign-out leaves no work scheduled anyway.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-051',
    title: 'Fix UNNotificationServiceExtension 24MB memory crash when decrypting rich push',
    agentId: 'demo-claude',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 153,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `Production users with large image attachments in thread replies are getting fallback \`"New notification"\` banners because the \`NotificationService\` extension keeps getting killed by Jetsam:

\`\`\`
Termination Reason: RUNNINGBOARD 0xdead10cc
Process: RelayNotificationService [4812]
Memory limit: 24 MB (exceeded: 26.4 MB)
Last frame: CryptoKit.ChaChaPoly.open(_:using:) + 112
\`\`\``,
        reply: [
          'In `RelayNotificationService/NotificationService.swift`, the extension loads the encrypted push payload, decrypts the JSON, and then downloads both the sender avatar and the message attachment image at full resolution into `Data` before writing `UNNotificationAttachment`.',
          '',
          'Three changes to stay well under 24 MB:',
          '1. Stream attachment downloads with `URLSession.download(for:)` directly to disk (`tmp/`) instead of `URLSession.data(for:)`.',
          '2. Downsample downloaded images to `maxPixelSize: 600` via `CGImageSourceCreateThumbnailAtIndex` with `kCGImageSourceShouldCache: false`.',
          '3. Wrap the attachment fetch in `Task.withTimeout(.seconds(4))` so slow cellular links fall back to text-only before the 30-second APNs extension cutoff.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Switched to `URLSession.download(for:)` and `CGImageSourceCreateThumbnailAtIndex`, but Instruments Allocation still shows a spike to 23.1 MB when both an avatar and an inline PNG arrive together.',
        reply: [
          'Right now `async let avatar = fetchAvatar(...)` and `async let media = fetchAttachment(...)` run concurrently inside the extension, so CoreGraphics decodes both PNGs at the same time.',
          '',
          'Run them sequentially inside separate `autoreleasepool` blocks, and skip fetching the sender avatar whenever an inline image attachment is present (iOS already shows the attachment thumbnail prominently on the right side of the banner).',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Also noticed `RelaySyncCore` framework is linked into `RelayNotificationService` — is pulling in the whole sync module costing us memory at extension launch?',
        reply: [
          'Yes — linking `RelaySyncCore` drags in SQLite/GRDB and SwiftUI dependencies just to call `ChaChaPoly.open`. Extract the ~140-line `PushDecryptor` + `KeychainPushKeyStore` into a tiny `RelayCryptoLite` target with zero UI/DB dependencies.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Split `RelayCryptoLite` out. Peak memory dropped to 11.4 MB on a 4K PNG attachment! Wait — what if `contentHandler` fires while `serviceExtensionTimeWillExpire()` is called concurrently?',
        reply: [
          'Guard `contentHandler` with an `OSAllocatedUnfairLock<Bool>` (`hasDelivered`) so whichever path runs first—normal completion or `serviceExtensionTimeWillExpire()`—calls `contentHandler` once and cancels the in-flight download task.',
        ].join('\n'),
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'On the `relay-api` side, do we need to trim `avatarUrl` or truncate long markdown bodies before encrypting so we don’t blow the 4 KB APNs ceiling either?',
        reply: [
          'Keep `PushPayload` body preview capped at 512 UTF-8 bytes (cutting on scalar boundaries) and omit `attachmentUrl` when the file size header exceeds 5 MB so the extension never wastes cellular data downloading a 20 MB screenshot just to build a banner thumbnail.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Tested the updated `NotificationService` on an iPhone 13 mini with a 4K PNG and an encrypted 512-byte body — banner rendered with the thumbnail and zero Jetsam kills.',
        reply: [
          'Great. Make sure `RelayNotificationService.entitlements` keeps `com.apple.developer.usernotifications.communication` only if you plan to use `INSendMessageIntent` avatars; otherwise drop unused entitlements before TestFlight submission.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-052',
    title: 'swiftui sheet dismiss loses draft',
    agentId: 'demo-kimi',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 156,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `If a user starts typing a new thread in \`NewThreadSheet\`, swipes down to dismiss the sheet, and taps "New Thread" again, their draft text is gone even though \`DraftStore\` has an \`autosave\` call in \`onDisappear\`.`,
        reply: [
          'With SwiftUI `@State private var viewModel = NewThreadViewModel()` inside a `.sheet(isPresented:)`, interactive swipe-to-dismiss tears down child state in an order where `onDisappear` can fire after bindings reset, or the user cancels mid-gesture and `onDisappear` never runs until the sheet fully closes.',
          '',
          'Persist every text change through a debounced 300ms write on `viewModel.bodyText` (`didSet` or `.task(id: bodyText)`), and set `.interactiveDismissDisabled(viewModel.hasUnsavedAttachmentUpload)` only while an upload is mid-flight so normal text drafts auto-restore on reopen.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Switched to `.task(id: bodyText)` with a 300ms `Task.sleep`. What happens if they force-swipe and close the app within 100ms?',
        reply: [
          'Add `scenePhase == .background` flush + synchronous write in `onDisappear` as a belt-and-suspenders flush of the current `bodyText` string (without sleeping). The `.task(id:)` handles steady typing and `onDisappear` catches immediate swipe-dismiss.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-053',
    title: 'Preserve offline queue ordering across background URLSession relaunches',
    agentId: 'demo-claude',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 159,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `When iOS terminates \`relay-ios\` in the background and later wakes \`handleEventsForBackgroundURLSession\`, queued mutations that were scheduled in \`BackgroundUploadSession\` complete out of order—sometimes creating an attachment or comment edit before the parent thread exists on \`relay-api\`.`,
        reply: [
          '`URLSessionConfiguration.background` schedules independent HTTP tasks in parallel across `httpMaximumConnectionsPerHost`, so if you enqueue `create_thread` and `add_comment` together, the smaller `add_comment` request can hit the server first.',
          '',
          'Instead of enqueuing dependent children alongside their parent in the background `URLSession`, only keep **one** active background task per dependency chain (keyed by `threadLocalId`), and have `urlSession(_:task:didCompleteWithError:)` inspect the SQLite outbox to enqueue the next queued mutation for that `threadLocalId`.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `Tried chaining inside \`didCompleteWithError\`, but \`BackgroundOutboxTests\` still failed on simulator relaunch:

\`\`\`
Test Case '-[SyncTests.BackgroundOutboxTests testPreservesCreateBeforeEditAfterRelaunch]' failed (1.421 seconds).
XCTAssertEqual failed: ("["edit_thread", "create_thread"]") is not equal to ("["create_thread", "edit_thread"]")
\`\`\``,
        reply: [
          'The test failed because `OutboxScheduler.drainNext()` picked rows using `ORDER BY updatedAt ASC`, and the test updated the draft body 2ms before the initial `create_thread` row was re-touched during retry.',
          '',
          'Switch the outbox table to a strictly monotonic `seq INTEGER PRIMARY KEY AUTOINCREMENT` column (assigned at enqueue time, never mutated on retry) and store `outboxSeq` inside `URLSessionTask.taskDescription` so relaunched delegate callbacks can always reconcile against the exact row.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Wait — if `create_thread` creates a server ID `thr_real_99` and the queued `add_comment` row still references `local_thr_12`, how does the chained task rewrite the endpoint URL?',
        reply: [
          'Record a `local_to_server_ids(local_id TEXT PRIMARY KEY, server_id TEXT NOT NULL)` mapping when `create_thread` succeeds, and resolve placeholders inside `OutboxRequestBuilder.buildRequest(for:)` right before calling `session.uploadTask(with:fromFile:)` rather than pre-baking the URL at enqueue time.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Updated `OutboxRequestBuilder` and added `seq` ordering. What about `urlSessionDidFinishEvents(forBackgroundURLSession:)` — should we invoke the saved system completion handler only after the chained task is created or immediately?',
        reply: [
          'Call `backgroundCompletionHandler()` only after the outbox DB commit and any follow-up `task.resume()` have completed on the delegate queue; otherwise iOS can suspend the app before the next upload task is handed to `nsurlsessiond`.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'run xcodebuild test on BackgroundOutboxTests',
        reply: [
          'Ran `xcodebuild test -scheme RelayApp -destination "platform=iOS Simulator,name=iPhone 16" -only-testing:SyncTests/BackgroundOutboxTests`:',
          '',
          '- `testPreservesCreateBeforeEditAfterRelaunch` passed.',
          '- `testResolvesLocalThreadIdBeforeChainedCommentUpload` passed.',
          '- `testInvokesBackgroundCompletionHandlerAfterChainedResume` passed (5/5 total).',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-054',
    title: 'Add device token invalidation on APNs BadDeviceToken',
    agentId: 'demo-codex',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 162,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `Our \`push_devices\` table in \`relay-api\` keeps growing with uninstalled iOS devices because we log APNs \`410 Unregistered\` and \`400 BadDeviceToken\` responses without disabling the token.`,
        reply: [
          'Updated `src/push/apns-client.ts` to classify permanent APNs rejections (`410 Unregistered`, `400 BadDeviceToken`, `400 DeviceTokenNotForTopic`) and mark matching rows `disabled_at = NOW(), disabled_reason = reason` in `push_devices`.',
          '',
          '```ts',
          'const PERMANENT_APNS_REASONS = new Set([',
          '  "Unregistered",',
          '  "BadDeviceToken",',
          '  "DeviceTokenNotForTopic",',
          ']);',
          '',
          'if (PERMANENT_APNS_REASONS.has(apnsError.reason)) {',
          '  await deviceRepo.disableToken(device.id, apnsError.reason);',
          '}',
          '```',
          '',
          'Kept `429 TooManyRequests` and `500 InternalServerError` retryable without disabling the device.',
        ].join('\n'),
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'Wait: what if `Unregistered` includes a `timestamp` in the APNs 410 JSON body, and the user actually re-registered that exact same token 5 seconds earlier?',
        reply: [
          'Good point — APNs includes `timestamp` (epoch milliseconds) on `410 Unregistered`. Compare `device.tokenUpdatedAt` against the APNs `timestamp` and only disable the row if `apnsError.timestamp >= device.tokenUpdatedAt.getTime()`, so a stale failure from an earlier job can’t wipe a fresh registration.',
        ].join('\n'),
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'What about our legacy `/v1/push/register` route that didn’t store `apns_env`?',
        reply: [
          'Default legacy `/v1/push/register` writes to `apns_env = "production"`, or we can check if any iOS build older than 1.5.0 still hits it in access logs before removing it.',
        ].join('\n'),
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'drop the legacy v1 path — telemetry shows zero 1.4.x clients in the last 30 days',
        reply: [
          'Removed `/v1/push/register` from `src/routes/devices.ts`, kept `/v2/devices/push-token` with required `apnsEnv: "sandbox" | "production"`, and ran `pnpm vitest run src/push src/routes/devices.test.ts` (14 passed).',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-055',
    title: 'Fix VoiceOver focus reset on inline reaction chips',
    agentId: 'demo-gemini',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 165,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `When VoiceOver is active on iOS and a user double-taps an emoji reaction chip under a thread message, focus jumps all the way back to the navigation bar instead of staying on the chip.`,
        reply: [
          'In `ReactionBarView.swift`, toggling a reaction inserts or removes the chip or changes its `ForEach` identity from `"\(emoji)-\(count)"` to a new string, causing SwiftUI to destroy and recreate the underlying accessibility element mid-interaction.',
          '',
          'Key the `ForEach` strictly by `reaction.emoji` (never include `count` or `didReact` in the ID) and use `.accessibilityValue("\(reaction.count)")` + `.accessibilityAddTraits(reaction.didReact ? .isSelected : [])` so UIKit updates the element in place without resetting VoiceOver focus.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'That fixed incrementing an existing reaction, though adding the very first reaction from the "+ Emoji" picker still leaves focus at the top of the screen when the popover closes.',
        reply: [
          'Use `@AccessibilityFocusState private var focusedEmoji: String?` on `ReactionBarView` and set `focusedEmoji = pickedEmoji` after a `0.15s` yield (or inside the popover `onDismiss`) so VoiceOver lands directly on the newly inserted reaction chip.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Tested with VoiceOver on an iPhone 15 — adding from the picker lands on the new chip and toggling keeps focus put.',
        reply: [
          'Sounds good. Also confirm the `"+ Add reaction"` button has an explicit `.accessibilityLabel("Add reaction")` so VoiceOver doesn’t read `"plus face smiling"` from the SF Symbol.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-056',
    title: 'xcode cloud vs local simulator ci',
    agentId: 'demo-claude',
    mode: 'fast',
    createdAtOffsetHours: 168,
    turns: [
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: `Our iOS PR checks on GitHub Actions macOS runners take ~19 minutes mostly because Swift Package dependencies and Xcode simulator booting happen cold on every run. Should we move PR test runs to Xcode Cloud or keep GitHub Actions with our Mac mini runner?`,
        reply: [
          'Keep PR unit/UI tests on the self-hosted Mac mini runner (or GitHub Actions with derived data + SPM cache) and reserve Xcode Cloud only for TestFlight archive/notarization if you want Apple-managed signing.',
          '',
          'Main tradeoffs for `relay-ios`:',
          '- **Local Mac mini runner**: warm `DerivedData` + pre-booted iPhone 16 simulator cuts `xcodebuild test` down to ~4-5 minutes, and gives you full control over mock `relay-api` containers and SwiftLint/SwiftFormat checks in one GitHub status check.',
          '- **Xcode Cloud**: zero signing maintenance for TestFlight distribution, but cold-builds SPM dependencies more often, makes spinning up a local mock HTTP server awkward, and splits CI logs out of GitHub PR checks.',
          '',
          'If you want the quickest win first, pin `xcrun simctl boot "iPhone 16"` as a persistent launchd service on the Mac mini and pass `-clonedSourcePackagesDirPath .build/SourcePackages` so GitHub Actions/local runners stop re-fetching packages every PR.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-057',
    title: 'Handle NSURLSessionWebSocketTask reconnects without duplicating sync cursors',
    agentId: 'demo-kimi',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 171,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `When switching from Wi-Fi to LTE, \`RealtimeSocket.swift\` opens a second \`URLSessionWebSocketTask\` before the old receive loop exits, so both sockets deliver the same live thread events and advance \`lastEventSeq\` inconsistently.`,
        reply: [
          'Assign a monotonic `connectionGeneration: UInt64` each time `connect()` creates a `URLSessionWebSocketTask`, and cancel the previous task + its receive `Task` before starting the new loop. Any callback tagged with `gen != currentGeneration` is dropped immediately.',
          '',
          '```swift',
          'private func receiveLoop(task: URLSessionWebSocketTask, generation: UInt64) {',
          '  task.receive { [weak self] result in',
          '    guard let self else { return }',
          '    Task { await self.handleReceive(result, generation: generation) }',
          '  }',
          '}',
          '```',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `Tried that in \`SyncSocketActor\` and Swift 6 rejected the \`receive\` closure:

\`\`\`
Sources/Sync/SyncSocketActor.swift:84:32: error: actor-isolated property 'lastEventSeq' can not be mutated from a Sendable closure
Sources/Sync/SyncSocketActor.swift:81:15: error: passing closure as a 'sending' parameter risks causing data races between code in the current task and concurrent execution of the closure
\`\`\``,
        reply: [
          'Wrap `task.receive` in an `AsyncThrowingStream<URLSessionWebSocketTask.Message, Error>` inside a `nonisolated` helper (or use `await task.receive()` directly inside a `while !Task.isCancelled` loop on the actor!). Since iOS 15+, `URLSessionWebSocketTask.receive()` has an `async throws` overload — no completion closure needed:',
          '',
          '```swift',
          'private func runReceiveLoop(task: URLSessionWebSocketTask, generation: UInt64) async {',
          '  while !Task.isCancelled, generation == self.generation {',
          '    do {',
          '      let message = try await task.receive()',
          '      await handleMessage(message, generation: generation)',
          '    } catch {',
          '      await handleDisconnect(error, generation: generation)',
          '      break',
          '    }',
          '  }',
          '}',
          '```',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Nice, `try await task.receive()` compiled cleanly. What happens if the server already sent seq 402 before dropping the socket and we reconnect asking for `since=401`?',
        reply: [
          'Keep `lastEventSeq` persisted per workspace and make `applyLiveEvent(_ event: SyncEvent)` idempotent: ignore any frame where `event.seq <= lastEventSeq`, and if `event.seq > lastEventSeq + 1` (a gap), trigger an HTTP `GET /v1/sync/delta?after=\(lastEventSeq)` catch-up before applying newer frames.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Wait — if we buffer incoming WebSocket events while the HTTP catch-up is running, couldn’t `receiveLoop` stall?',
        reply: [
          'Keep `runReceiveLoop` pumping into a small bounded `[SyncEvent]` staging array on the actor while `isCatchingUp` is true (capping at 500 frames; if exceeded, discard the buffer and re-run HTTP delta after the current fetch finishes). Once HTTP catch-up advances `lastEventSeq`, drain all buffered frames with `seq > lastEventSeq` in order.',
        ].join('\n'),
      },
      {
        authorId: 'local:owen-kowalski',
        authorName: 'Owen Kowalski',
        user: 'Heads-up from infra: when we roll `relay-api` WebSocket pods during a deploy, ~8k mobile clients drop at the exact same second. Make sure `SyncSocketActor` isn’t reconnecting in a tight 1s loop.',
        reply: [
          'Added full jitter on reconnect delays (`Double.random(in: 0.5...1.0) * min(30, pow(2, retryCount))` seconds), plus listening for `429` / `503` WebSocket upgrade rejections to start backoff at `retryCount = 3` immediately.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Tested the generation guard + gap catch-up with `MockWebSocketTransport` in `SyncSocketTests.swift` — all 11 tests pass.',
        reply: [
          'Confirmed: duplicate frames, out-of-order stale-generation callbacks, and gap recovery during reconnect are all covered.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-058',
    title: 'Store APNs payload preview in App Group store',
    agentId: 'demo-claude',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 174,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `When a user taps a push notification while offline on an airplane or in an elevator, \`relay-ios\` opens the thread and shows an empty loading spinner because the push payload text wasn't cached anywhere the main app can read.`,
        reply: [
          'Have `NotificationService` append the decrypted `PushMessagePreview` (threadId, messageId, authorName, snippet, createdAt) into a lightweight `AppGroup/pending-push-previews.sqlite` (or per-message JSON files in `AppGroup/push-cache/`) before calling `contentHandler`.',
          '',
          'When `ThreadDetailViewModel` opens offline, merge any matching un-synced entries from `push-cache/` as provisional read-only rows until `RelaySyncEngine` pulls the full message body and prunes the cache file.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Should we encrypt `push-cache/` with FileProtection or leave it at default?',
        reply: [
          'Use `NSFileProtectionCompleteUntilFirstUserAuthentication` (`.completeUntilFirstUserAuthentication`), not `.complete`, so `NotificationService` can still write arriving pushes while the phone is locked in a pocket after initial unlock.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-059',
    title: 'Support silent background push content-available throttling',
    agentId: 'demo-codex',
    repoId: 'relay-api',
    mode: 'fast',
    createdAtOffsetHours: 177,
    turns: [
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: `We added silent \`content-available: 1\` pushes to pre-warm \`relay-ios\` caches on thread updates, and APNs started returning 429s on high-volume channels:

\`\`\`json
{
  "status": 429,
  "headers": {
    "apns-id": "7D9A1E32-4B01-8F10-A112-8840F900C21B"
  },
  "body": {
    "reason": "TooManyRequests"
  }
}
\`\`\`

How should we throttle silent background pushes per device?`,
        reply: [
          'Apple enforces strict undisclosed budgets on `apns-push-type: background` (`apns-priority: 5`, `content-available: 1`) — sending more than ~2-3 silent wakes per hour per device gets throttled by APNs and iOS `dasd` drops delivery anyway.',
          '',
          'Add a per-device Redis token bucket in `src/push/silent-budget.ts` allowing at most **1 silent push per 15 minutes** per `deviceId` (with `apns-collapse-id: silent-sync:${userId}`), and skip silent pushes entirely for devices seen active on WebSocket within the last 60 seconds.',
        ].join('\n'),
      },
      {
        authorId: 'local:rachel-morales',
        authorName: 'Rachel Morales',
        user: 'Should we ship this throttling behind a flag for 1.8, or hold silent background sync out of 1.8 completely until we have delivery metrics?',
        reply: [
          'Ship the throttling code behind a server-side `PUSH_SILENT_SYNC_ENABLED` flag (default `false` in production, `true` in staging and internal dogfood workspaces). That keeps 1.8 safe from APNs 429 storms while letting the team verify real background wake rates on TestFlight first.',
        ].join('\n'),
      },
      {
        authorId: 'local:ben-okafor',
        authorName: 'Ben Okafor',
        user: 'Wired `PUSH_SILENT_SYNC_ENABLED` and the 15-minute Redis bucket in `src/push/silent-budget.ts` plus unit tests in `silent-budget.test.ts`. Anything else on headers?',
        reply: [
          'Double-check `apns-expiration` is set to `Math.floor(Date.now() / 1000) + 1800` (30 minutes) on silent pushes so stale cache-warm hints don’t queue up overnight while a phone is powered off.',
        ].join('\n'),
      },
    ],
  },
  {
    key: 'hist-060',
    title: 'Migrate RelaySyncEngine from Combine publishers to Swift AsyncChannel',
    agentId: 'demo-devin',
    repoId: 'relay-ios',
    mode: 'fast',
    createdAtOffsetHours: 180,
    turns: [
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: `\`RelaySyncEngine.swift\` still uses \`PassthroughSubject<SyncStatus, Never>\` and a tangle of \`AnyCancellable\` sets, which clashes with Swift 6 actor isolation everywhere we subscribe. Let's migrate status and delta events to \`AsyncChannel\` or \`AsyncStream\`.`,
        reply: [
          'Migrated `RelaySyncEngine.swift` to `AsyncChannel<SyncStatus>` from `swift-async-algorithms` and replaced `Set<AnyCancellable>` in `WorkspaceStore.swift` with a single structured `Task` consuming `for await status in syncEngine.statusChannel`.',
          '',
          '```swift',
          'actor RelaySyncEngine {',
          '  let statusChannel = AsyncChannel<SyncStatus>()',
          '  private func emit(_ status: SyncStatus) async {',
          '    await statusChannel.send(status)',
          '  }',
          '}',
          '```',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Ran `SyncEngineTests` and `testEmitsSyncingBeforeIdle` hung indefinitely on the simulator — looks like `await statusChannel.send(.syncing)` suspends when a caller starts syncing before any UI observer iterates `statusChannel`.',
        reply: [
          '`AsyncChannel.send(_:)` has backpressure rendezvous semantics: it suspends the producer until a consumer calls `next()`. That’s dangerous for status broadcasting because background sync shouldn’t stall waiting on a view observer.',
          '',
          'Replace `AsyncChannel` with a multi-consumer `AsyncStream<SyncStatus>` registry (`[UUID: AsyncStream<SyncStatus>.Continuation]`) backed by `.bufferingNewest(8)` so `emit(_:)` is synchronous, non-blocking, and safe even with zero or multiple subscribers.',
          '',
          '```swift',
          'func statusUpdates() -> AsyncStream<SyncStatus> {',
          '  let id = UUID()',
          '  return AsyncStream(bufferingPolicy: .bufferingNewest(8)) { continuation in',
          '    continuation.yield(currentStatus)',
          '    continuations[id] = continuation',
          '    continuation.onTermination = { [weak self] _ in',
          '      Task { await self?.removeContinuation(id) }',
          '    }',
          '  }',
          '}',
          '```',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'Nice — yielding `currentStatus` immediately on subscription also replaces the old `CurrentValueSubject` behavior cleanly.',
        reply: [
          'Exactly, every new SwiftUI task gets the current `SyncStatus` on its first `await` and cleans up its continuation automatically when the `.task` modifier cancels on view disappear.',
        ].join('\n'),
      },
      {
        authorId: 'local:samir-patel',
        authorName: 'Samir Patel',
        user: 'Once `Combine` is out of `RelaySyncEngine`, can we also delete the `XCTestExpectation` 500ms sleep hack in `SyncEngineTests` that CI kept flaking on?',
        reply: [
          'Yes — replaced the `XCTestExpectation` timeout workaround in `Tests/SyncTests/SyncEngineTests.swift` with deterministic `AsyncStream` iteration (`var it = engine.statusUpdates().makeAsyncIterator()`), asserting exact state transitions `.idle -> .syncing -> .idle`.',
        ].join('\n'),
      },
      {
        authorId: 'local:tessa-lindqvist',
        authorName: 'Tessa Lindqvist',
        user: 'run the sync tests',
        reply: [
          'Ran `xcodebuild test -scheme RelayApp -destination "platform=iOS Simulator,name=iPhone 16" -only-testing:SyncTests/SyncEngineTests`:',
          '',
          '- All 12 tests in `SyncEngineTests` passed with zero timeouts or Combine imports remaining in `RelaySyncEngine.swift`.',
        ].join('\n'),
      },
    ],
  },
];
