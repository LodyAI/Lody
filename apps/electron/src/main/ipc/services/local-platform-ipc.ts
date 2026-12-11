import { ProductWindowIpcService } from '../product-window-ipc-service'
import { IpcMethod } from 'electron-ipc-decorator'
import { getLoroRepoStorageBaseDir } from '@lody/shared/node/installation-profile'
import { readNativeMetaWriteBackMarker } from '@lody/shared/node/native-repo'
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
    if (!snapshot || nativeWorkspaceMetaEnabled()) return snapshot

    const directory = getLoroRepoStorageBaseDir(snapshot.workspace.workspaceId, 'local')
    if ((await readNativeMetaWriteBackMarker(directory)) !== null) {
      throw new Error('native_meta_write_back_pending')
    }
    return snapshot
  }
}
