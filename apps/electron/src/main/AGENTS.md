# Electron main process

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Parent [module rules](../AGENTS.md) apply.

Main authentication uses `electronClient` as the sole cookie owner (no `crossDomainClient`)
with `auth-fetch.ts` over Electron Chromium networking after app readiness. Preserve Better
Auth cookie hooks and cancellation; never bypass certificate verification. `auth-fetch.ts`
moves non-empty `Cookie` headers into `Better-Auth-Cookie` (stripping `Cookie`) because
Electron `net.fetch` rewrites custom-scheme `Origin` to `Origin: null` on POST and Better
Auth rejects `Cookie`-bearing non-GET requests with `403 MISSING_OR_NULL_ORIGIN`. It also
mirrors `Set-Better-Auth-Cookie` into `Set-Cookie` when no session `Set-Cookie` is present.
`auth-storage.ts` migrates legacy `better-auth_cookie` (percent-decoding Better Auth 1.5.x
values) into `safeStorage`-encrypted `better-auth.cookie` once ready and cleans legacy keys
on adoption, write, or sign-out. Behavior: [login Spec](../../../../specs/desktop-browser-login.md).

When `AuthService.getSession` retries a rejected renderer bearer using its durable
cookie, preserve the fallback's error/result. A network failure or 5xx must never
be replaced by the earlier 401: shared session verification would interpret two
such results as confirmed sign-out. Cached identity remains scoped to the auth
generation and is cleared by explicit sign-out or definitive session rejection.
The 5-second session timeout bounds the caller, not the request: a late resolved
answer seeds the cached session only if no answer, including a definitive
rejection, was committed after its request started (same generation).
`getSessionToken` treats an unreachable verification as no verdict and uses the
durable cookie (else the supplied bearer); it never starts a second check.
For local E2EE directory selection, `auth-storage.ts` also retains a token-hash/user-ID
binding in the existing auth config, with no time expiry. `getCachedSessionIdentity`
uses it only when the device cookie or supplied bearer matches; it never grants cloud
access or ledger authority. A matching supplied bearer can seed the in-memory token
for subsequent E2EE calls. Identity observers run only after confirmed auth changes;
transport uncertainty neither clears the binding nor publishes sign-out. Ordinary
renderer bootstrap snapshots retain their existing seven-day lifetime.

User-facing main text (menus, tray, dialogs, file filters) uses `app-language.ts`
over `locales/*.json`; `check-i18n` scans it. It stays free of stores so `index.ts`
startup dialogs can use the persisted renderer choice.

## Diagnostics

Use `lody://` for resources across channels. Never replace a registered handler.
Packaged Windows registers missing handlers on first launch. Only Stable's private
alias receives legacy cloud routes. Keep callback schemes channel-specific.
OSS never exchanges cloud credentials. Validate [session links](../../../../specs/deep-links.md)
before dispatch and preserve explicit workspaces. [Provider imports](../../../../specs/magpie-provider-import.md)
only stage local confirmation in the chosen installation. Never authenticate or
write provider settings from links.

Before quitting on cross-channel lease conflict, hand `session`, `chat/new` or
`provider/import` to the owner over the bounded lease. Acknowledge only with a
bound launch handler. Reject refused startups. Never forward auth/cloud callbacks
or load credentials or business modules for handoff.

Route all Next links through `next-session-target.ts`. Keep authentication and
raw URLs in main. Cloud Next ignores resource targets. Local Next dispatches only
validated root sessions via `app.nextSessionTarget`. Limit each ID to 128 bytes
and reject tabs or extra parameters.

Main-process `console` output, lifecycle, and embedded-CLI supervision reach the
CLI daily log through `desktop-log.ts`; write synchronously, never persist
credentials (redaction is only a backstop), and trace CLI spawns without their
arguments. See the [tracing decision](../../../../.agents/notes/implemented/feature/2026-09-25-daily-log-crash-and-stall-tracing.md).
URL diagnostics retain fixed route names and structural metadata only; arbitrary
URL components and parameter names do not belong in diagnostics.

## Prepared windows

macOS local target preparation shares the opt-in spare's single slot. Bind readiness
to sender, target and generation; cancellation belongs to its source request.
Expire unclaimed views and destroy them on source close. Claim adopts identity and
reload target without remounting; activate renderer effects only after native show.
The [window Spec](../../../../specs/desktop-windows.md) owns the behavior contract.
Background ownership uses Web Locks rather than leader-election IPC:
[decision](../../../../.agents/notes/implemented/feature/2026-09-10-desktop-windows.md).

## Startup theme

- A product window opens on the COMMITTED theme, not the OS appearance: `theme-settings.ts`
  feeds `getInitialMainWindowThemeSource` before the `BrowserWindow` exists (native frame
  and win32 overlay; the `.dark` class is the CSP-hashed boot script's job). A preview
  never reaches that store. Every `conf` store built at import or startup goes through
  `createSettingsStoreWithFallback` (`createMainSettingsStore` for new `userData` stores):
  `conf` validates in its constructor, so a malformed file would otherwise stop launch.

## E2EE key custody

`e2ee-custody.mts` selects Electron OS protection for core node-custody, which owns an explicit Scope, a wrapped KEK and
XChaCha20-Poly1305 protected blobs. It never joins the renderer IPC registry or
starts from application bootstrap. The explicit E2EE IPC methods create
or reopen an account-bound local pending request and workspace runtime; they expose public state and room-bound content seal/open; device access credentials stay in main, with no arbitrary signing or content-key export. It rejects local composition
before authentication/native access and checks the main-process account session.
The encrypted adapter enables Meta, Loro documents and the owning workspace/machine/Code Collab index and signal Flocks; unsupported rooms and plaintext side channels stay closed.
`e2ee-custody-electron.ts` is the readiness-gated native composition factory.
Reject unavailable encryption and Linux `basic_text`/unknown backends; never use plaintext overrides or fallbacks.
`safe-storage-classification.ts` classifies `auth-storage.ts` and `e2ee-custody.mts`: temporary keychain locks (including `"Decryption is not available."`) keep auth cookies and throw `DesktopSafeStorageLockedError` (`e2ee_custody_locked`) without touching `kek.safe-storage`; `EACCES`/`EPERM` stay `permissions`, text-only `permission denied` stays `storage`.

New content seals prefer installed current keys inside core, never renderer hints.
Only genuine absence permits retained published keys within the durable fifteen-minute
observation budget; exhaustion fails for retry. Keep sealed old frames and history. See the [sealing decision](../../../../.agents/notes/implemented/architecture/2026-10-27-e2ee-epoch-receive-barrier.md).

All installed/candidate binding fields are authenticated AAD and encrypted in the
core payload. For new workspaces, use `prepareDevice` only for local genesis signing, then
`retainDevice(actualGenesis, prepared)` before any network/CAS; failed preparations
use `discardDevice` and never delete retained originals. Device private keys are
encrypted on disk and imported as nonextractable native handles; Recovery secrets have no persistence method.
Hand custody to `@lody/e2ee-core` only through `desktopE2eePorts` (KeyProtector,
CandidateProtector, DeviceIdentity); keep the two protection purposes distinct.
Caller-owned recipient handles must remain within the custody owner's Scope:
WebCrypto provides no deterministic handle destruction or JS-string erasure.
Stop admission before shutdown, await actual native work, then clear owned KEK
bytes. Failed opens preserve originals; no key deletion or migration. Interrupted
KEK rewrap recovers only a validated same-key wrapper under the native OS mutex;
never infer lock ownership from PID/age or generate a replacement KEK on failure.

`services/e2ee-bootstrap.mts` commits immutable creation intent and signed genesis
before retaining device/epoch keys. Return only after native device reopen and core
epoch commitment verification. Exact retries retain original bytes and metadata;
incomplete local writes, unknown remote outcomes and corruption must never trigger
replacement keys or deletion. SQLite owns the cross-process creation mutex; scopes
await admitted native work before releasing it. No network or plaintext data-plane
activation belongs in this host workflow.

The owning test uses synthetic safeStorage with real crypto, filesystem, and subprocesses; native keychain assurance requires an isolated platform run.

`e2ee.readIdentity` is an account-bound local read granting no renderer capability; preserve existing readers, release cold hosts before replying, and require a reader for `status`.

The recovery vault (`services/e2ee-recovery-vault.mts`) is enabled while
`LODY_E2EE_RECOVERY_VAULT` is unset or `on`; any other value disables it. Main owns recovery file dialogs/bytes,
passkey ceremonies and Argon2id password derivation, writing files only to user-chosen
paths and returning outcomes or `e2ee_recovery_*` codes, never keys or file bytes.
Its account journal holds pins, summaries and intents only. Spec: [recovery vault](../../../../specs/e2ee/recovery-vault.md).

Team-member joining uses `services/e2ee-member-join.mts`: retain exact KeyPackages
and every signed admission before I/O. Unknown outcomes cannot replace them;
verify competing ledger bytes or a terminal server reservation before retirement.
New accounts join from the link's retained checkpoint, or from its genesis for email;
server labels never establish native identity. [Decision](../../../../.agents/notes/implemented/feature/2026-10-28-e2ee-team-joining-native.md).
Approval never awaits a key round; account pairing alone waits, bounded, on `firstPass`: `services/e2ee-key-delivery.mts`
owns later delivery and retries it on the shared backoff from a bounded main-owned due timer and due polls ([delivery](../../../../.agents/notes/implemented/feature/2026-10-28-e2ee-team-joining-native.md#key-delivery-after-admission)).

Removal erases both join tables, retained histories and checkpoints. Every join install
clears the removed marker only after verifying a different retained signing key.
Access-loss classification, refusal codes and dispatch confirmation follow the
[IPC rules](ipc/AGENTS.md#e2ee-access-loss).

## Companion windows

Renderer-opened `about:blank` companion windows (`companion-windows.ts`,
`detached-panel-windows.ts`, `today-windows.ts`) share single-use TTL-bounded
preparations (`companion-window-policy.ts`) and navigation/redirect/nested-popup
lockdown. Use `isOwnedCompanionWindow` (independent of live opener state) so
quit-unload confirmation skips owned companions and reload shortcuts ignore them;
use `CompanionWindowHandle.reveal()` for single-shot ready + timer cancellation.

`window-shortcuts.ts` owns per-window shortcut passthrough (detached browser
windows and docked preview focus), `before-input-event` routing, and
passthrough menu derivation (`toPassthroughMenuTemplate` strips conflicting
`accelerator` keys and replaces shortcut-bearing roles with role-free click
items because macOS ignores `registerAccelerator: false`). Keep `Cmd/Ctrl+W`,
app `Hide`/`Quit`, and `Edit` menu roles registered in passthrough mode, and
clear docked renderer focus on `closed`, `render-process-gone`, and main-frame
`did-start-navigation`.
