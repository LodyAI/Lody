import type { BootProfilerBridge } from './boot-profiler'

type LodyPlatformInfo = {
  osVersion?: string
  architecture?: string
  electronVersion?: string
  chromiumVersion?: string
  os: string
  homeDir: string
  machineName: string
  preferredSystemLanguages?: readonly string[]
}

type LodyNativeAppInfo = {
  version?: string
  build?: string
  native_platform?: string
  os_name?: string
  os_version?: string
  manufacturer?: string
  model?: string
  android_sdk_version?: number
  webview_version?: string
  is_virtual?: boolean
  app_version?: string
  install_id?: string
}

type ElectronRequestAuthOptions = {
  provider?: string
  callbackURL?: string
  newUserCallbackURL?: string
  errorCallbackURL?: string
  disableRedirect?: boolean
  scopes?: string[]
  requestSignUp?: boolean
  additionalData?: Record<string, unknown>
}

type ElectronAuthenticateOptions = {
  token: string
}

type BetterAuthElectronBridges = {
  getUser: () => Promise<unknown>
  requestAuth: (options?: ElectronRequestAuthOptions) => Promise<void>
  authenticate: (options: ElectronAuthenticateOptions) => Promise<unknown>
  signOut: () => Promise<void>
  onAuthenticated: (callback: (user: unknown) => unknown) => () => void
  onUserUpdated: (callback: (user: unknown) => unknown) => () => void
  onAuthError: (callback: (context: unknown) => unknown) => () => void
}

type LodyIpcBridge = {
  nativeWorkspaceMeta?: boolean
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
  on: (channel: string, listener: (payload: unknown) => void) => () => void
  send: (channel: string, payload?: unknown) => void
  acquireBridgePort?: (nonce: string) => void
  subscribeBridgePortReissue?: () => () => void
}

declare global {
  interface Window extends BetterAuthElectronBridges {
    __LODY_ELECTRON__?: true
    /** Local workspaces open next to cloud ones (cloud desktop build on the Rust engine). */
    __LODY_LOCAL_WORKSPACES__?: true
    /** Electron main held a stored cloud auth session when this window started. */
    __LODY_DESKTOP_SIGNED_IN__?: true
    __LODY_PLATFORM__?: LodyPlatformInfo
    __LODY_WEB_UTILS__?: { getPathForFile: (file: File) => string }
    __LODY_APP_INFO__?: LodyNativeAppInfo
    __LODY_E2E_BOOT__?: BootProfilerBridge
    /** E2E-only: unpackaged LODY_E2E=1 window opened by the test harness. */
    __LODY_E2E__?: true
    /** E2E-only: main registered the client-loss probe for this window. */
    __LODY_E2E_CLIENT_LOSS__?: true
    ipc: LodyIpcBridge
  }
}
