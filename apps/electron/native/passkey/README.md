# Passkey bridge

AuthenticationServices passkey ceremonies with PRF, for the [recovery vault](../../../../specs/e2ee/recovery-vault.md#passkey-unlock).
The main process calls it through `src/main/services/e2ee-passkey-macos.mts`. Without the built
addon, or below macOS 15, the port reports unavailable, so ordinary builds are unaffected.

It was built with Xcode 27.2 for Electron 44.9.3 on arm64. The app now pins Electron 44.12.1,
and release packaging builds arm64 and x64 against that pin.
Synthetic native checks cover input validation, error mapping, unexpected credential types,
and PRF erasure at deallocation. A signed desktop build still needs end-to-end verification.

## First backup

On macOS 26 and later, the first passkey registration for a new vault requests
`preferImmediatelyAvailableCredentials`. If AuthenticationServices reports that the Mac
is not configured for passkey creation (1010), the person can choose a recovery password,
a recovery file, or a phone. Cancellation (1001) closes the prompt quietly. macOS 15
keeps the standard picker because it lacks the dedicated configuration error.

Choosing a phone opens the standard system picker. macOS handles nearby devices and
Bluetooth. The person may need to select another device before scanning the QR code
with the phone's camera. Adding or replacing a passkey and all assertions also use the
standard picker. Registration alone cannot complete a backup. Verify the second prompt
returns a usable PRF result in the signed app for each provider and the phone path.

## Build

On macOS, from this directory, against the app's Electron version:

```sh
npx node-gyp rebuild --target=44.12.1 --arch=arm64 --dist-url=https://electronjs.org/headers
```

## Synthetic checks

After building, from the repository root, run the service suite against the real addon:

```sh
LODY_PASSKEY_TEST_ADDON="$PWD/apps/electron/native/passkey/build/Release/passkey_bridge.node" \
  pnpm --filter @lody/electron exec node --import tsx --test src/main/services/e2ee-passkey-macos.test.mjs
```

Without that variable, the native input test is skipped. It never opens a system prompt.
The standalone Objective-C++ test checks wrong-mode/unexpected credentials and observes
PRF bytes just before deallocation, including failed, cancelled and environment-shutdown cleanup.
Use the Electron headers downloaded by node-gyp (adjust the cache path if needed):

```sh
xcrun clang++ -std=c++17 -fobjc-arc -O2 -mmacosx-version-min=12.0 \
  -undefined dynamic_lookup -I "$HOME/Library/Caches/node-gyp/44.12.1/include/node" \
  -framework AppKit -framework AuthenticationServices \
  apps/electron/native/passkey/test/passkey_bridge.test.mm -o /tmp/passkey-bridge-test
/tmp/passkey-bridge-test
```

This test includes the bridge implementation; unused N-API symbols resolve dynamically.
It requires macOS 15+ for the credential checks. Run it with `-O3` as well to check
optimized cleanup. These checks do not establish real-device ceremony acceptance.

## Packaging the cloud desktop

Only the cloud packaging path does this, because the local-only build has no vault. It is
opt-in, and [the packaging contract](../../passkey-packaging.md) owns its inputs;
`apps/electron/scripts/build-passkey-addons.mjs` builds and stages the addon per architecture.
It must:

- Ship `build/Release/passkey_bridge.node` to `Contents/Resources/passkey_bridge.node`, signed by
  the same team. The main app keeps library validation.
- Add to the main app's entitlements only, never the inherit plist:
  `com.apple.developer.associated-domains` with `webcredentials:lody.ai`,
  `com.apple.application-identifier` with `YTRMX32C99.ai.lody.desktop`
  (`YTRMX32C99.ai.lody.desktop.nightly` for Nightly), and
  `com.apple.developer.team-identifier` with `YTRMX32C99`.
- Embed a Developer ID provisioning profile with Associated Domains for that same app ID.

## Unverified

Run the ordered checks in the [desktop integration note](../../../../.agents/notes/implemented/feature/2026-10-30-e2ee-recovery-vault-desktop.md).
These points in the bridge need a real device:

- whether `excludedCredentials` exists on macOS 15, which decides if a second passkey can enroll;
- the user-verified flag read from `rawAuthenticatorData`;
- window anchoring from `getNativeWindowHandle`;
- a threadsafe settle from the delegate callback on the Electron main thread.
