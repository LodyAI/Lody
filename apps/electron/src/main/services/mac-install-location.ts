import { app, dialog } from 'electron'
import { prepareAppLanguage, translateAppText } from '../app-language'
import {
  offerMoveToApplications as offerMoveToApplicationsCore,
  type MoveToApplicationsOutcome
} from './mac-install-location-core'

/**
 * Electron binding for the macOS start-up check that offers to move an app
 * running outside Applications (mounted DMG, Downloads, Desktop) into it
 * before any window or embedded CLI starts.
 */
export function offerMoveToApplications(options: {
  productName: string
}): Promise<MoveToApplicationsOutcome> {
  return offerMoveToApplicationsCore({
    platform: process.platform,
    packaged: app.isPackaged,
    e2e: process.env.LODY_E2E === '1',
    executablePath: process.execPath,
    homeDir: app.getPath('home'),
    productName: options.productName,
    whenReady: () => app.whenReady(),
    prepareLanguage: prepareAppLanguage,
    translate: translateAppText,
    showMessageBox: (boxOptions) => dialog.showMessageBox(boxOptions),
    showMessageBoxSync: (boxOptions) => dialog.showMessageBoxSync(boxOptions),
    moveToApplicationsFolder: (moveOptions) => app.moveToApplicationsFolder(moveOptions),
    warn: (message, error) => console.warn(message, error)
  })
}
