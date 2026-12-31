# Lody Mobile

Lody’s new native mobile clients for iOS and Android, developed here alongside
Lody’s desktop app and CLI. Follow agent conversations, create and send tasks,
respond to permission requests, and inspect projects and code changes from your phone.

On machines with `sessionAgentSwitch` v1, the composer’s Agent row lets you
choose another provider on that computer for the next message. Tap the yellow
exclamation mark to see the context warning or undo the selection before sending.

Conversation rows summarize activity in their internal Tabs, so running work,
permission requests, failures, and unread replies remain visible from the list.
Attached sub-conversations show running work, permission requests and failures.
Only the parent shows unread replies. Creating a standalone conversation or
detaching a child gives it its own unread indicator.

In Archived, choose Select in the Chats view menu or long-press a row and choose
Select to start with that conversation checked. iOS also supports two-finger
selection. Select All skips collapsed rows. Deleting the selection includes each
conversation’s direct Tabs and requires confirmation.

In Chats’ project grouping, scrolling reveals a project icon index over the
full-width list. Tap or slide through its icons to jump between visible groups;
it hides after scrolling and interaction stop. An opaque capsule keeps the icons
legible over conversation rows. Time/status grouping, search, and conversation
pages keep their existing scrolling.

The native iOS client provides small and medium Home Screen widgets for
[conversation progress, token usage and agent limits](ios/README.md#home-screen-widgets).
They work independently of Live Activities.

iOS keeps application icon selection under Settings → Preferences. Both native
settings homes follow the desktop and Web groups in their order: the account,
headerless Preferences, Workspace (General, Members, encryption, Machines,
Projects, Git integrations), Agent (AI Providers, Roles, Prompts), Usage & billing
(AI Usage), then headerless About and Diagnostics. Neither native client exposes
MCP server management, Memory, Billing, or a separate Appearance page in settings
yet. AI Providers keeps machine selection inside its own page, above the selected
machine's provider list, and follows the desktop account modes: Machine default or
an isolated account for Codex, Claude, Grok and MiniMax.
Developer Mode is the last switch on the Settings home. With it on, a Roost
switch appears directly below it; both clients then use Roost for new
conversations when the selected machine supports it. Existing conversations retain
their history backend.

iOS opens encrypted workspaces once this device is admitted. Android opens them only
with the Rust runtime switch that Developer Mode adds; otherwise they stay listed with
a lock. Each backend's local encryption pins survive logout and restart and reject
plaintext downgrades. New workspaces remain blocked until `e2eeWorkspaces:describe`
confirms plaintext or explicitly admits an ordinary legacy workspace. A failed mode query shows a retry button; retry preserves login
and the selected workspace. Mode queries share a six-second budget with at most
four requests in flight and skip pinned encrypted workspaces. Plaintext cache
writes are optional and cannot revoke successful online admission. Native creation,
Outbox writes, Share export and attachment uploads all check the workspace mode.

The clients are under active development. They currently use Lody Cloud; they are not a
mobile frontend for the OSS desktop’s local-only composition.

## Credits and origins

The iOS client is **[lody-ios](https://github.com/LodyAI/lody-ios)**, created by
[Innei](https://github.com/Innei) and contributors, and Android reuses its cloud
protocol runtime. Thank you to Innei and the upstream contributors for the native
app, chat experience, and shared runtime. It was first imported here as a copy;
that copy and its history have since moved back into lody-ios, which this
repository now pins as the `ios/` submodule. Original licenses and copyright
notices are preserved; [ChatKit](https://github.com/Innei/ChatKit) is a pinned
submodule inside lody-ios.

Android's glass material, glass menus and tab-bar lens follow the model and
measured parameters of the Android liquid glass in
[afk-surf/comma](https://github.com/afk-surf/comma), which fitted them against the
iOS system glass; the Compose implementation is lody-android's own. See the
[lody-android README](https://github.com/LodyAI/lody-android#appearance).

## Repository layout

| Directory                     | Purpose                                                                          |
| ----------------------------- | -------------------------------------------------------------------------------- |
| [ios/](ios/README.md)         | Submodule: Swift/UIKit and SwiftUI client; XcodeGen, SwiftPM, own pnpm workspace |
| [android/](android/README.md) | Submodule: Kotlin/Jetpack Compose client, Gradle and npm-built protocol runtime  |
| `shared/markdown-repair/`     | Markdown repair entry used by both clients                                       |

Appearance code and icons are owned by each platform. iOS uses system fonts,
including system monospaced fonts for code; Android bundles Inter and JetBrains Mono. The former shared
design generator and preview project are not included. iOS keeps the existing
`LodyDesignSystem` module API in `ios/packages/LodyAppearance`; Android keeps its
appearance sources and resources under `android/app/src/main`.

## Development

Run this from the Lody repository root to check out both native clients and the iOS chat dependency:

```sh
git submodule update --init --recursive apps/mobile/ios apps/mobile/android
```

Commit native changes in [lody-ios](https://github.com/LodyAI/lody-ios) or
[lody-android](https://github.com/LodyAI/lody-android) first, then update the corresponding
pointer here to a commit reachable from the native repository’s default branch.
Build Android inside this checkout so Gradle and npm can read the shared mobile inputs.
If ignored Gradle or npm files remain in `apps/mobile/android` after upgrading an
existing checkout, move the directory aside before initializing the submodule.

A checkout from before the switch still holds ignored files (`node_modules`, the
generated Xcode project, ChatKit's old checkout) in `apps/mobile/ios`, which blocks
the submodule. After pulling, move that directory aside, then initialize:

```sh
mv apps/mobile/ios /tmp/lody-ios-before-submodule
git submodule update --init --recursive apps/mobile/ios
```

Mobile has independent dependency locks and toolchains. The root `pnpm install`,
`pnpm check`, and desktop build do not install or validate the native clients.
Send-time reference catalog readiness across newly created sessions and incremental
stream catch-up is documented in the [mention catch-up readiness decision](../../.agents/notes/implemented/bug-fix/2026-11-26-mobile-mention-catchup-readiness.md),
and composer Agent Role display caching and readiness recovery are documented in the
[Role selector recovery decision](../../.agents/notes/implemented/bug-fix/2026-11-28-mobile-role-selector-recovery.md).
Bounded automatic Outbox and queued-message send reconciliation across transient interruptions and app restarts is documented in the
[Outbox auto-reconciliation decision](../../.agents/notes/implemented/bug-fix/2026-11-29-mobile-outbox-auto-reconciliation.md).

### Backend configuration

Both clients read the optional, Git-ignored `apps/mobile/.env.local` at build
configuration time. Copy `.env.example` in this directory to `.env.local` and
set client-facing HTTPS origins:

```dotenv
CONVEX_URL=https://rpc.example.com
CONVEX_SITE_URL=https://auth.example.com
CF_WORKER_URL=https://worker.example.com
```

These are illustrative overrides; production defaults are owned by `backend-config.mjs`.
Missing or empty values use those defaults.
Process environment variables take precedence over the file. Configure all three
for a fully local stack: Convex RPC, Convex HTTP Actions/auth, and CF Worker are
separate interfaces. Do not copy server-internal HTTP addresses or secrets into
this file. Files are parsed as data, not sourced as shell scripts.

`LODY_LORO_STREAMS_WS_ENABLED=1` (or `true`, the same rule as desktop and CLI)
builds both runtimes with the Streams WebSocket: caught-up catalog and Loro session
reads, Machine RPC replies, presence and appends use one pooled socket per
workspace, falling back to HTTP when it is unavailable. It is off by default and
does not change the storage namespace. On Android every socket frame must be
permitted exactly as its HTTP request would be.

Use your local stack's public TLS endpoints and configure device trust for its
CA; certificate verification is not bypassed. The host must be reachable from
the selected simulator/device. A limited Worker ingress relay does not replace
Worker upload/R2 routes.

For iOS Rust builds with a separate Streams gateway, set all three self-host
origins above and set `LODY_MOBILE_STREAMS_URL` to the gateway's HTTPS origin.
Keep `CF_WORKER_URL` pointed at the Worker for pairing and attachments.
Omit the gateway when the Worker serves Streams too. A separate gateway
selects an isolated storage namespace. Clients using the grant's Streams
endpoint continue to use that endpoint.

After changes, regenerate/build iOS (`pnpm prebuild` from `ios/`) or rebuild
Android with Gradle. Endpoint tuples select separate credential/cache namespaces;
the production tuple retains existing production data. These values are built
into the app, not read from the developer machine when the app launches.
Roost history caches and pending inputs use the same endpoint namespace in
addition to the account and workspace.
Provider callback registrations must permit the selected auth origin; changing
client endpoints does not configure OAuth providers or the backend itself.

### iOS

Use macOS, Xcode 26.5+, XcodeGen, CMake, a repository-supported Node.js version,
and the iOS workspace’s pinned pnpm 11.10.0.

```sh
cd apps/mobile/ios
corepack pnpm install --frozen-lockfile
corepack pnpm ios
```

See the [iOS README](ios/README.md) for architecture, checks, and offline verification.

### Android

Use Android Studio, JDK 17+ (JDK 21 is recommended by the imported setup), Android
SDK 37, and Node.js/npm. Gradle versions are pinned by the wrapper and version catalog.

```sh
cd apps/mobile/android/runtime
npm ci
npm test
cd ..
./gradlew :app:testDebugUnitTest :app:assembleDebug :app:lintDebug
```

See the [Android README](android/README.md) for device setup and runtime ownership.

Android Nightly includes [Firebase Crashlytics](android/README.md#nightly-crash-reporting).
It sends full reports on restart only after checking the same account's usage-sharing
preference. The [report ownership decision](../../.agents/notes/implemented/architecture/2026-12-13-android-crash-reports.md)
explains the limits of the device-wide queue and why local Diagnostics remains separate.

## Conversation images

Agents can send images into a conversation (`image` / `image_group` items, for
example through an image upload tool). Both clients render them the same way:

- One image is a rounded card at its own aspect ratio. Images that only tool work
  separates (an image group, adjacent images or repeated upload calls) fan into
  one stack of uniform cards, placed where the first image was; the tool rows
  between them follow it. Prose ends a stack.
- Swiping the top card left sends it to the back and brings up the next image;
  swiping right brings the previous one back. A counter shows the position, and
  VoiceOver / TalkBack actions move through the stack. A tap opens the viewer at
  the top image, and the stack keeps the image the reader ended on.
- The full-screen viewer pages through the images, zooms with pinch and double
  tap, and toggles its controls with a tap. Swiping down (or up) closes it. A long
  press, or the share button, offers Copy, Save and Share. These always read the
  original image, never the 768 px thumbnail the cards use.

iOS (`ChatTranscript.stackImages`, `ChatImageStackCell`, `ChatImagePreview`)
pages through every image in the conversation, flies the photo back into its
card on a swipe-down close, and saves with the Photos add-only permission
(`NSPhotoLibraryAddUsageDescription`). The Photos change block runs on the
framework's queue without main-actor isolation; completion and error feedback
remain on the main actor.

Android (`TurnLayout`, `chat/ImageViews`, `chat/SessionImages`) pages through the
images of the turn. `SessionImageHttp` reads the Worker session-images endpoints
with the verified account bearer, no redirects and a bounded body;
`SessionImageSource` keeps decoded bitmaps in a process memory cache. Copy and
Share hand a cache copy out through the `${applicationId}.images` FileProvider;
Save writes to MediaStore `Pictures/Lody` without a storage permission and is
offered on Android 10 and later.

Selected conversation turns can also be exported or copied as a styled card PNG
from the session More menu in verified plaintext workspaces (`conversationShareMessages`);
see the [native share-image decision](../../.agents/notes/implemented/feature/2026-11-26-native-mobile-chat-share-image.md).

## Push notifications

Both native clients select their push provider from the authenticated backend's
`pushSubscriptions:configuration` response. `selfHostedEnabled: true` selects
APNs on iOS or FCM on Android; `false` selects OneSignal. A failed configuration
read is not permission to switch providers. OneSignal uses the original verified user ID as its external identity, unchanged;
notification recipients and local account checks use that same user ID.

Provider configuration does not enroll offline devices. Open the updated app and
sign in to register with the selected provider. Direct push registration is bound
to the authenticated login session, not just the account. Keep server credentials
out of either native build. Delivery is best effort; successful registration or a
provider acceptance does not prove the device displayed an alert.

See [iOS push setup](ios/apps/ios/PUSH_NOTIFICATIONS.md) and
[Android setup](android/README.md) for public client configuration and device
verification. The [push boundary decision](../../.agents/notes/implemented/architecture/2026-10-16-direct-push-client.md#native-mobile-clients)
explains provider identity and lifecycle ownership. These native clients are
independent of the shared Web/Capacitor client; adopting them does not update that
client's provider implementation.

## Licenses and acknowledgements

The imported iOS client and shared cloud-runtime code retain their
[AGPL-3.0-only license](ios/LICENSE). Android’s runtime snapshot retains its
[license](android/runtime/vendor/cloud-runtime/LICENSE) and
[provenance](android/runtime/vendor/PROVENANCE.json).
Third-party code and assets retain their own licenses and copyright notices;
this import does not relicense them under the repository’s root license.

Please also see the [iOS acknowledgements](ios/README.md#acknowledgements) for
FlowDown, unixzii, MarkdownView, Litext, Loro, AXe, baguette, and other contributors.
Android’s Inter and JetBrains Mono notices accompany its bundled fonts. Lucide
notices accompany the native icon assets; iOS retains its imported font notices
as attribution history.
