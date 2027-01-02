import type { InstallationProfile } from '@lody/shared/node/installation-profile'
import { LODY_PROTOCOLS } from '../../../../packages/shared/src/session-link-schemes.mjs'
import { NEXT_TEST_CHANNEL, NEXT_TEST_IDENTITY } from '../../next-test-identity.mjs'

export type DesktopProfile = Omit<
  InstallationProfile,
  'desktopProtocol' | 'desktopProductName' | 'desktopAppId'
> & {
  desktopProtocol: string
  desktopProductName: string
  desktopAppId: string
  desktopKeychainServiceName: string
  desktopLinuxExecutableName: string
  desktopUserDataName: string | null
  desktopDataDirName: string | null
  desktopIpcNamespace: string
  registeredProtocols: readonly string[]
  disableProtocolRegistration: boolean
  useCloudDesktopExclusionLock: boolean
  autoUpdateDisabled: boolean
  manualLoginCallbackEnabled: boolean
  isolateLocalPreferencesToUserData: boolean
  releaseChannel: 'local' | 'stable' | 'staging' | 'nightly' | 'next-test'
}

/** The shared lody scheme is a resource entry, never a new login's return address. */
export function getDesktopCallbackProtocol(
  profile: Pick<DesktopProfile, 'desktopProtocol'>
): string {
  return profile.desktopProtocol === LODY_PROTOCOLS.resource
    ? LODY_PROTOCOLS.stable
    : profile.desktopProtocol
}

/** Desktop identity is separate from the CLI's shared installation namespace. */
export function resolveDesktopProfile(
  installation: InstallationProfile,
  configuredChannel?: string
): DesktopProfile {
  if (installation.platform === 'local' && configuredChannel) {
    throw new Error('Local desktop cannot select a cloud release channel')
  }
  const channel = installation.platform === 'local' ? 'local' : (configuredChannel ?? 'stable')
  if (
    !['local', 'stable', 'staging', 'nightly', NEXT_TEST_CHANNEL].includes(channel) ||
    (installation.platform === 'cloud' && channel === 'local')
  ) {
    throw new Error('Invalid desktop release channel')
  }
  const local = installation.platform === 'local'
  const nightly = channel === 'nightly'
  const nextTest = channel === NEXT_TEST_CHANNEL
  const desktopProductName = nextTest
    ? NEXT_TEST_IDENTITY.productName
    : nightly
      ? 'Lody Nightly'
      : installation.desktopProductName
  const desktopAppId = nextTest
    ? NEXT_TEST_IDENTITY.appId
    : nightly
      ? 'ai.lody.desktop.nightly'
      : installation.desktopAppId
  const desktopProtocol = nextTest
    ? NEXT_TEST_IDENTITY.betterAuthOriginProtocol
    : nightly
      ? 'ai.lody.nightly'
      : installation.desktopProtocol
  const registeredProtocols: readonly string[] = nextTest
    ? NEXT_TEST_IDENTITY.registeredProtocols
    : local
      ? [LODY_PROTOCOLS.resource, LODY_PROTOCOLS.local]
      : nightly
        ? [LODY_PROTOCOLS.nightly, LODY_PROTOCOLS.resource]
        : [LODY_PROTOCOLS.resource, LODY_PROTOCOLS.stable]
  return {
    ...installation,
    desktopProtocol,
    desktopProductName,
    desktopAppId,
    desktopKeychainServiceName: nextTest
      ? NEXT_TEST_IDENTITY.keychainServiceName
      : `${desktopProductName} Safe Storage`,
    desktopLinuxExecutableName: nextTest
      ? NEXT_TEST_IDENTITY.linuxExecutableName
      : local
        ? 'lodyOssDesktop'
        : nightly
          ? 'lodyNightly'
          : 'lodyDesktop',
    desktopUserDataName: nextTest
      ? NEXT_TEST_IDENTITY.userDataName
      : nightly
        ? 'Lody Nightly'
        : null,
    desktopDataDirName: nextTest ? NEXT_TEST_IDENTITY.dataDirName : null,
    desktopIpcNamespace: nextTest
      ? NEXT_TEST_IDENTITY.ipcNamespace
      : nightly
        ? 'lody-nightly'
        : installation.namespace,
    registeredProtocols,
    disableProtocolRegistration: nextTest,
    useCloudDesktopExclusionLock: !local && !nextTest,
    autoUpdateDisabled: nextTest,
    manualLoginCallbackEnabled: nextTest,
    isolateLocalPreferencesToUserData: nextTest,
    releaseChannel: channel as DesktopProfile['releaseChannel']
  }
}
