import './desktop-bootstrap'
import { app, dialog } from 'electron'
import { resolveSelfhost } from './e2e-selfhost'
import { beginDesktopRunRecord } from './desktop-log'
import { mainPlatformKind, desktopInstallationProfile } from './platform'
import { extractDeepLinkFromArgv, parseDeepLinkArg } from './deep-link-url'
import { publishDeepLinkToPrimary, startDeepLinkIpcListener } from './deep-link-ipc'
import {
  acquireDesktopLease,
  CLOUD_DESKTOP_LOCK,
  handOffDesktopDeepLink
} from './services/desktop-exclusion'
import { createDesktopLaunchBuffer } from './services/desktop-launch-buffer'
import { createDesktopLaunchAdmission } from './services/desktop-launch-admission'
import { offerMoveToApplications } from './services/mac-install-location'
import {
  acquireLocalCliHostLease,
  getLocalCliHostEndpoint
} from '@lody/shared/node/local-cli-host-lease'
import { randomUUID } from 'node:crypto'
import {
  borrowDesktopExecutionHost,
  describeDesktopHostConflict,
  type DesktopExecutionHost
} from './services/desktop-execution-host'
import { prepareAppLanguage, translateAppText } from './app-language'

declare const __LODY_BUILD_ENDPOINTS__: Readonly<Record<string, string>>

const isolatedE2E = !app.isPackaged && process.env.LODY_E2E === '1'
const launches = createDesktopLaunchBuffer()
const launchAdmission = createDesktopLaunchAdmission((url) => launches.push({ url }))

// Listen synchronously, before ready or asynchronous ownership work. These
// handlers must not import a credential store or start an execution host.
app.on('open-url', (event, url) => {
  const parsed = parseDeepLinkArg(url)
  if (!parsed) return
  event.preventDefault()
  launches.push({ url: parsed })
})
app.on('second-instance', (_event, argv) => {
  launches.push({ url: extractDeepLinkFromArgv(argv) ?? undefined, activate: true })
})

async function forwardLaunchDeepLinks(): Promise<boolean> {
  const argvUrl = extractDeepLinkFromArgv(process.argv)
  const candidates = [
    ...launches.takePending().flatMap((event) => (event.url ? [event.url] : [])),
    ...(argvUrl ? [argvUrl] : [])
  ]
  let forwarded = false
  for (const url of new Set(candidates)) {
    if (await handOffDesktopDeepLink(url)) forwarded = true
  }
  return forwarded
}

async function start(): Promise<void> {
  // Same-app launches deliver their URL to the primary; they must not be
  // mistaken for a conflict with the other distribution.
  if (!isolatedE2E && !app.requestSingleInstanceLock()) {
    const url = extractDeepLinkFromArgv(process.argv)
    if (process.platform === 'win32' && url) publishDeepLinkToPrimary(url)
    app.quit()
    return
  }
  beginDesktopRunRecord()
  if (!isolatedE2E) {
    // A copy launched from a mounted DMG or Downloads must move before it
    // starts a local agent or records project and autostart paths there.
    const relocation = await offerMoveToApplications({
      productName: desktopInstallationProfile.desktopProductName
    })
    if (relocation === 'relaunching') return
    if (relocation === 'quit') {
      app.quit()
      return
    }
  }
  if (!isolatedE2E && process.platform === 'win32') {
    const stop = startDeepLinkIpcListener((url) => launches.push({ url }))
    app.once('will-quit', stop)
  }
  if (!isolatedE2E && desktopInstallationProfile.useCloudDesktopExclusionLock) {
    const lease = await acquireDesktopLease(CLOUD_DESKTOP_LOCK, {
      onDeepLink: launchAdmission.accept
    })
    if (!lease) {
      await app.whenReady()
      // Opening lody:// may start this channel while another one owns the
      // desktop lease. Hand a portable destination to that installation, then
      // leave without loading credentials or showing a conflict the user cannot act on.
      if (await forwardLaunchDeepLinks()) {
        app.quit()
        return
      }
      // No renderer has run yet: speak the last chosen language, else the OS's.
      await prepareAppLanguage()
      await dialog.showMessageBox({
        type: 'info',
        title: desktopInstallationProfile.desktopProductName,
        message: translateAppText('desktop.startup.otherAppRunning.message'),
        detail: translateAppText('desktop.startup.otherAppRunning.detail', { port: 17790 }),
        buttons: [translateAppText('desktop.dialog.ok')]
      })
      app.quit()
      return
    }
  }
  let executionHost: DesktopExecutionHost | undefined
  if (
    !isolatedE2E &&
    (desktopInstallationProfile.releaseChannel === 'nightly' ||
      desktopInstallationProfile.releaseChannel === 'next-test')
  ) {
    // Reserve atomically, rather than inspecting and then racing the daemon
    // during auth/bootstrap. This lease lasts through Worker restarts/toggles.
    const result = await acquireLocalCliHostLease({
      endpoint: getLocalCliHostEndpoint(desktopInstallationProfile.platform),
      instanceId: randomUUID(),
      mode: 'electron'
    })
    if (result.status === 'occupied') {
      launchAdmission.markRejected()
      await app.whenReady()
      await prepareAppLanguage()
      await dialog.showMessageBox({
        type: 'info',
        title: desktopInstallationProfile.desktopProductName,
        ...describeDesktopHostConflict(result.record, result.accessDenied),
        buttons: [translateAppText('desktop.dialog.ok')]
      })
      app.quit()
      return
    }
    executionHost = borrowDesktopExecutionHost(result.lease)
  }
  const selfhost = resolveSelfhost(mainPlatformKind, app.isPackaged, process.env)
  if (typeof __LODY_BUILD_ENDPOINTS__ !== 'undefined') {
    Object.defineProperty(globalThis, '__LODY_CLOUD_ENDPOINTS__', {
      value: Object.freeze(selfhost ?? __LODY_BUILD_ENDPOINTS__)
    })
  }
  // Auth/settings modules open stores at evaluation. Keep this import lazy.
  const application = await import('./application')
  application.startApplication(executionHost, selfhost)
  launches.bind(application.handleDesktopLaunch)
  launchAdmission.markReady()
}

void start().catch(async (error: unknown) => {
  launchAdmission.markRejected()
  console.error('[Electron] Desktop startup failed', error)
  await app.whenReady()
  await prepareAppLanguage().catch(() => {})
  dialog.showErrorBox(
    desktopInstallationProfile.desktopProductName,
    translateAppText('desktop.startup.resourcesUnavailable')
  )
  app.exit(1)
})
