import { ProductWindowIpcService } from '../product-window-ipc-service'
import { IpcMethod } from 'electron-ipc-decorator'
import { getLoroRepoStorageBaseDir } from '@lody/shared/node/installation-profile'
import {
  assertLegacyWorkspaceWriteBackSafe,
  initAppServerCutoverSwitch
} from '../../app-server-cutover-switch'
import { getIpcServiceDeps } from '../ipc-service-deps'
import {
  isLocalPlatform,
  nativeWorkspaceMetaEnabled,
  readLocalPlatformSnapshot
} from '../../platform'

export class LocalPlatformIpc extends ProductWindowIpcService {
  static override readonly groupName = 'localPlatform'

  @IpcMethod()
  async getSnapshot() {
    if (!isLocalPlatform()) return null
    const snapshot = await readLocalPlatformSnapshot()
    if (!snapshot) return snapshot

    const cutover = initAppServerCutoverSwitch()
    const appServerRuntime = (() => {
      try {
        return getIpcServiceDeps().appServerRuntime
      } catch {
        return undefined
      }
    })()

    const directory = getLoroRepoStorageBaseDir(snapshot.workspace.workspaceId, 'local')
    await assertLegacyWorkspaceWriteBackSafe({
      directory,
      workspaceId: snapshot.workspace.workspaceId,
      nativeMetaEnabled: nativeWorkspaceMetaEnabled(),
      cutoverWorkspaceMetaEnabled: cutover.enabled && cutover.modules.workspaceMeta,
      appServerReady: Boolean(appServerRuntime?.isBridgeReady)
    })
    return snapshot
  }
}
