import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, type OpenDialogOptions } from 'electron'
import { getIpcContext, IpcMethod } from 'electron-ipc-decorator'
import { z } from 'zod'
import {
  LocalWorkspaceListingSchema,
  LocalWorkspaceSchema,
  type LocalWorkspaceControlRequest
} from '@lody/shared/local-workspaces'
import { ProductWindowIpcService } from '../product-window-ipc-service'
import { getIpcServiceDeps } from '../ipc-service-deps'

const CreateInputSchema = z
  .object({ name: z.string().trim().min(1).max(100), parent: z.string().min(1).optional() })
  .strict()
const WorkspaceInputSchema = z.object({ workspaceId: z.string().startsWith('lw_') }).strict()
const MoveInputSchema = WorkspaceInputSchema.extend({ targetWorkspaceId: z.string().min(1) })

async function send(message: LocalWorkspaceControlRequest): Promise<unknown> {
  const response = await getIpcServiceDeps().cliService.sendLocalWorkspaceControl(message)
  if (!response.ok) throw new Error(response.error)
  return response.result
}

/** Not `~/Documents`: iCloud and OneDrive sync it, which can damage the database. */
const defaultParent = (): string => join(app.getPath('home'), 'Lody')

/** A folder named after the workspace that does not exist yet. */
function freeDirectory(parent: string, name: string): string {
  // eslint-disable-next-line no-control-regex -- Windows rejects control characters in names.
  const base = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/, '') || 'Lody'
  let directory = join(parent, base)
  for (let index = 2; existsSync(directory); index += 1) {
    directory = join(parent, `${base} ${index}`)
  }
  return directory
}

async function chooseDirectory(options: OpenDialogOptions): Promise<string | null> {
  const owner = BrowserWindow.fromWebContents(getIpcContext().event.sender)
  const result =
    owner && !owner.isDestroyed()
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options)
  return result.canceled ? null : (result.filePaths[0] ?? null)
}

/** Workspaces kept in folders on this machine. Served by the Rust engine only. */
export class LocalWorkspacesIpc extends ProductWindowIpcService {
  static override readonly groupName = 'localWorkspaces'

  @IpcMethod()
  async list() {
    return LocalWorkspaceListingSchema.parse(await send({ type: 'list' }))
  }

  @IpcMethod()
  async defaultParent() {
    return defaultParent()
  }

  @IpcMethod()
  async chooseParent() {
    return await chooseDirectory({ properties: ['openDirectory', 'createDirectory'] })
  }

  @IpcMethod()
  async create(input: unknown) {
    const { name, parent } = CreateInputSchema.parse(input)
    const directory = freeDirectory(parent ?? defaultParent(), name)
    return LocalWorkspaceSchema.parse(await send({ type: 'create', directory, name }))
  }

  /** Resolves to `null` when the user closes the folder dialog. */
  @IpcMethod()
  async open() {
    const directory = await chooseDirectory({ properties: ['openDirectory'] })
    if (directory === null) return null
    return LocalWorkspaceSchema.parse(await send({ type: 'open', directory }))
  }

  /** Tries the known folder again, for example after another Lody stopped using it. */
  @IpcMethod()
  async reopen(input: unknown) {
    const { workspaceId } = WorkspaceInputSchema.parse(input)
    const { workspaces } = LocalWorkspaceListingSchema.parse(await send({ type: 'list' }))
    const directory = workspaces.find((item) => item.workspaceId === workspaceId)?.directory
    if (!directory) throw new Error('LOCAL_WORKSPACE_MISSING')
    return LocalWorkspaceSchema.parse(await send({ type: 'open', directory }))
  }

  @IpcMethod()
  async close(input: unknown) {
    const { workspaceId } = WorkspaceInputSchema.parse(input)
    await send({ type: 'close', workspaceId })
  }

  @IpcMethod()
  async move(input: unknown) {
    const { workspaceId, targetWorkspaceId } = MoveInputSchema.parse(input)
    await send({ type: 'move', workspaceId, targetWorkspaceId })
  }
}
