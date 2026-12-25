import { type IpcMainEvent } from 'electron'
import { createServices, type MergeIpcService } from 'electron-ipc-decorator'
import { IPC_PUSH_CHANNELS, IPC_SEND_CHANNELS } from '@lody/shared/electron-ipc'
import { LocalLoroDataPlaneClientMessageSchema } from '@lody/shared/local-loro-data-plane'
import { TerminalClientMessageSchema } from '@lody/shared/terminal-protocol'
import { AppIpc, installNativeThemeWatch } from './services/app-ipc'
import { AuthIpc } from './services/auth-ipc'
import { CliIpc } from './services/cli-ipc'
import { E2eeIpc, installE2eePowerLifecycle } from './services/e2ee-ipc'
import { ImageIpc } from './services/image-ipc'
import { LocalPlatformIpc } from './services/local-platform-ipc'
import { LocalProjectsIpc } from './services/local-projects-ipc'
import { LocalWorkspacesIpc } from './services/local-workspaces-ipc'
import { LoroIpc } from './services/loro-ipc'
import { MachineRpcIpc } from './services/machine-rpc-ipc'
import { NativeWorkspaceMetaIpc } from './services/native-workspace-meta-ipc'
import { NotificationsIpc } from './services/notifications-ipc'
import { PublicBrowserIpc } from './services/public-browser-ipc'
import { SessionControlIpc } from './services/session-control-ipc'
import { StorageGuardIpc } from './services/storage-guard-ipc'
import { SyncLogsIpc } from './services/sync-logs-ipc'
import { TerminalIpc } from './services/terminal-ipc'
import { UpdaterIpc } from './services/updater-ipc'
import { WorkspaceBundleIpc } from './services/workspace-bundle-ipc'
import { setIpcServiceDeps, type IpcServiceDeps } from './ipc-service-deps'
import { onProductWindowMessage } from './product-window-ipc-service'
import { registerClientLossProbe } from '../services/e2ee-client-loss-probe'
import { nativeWorkspaceMetaEnabled } from '../platform'

type TerminalFireAndForgetType = 'attach' | 'input' | 'resize' | 'close' | 'close_session'

export const IPC_SERVICE_CONSTRUCTORS = [
  AppIpc,
  AuthIpc,
  CliIpc,
  E2eeIpc,
  ImageIpc,
  LocalPlatformIpc,
  LocalProjectsIpc,
  LocalWorkspacesIpc,
  LoroIpc,
  MachineRpcIpc,
  NativeWorkspaceMetaIpc,
  NotificationsIpc,
  PublicBrowserIpc,
  SessionControlIpc,
  StorageGuardIpc,
  SyncLogsIpc,
  TerminalIpc,
  UpdaterIpc,
  WorkspaceBundleIpc
] as const

function createRegisteredIpcServices() {
  return createServices(
    IPC_SERVICE_CONSTRUCTORS.filter(
      (service) => nativeWorkspaceMetaEnabled() || service !== NativeWorkspaceMetaIpc
    )
  )
}

export type ElectronIpcServices = MergeIpcService<ReturnType<typeof createRegisteredIpcServices>>

let disposeE2eeLifecycle: (() => void) | undefined

export function disposeIpcServices() {
  disposeE2eeLifecycle?.()
  disposeE2eeLifecycle = undefined
}

export function registerIpcServices(deps: IpcServiceDeps) {
  setIpcServiceDeps(deps)
  installNativeThemeWatch()
  registerClientLossProbe()

  onProductWindowMessage(IPC_SEND_CHANNELS.cliSubscribe, (event) => {
    deps.cliService.attachCliStateSender(event.sender)
  })
  onProductWindowMessage(IPC_SEND_CHANNELS.loroSubscribe, (event) => {
    if (deps.appServerRuntime?.isActive) return
    deps.loroDataPlaneRelay.attachSender(event.sender)
  })
  onProductWindowMessage(IPC_SEND_CHANNELS.loroSend, (event, payload: unknown) => {
    if (deps.appServerRuntime?.isActive) return
    const parsed = LocalLoroDataPlaneClientMessageSchema.safeParse(payload)
    if (parsed.success) {
      deps.loroDataPlaneRelay.send(parsed.data, event.sender)
    }
  })

  const sendTerminalFireAndForget = (
    event: IpcMainEvent,
    type: TerminalFireAndForgetType,
    payload: unknown
  ) => {
    if (deps.appServerRuntime?.isActive) return
    const parsed = TerminalClientMessageSchema.safeParse({
      ...(payload && typeof payload === 'object' ? payload : {}),
      type
    })
    if (!parsed.success) {
      event.sender.send(IPC_PUSH_CHANNELS.terminalEvent, {
        type: 'error',
        code: 'invalid_request',
        message: parsed.error.message
      })
      return
    }
    deps.terminalRelay.send(parsed.data, event.sender)
  }

  onProductWindowMessage(IPC_SEND_CHANNELS.terminalAttach, (event, payload: unknown) => {
    sendTerminalFireAndForget(event, 'attach', payload)
  })
  onProductWindowMessage(IPC_SEND_CHANNELS.terminalInput, (event, payload: unknown) => {
    sendTerminalFireAndForget(event, 'input', payload)
  })
  onProductWindowMessage(IPC_SEND_CHANNELS.terminalResize, (event, payload: unknown) => {
    sendTerminalFireAndForget(event, 'resize', payload)
  })
  onProductWindowMessage(IPC_SEND_CHANNELS.terminalClose, (event, payload: unknown) => {
    sendTerminalFireAndForget(event, 'close', payload)
  })
  onProductWindowMessage(IPC_SEND_CHANNELS.terminalCloseSession, (event, payload: unknown) => {
    sendTerminalFireAndForget(event, 'close_session', payload)
  })

  const services = createRegisteredIpcServices()
  const e2eeService = Object.values(services).find(
    (service): service is E2eeIpc => service instanceof E2eeIpc
  )
  if (e2eeService) {
    disposeE2eeLifecycle?.()
    disposeE2eeLifecycle = installE2eePowerLifecycle(e2eeService)
  }
  return services
}
