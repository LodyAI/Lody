import { basename, dirname, resolve } from 'node:path'

export type MoveToApplicationsOutcome = 'continue' | 'relaunching' | 'quit'

export interface InstallLocationMessageBoxOptions {
  type?: 'none' | 'info' | 'error' | 'question' | 'warning'
  title?: string
  message: string
  detail?: string
  buttons?: string[]
  defaultId?: number
  cancelId?: number
}

export interface OfferMoveToApplicationsOptions {
  platform: NodeJS.Platform
  packaged: boolean
  e2e: boolean
  executablePath: string
  homeDir: string
  productName: string
  whenReady: () => Promise<void>
  prepareLanguage: () => Promise<void>
  translate: (key: string, vars?: Record<string, string | number>) => string
  showMessageBox: (
    options: InstallLocationMessageBoxOptions
  ) => Promise<{ response: number }>
  showMessageBoxSync: (options: InstallLocationMessageBoxOptions) => number
  moveToApplicationsFolder: (options: {
    conflictHandler: (conflictType: string) => boolean
  }) => boolean
  warn: (message: string, error: unknown) => void
}

/**
 * Resolve the application bundle from a packaged macOS executable path:
 * `.../Lody.app/Contents/MacOS/Lody` -> `.../Lody.app`.
 */
export function applicationBundlePath(executablePath: string): string | null {
  const macOsDirectory = dirname(executablePath)
  const contentsDirectory = dirname(macOsDirectory)
  const bundleDirectory = dirname(contentsDirectory)
  if (
    basename(macOsDirectory) !== 'MacOS' ||
    basename(contentsDirectory) !== 'Contents' ||
    !basename(bundleDirectory).endsWith('.app')
  ) {
    return null
  }
  return resolve(bundleDirectory)
}

/** Only the system Applications folder and the user's own Applications folder count as installed. */
export function isInApplicationsDirectory(bundlePath: string, homeDir: string): boolean {
  const parent = dirname(resolve(bundlePath))
  return (
    parent === '/Applications' ||
    (homeDir.length > 0 && parent === resolve(homeDir, 'Applications'))
  )
}

/**
 * Offer to move a packaged macOS app that is not running from Applications.
 * Runs before any window or local agent starts, so a copy launched from a
 * mounted DMG or Downloads never registers projects or autostart paths there.
 */
export async function offerMoveToApplications(
  options: OfferMoveToApplicationsOptions
): Promise<MoveToApplicationsOutcome> {
  if (options.platform !== 'darwin' || !options.packaged || options.e2e) return 'continue'
  const bundlePath = applicationBundlePath(options.executablePath)
  if (!bundlePath || isInApplicationsDirectory(bundlePath, options.homeDir)) return 'continue'

  await options.whenReady()
  await options.prepareLanguage()
  const { translate: t, productName } = options

  const decision = await options.showMessageBox({
    type: 'question',
    title: productName,
    message: t('desktop.installLocation.move.message', { appName: productName }),
    detail: t('desktop.installLocation.move.detail', {
      appName: productName,
      path: bundlePath
    }),
    buttons: [
      t('desktop.installLocation.move.confirm'),
      t('desktop.installLocation.move.later')
    ],
    defaultId: 0,
    cancelId: 1
  })
  if (decision.response !== 0) return 'continue'

  let conflictRunning = false
  try {
    const moved = options.moveToApplicationsFolder({
      conflictHandler: (conflictType) => {
        if (conflictType === 'existsAndRunning') {
          conflictRunning = true
          options.showMessageBoxSync({
            type: 'info',
            title: productName,
            message: t('desktop.installLocation.conflictRunning.message', {
              appName: productName
            }),
            detail: t('desktop.installLocation.conflictRunning.detail', {
              appName: productName
            }),
            buttons: [t('desktop.dialog.ok')]
          })
          return false
        }
        if (conflictType !== 'exists') return false
        const choice = options.showMessageBoxSync({
          type: 'warning',
          title: productName,
          message: t('desktop.installLocation.conflict.message', { appName: productName }),
          detail: t('desktop.installLocation.conflict.detail', { appName: productName }),
          buttons: [
            t('desktop.installLocation.conflict.cancel'),
            t('desktop.installLocation.conflict.replace')
          ],
          defaultId: 0,
          cancelId: 0
        })
        return choice === 1
      }
    })
    if (moved) return 'relaunching'
    return conflictRunning ? 'quit' : 'continue'
  } catch (error) {
    options.warn('[Electron] Failed to move the app to Applications', error)
    await options
      .showMessageBox({
        type: 'error',
        title: productName,
        message: t('desktop.installLocation.failed.message', { appName: productName }),
        detail: error instanceof Error ? error.message : String(error),
        buttons: [t('desktop.dialog.ok')]
      })
      .catch(() => {})
    return 'continue'
  }
}
