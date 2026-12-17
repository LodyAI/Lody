import { ProductWindowIpcService } from '../product-window-ipc-service'
import { join } from 'node:path'
import { getLodyDataDir } from '@lody/shared/node/installation-profile'
import { mainPlatformKind } from '../../platform'
import {
  LocalFilePreviewRequestSchema,
  previewLocalFile,
  readFileMachineId,
  type LocalFilePreviewRequest
} from '../../services/local-file-preview'
import {
  getResourceOwner,
  isCurrentResourceOwner,
  localFileResources,
  localHtmlPreviewSites
} from '../../services/document-resource-owner'
import {
  LocalHtmlPreviewRequestSchema,
  openLocalHtmlPreview,
  type LocalHtmlPreviewRequest
} from '../../services/local-html-preview'
import { getIpcContext, IpcMethod } from 'electron-ipc-decorator'
import type { LocalMachineRpcRequest } from '@lody/shared/local-machine-rpc'
import { getIpcServiceDeps } from '../ipc-service-deps'
import { assertProductWindowSender } from '../assert-sender'

export class MachineRpcIpc extends ProductWindowIpcService {
  static override readonly groupName = 'machineRpc'

  @IpcMethod()
  async isLocalFileMachine(machineId: string) {
    assertProductWindowSender(getIpcContext().event)
    if (typeof machineId !== 'string' || !machineId) return false
    return (
      machineId ===
      (await readFileMachineId(join(getLodyDataDir(mainPlatformKind), 'credentials.json')))
    )
  }

  @IpcMethod()
  async previewFile(message: LocalFilePreviewRequest) {
    const parsed = LocalFilePreviewRequestSchema.parse(message)
    const { event } = getIpcContext()
    assertProductWindowSender(event)
    const owner = event.sender
    const generation = getResourceOwner(owner)
    const machineId = await readFileMachineId(
      join(getLodyDataDir(mainPlatformKind), 'credentials.json')
    )
    if (!isCurrentResourceOwner(owner, generation)) throw new Error('Preview window closed.')
    const response = await previewLocalFile(localFileResources, generation, parsed, machineId)
    if (!isCurrentResourceOwner(owner, generation)) {
      localFileResources.releaseOwner(generation)
      throw new Error('Preview window closed.')
    }
    return response
  }

  /** Null means the file is not on this desktop; the caller keeps its inline preview. */
  @IpcMethod()
  async openHtmlPreview(message: LocalHtmlPreviewRequest) {
    const parsed = LocalHtmlPreviewRequestSchema.parse(message)
    const { event } = getIpcContext()
    assertProductWindowSender(event)
    const owner = event.sender
    const generation = getResourceOwner(owner)
    const machineId = await readFileMachineId(
      join(getLodyDataDir(mainPlatformKind), 'credentials.json')
    )
    if (!isCurrentResourceOwner(owner, generation)) throw new Error('Preview window closed.')
    return openLocalHtmlPreview(localHtmlPreviewSites, generation, parsed, machineId)
  }

  @IpcMethod()
  async send(message: LocalMachineRpcRequest) {
    return await getIpcServiceDeps().cliService.sendLocalMachineRpc(message)
  }
}
