export declare const NEXT_TEST_CHANNEL: 'next-test'

export interface NextTestIdentity {
  readonly channel: 'next-test'
  readonly appId: 'ai.lody.desktop.next-test'
  readonly productName: 'Lody Next Test'
  readonly keychainServiceName: 'Lody Next Test Safe Storage'
  readonly userDataName: 'Lody Next Test'
  readonly dataDirName: 'Lody Next Test Data'
  readonly ipcNamespace: 'lody-next-test'
  readonly packageName: 'lody-next-test'
  readonly desktopName: 'ai.lody.desktop.next-test.desktop'
  readonly linuxExecutableName: 'lodyNextTest'
  readonly winExecutableName: 'lody-next-test'
  readonly registeredProtocols: readonly string[]
  readonly betterAuthOriginProtocol: 'ai.lody.nightly'
  readonly manualLoginCallbackProtocols: readonly string[]
}

export declare const NEXT_TEST_IDENTITY: NextTestIdentity
export declare const EXISTING_CHANNEL_APP_IDS: readonly string[]
export declare const EXISTING_CHANNEL_PRODUCT_NAMES: readonly string[]
export declare const EXISTING_CHANNEL_KEYCHAIN_SERVICES: readonly string[]
export declare const EXISTING_CHANNEL_USER_DATA_NAMES: readonly string[]
export declare const EXISTING_CHANNEL_DATA_DIR_NAMES: readonly string[]
export declare const EXISTING_CHANNEL_PROTOCOLS: readonly string[]

export interface NextTestBuildProfile {
  readonly channel: 'next-test'
  readonly version: string
  readonly buildNumber: string
  readonly nativeVersion: string
  readonly sourceSha: string
  readonly builtAt: string
  readonly runId: string
}

export declare function validateNextTestVersion(version: string, baseVersion?: string): string
export declare function resolveNextTestBuildProfile(
  env?: NodeJS.ProcessEnv,
  baseVersion?: string
): NextTestBuildProfile
export declare function nextTestBuilderOverrides(
  profile: NextTestBuildProfile,
  options?: { linuxArtifactArch?: 'x64' | 'arm64' }
): Record<string, unknown>

export declare function resolveNextTestIsolationPaths(input: {
  homeDir?: string
  appDataDir: string
  env?: NodeJS.ProcessEnv
}): {
  userDataDir: string
  dataDir: string
  xdgStateDir: string
}

export declare function assertNextTestInfoPlistIsolation(
  plistPath: string | undefined,
  options?: { fsImpl?: typeof import('node:fs') }
): void

export declare function assertNextTestRuntimeIsolation(input: {
  appId: string
  productName: string
  appName: string
  keychainServiceName: string
  userDataDir: string
  dataDir: string
  homeDir: string
  appDataDir: string
  registeredProtocols: readonly string[]
  disableProtocolRegistration: boolean
  useCloudDesktopExclusionLock: boolean
  autoUpdateDisabled: boolean
  platform?: NodeJS.Platform
  isPackaged?: boolean
  infoPlistPath?: string
  fsImpl?: typeof import('node:fs')
}): void

export declare function assertPackagedNextTestArtifactIsolation(input: {
  appOutDir: string
  resourcesDir: string
  productFilename: string
  platform: string
  fsImpl?: typeof import('node:fs')
}): void
