import { ProductWindowIpcService } from '../product-window-ipc-service'
import { getIpcContext, IpcMethod } from 'electron-ipc-decorator'
import { getIpcServiceDeps } from '../ipc-service-deps'

export class CliIpc extends ProductWindowIpcService {
  static override readonly groupName = 'cli'

  @IpcMethod()
  async getOutputBacklog() {
    return getIpcServiceDeps().cliService.getOutputBacklog()
  }

  @IpcMethod()
  async getState() {
    const { event } = getIpcContext()
    const { cliService } = getIpcServiceDeps()
    cliService.attachCliStateSender(event.sender)
    return cliService.getCliState()
  }

  @IpcMethod()
  async restart() {
    const { event } = getIpcContext()
    const { cliService, appServerRuntime } = getIpcServiceDeps()
    cliService.attachCliStateSender(event.sender)
    if (appServerRuntime?.isHostControlActive) {
      await appServerRuntime.setAgentSubsystemEnabled(false)
      if (cliService.getCliAutoStartEnabled()) {
        await appServerRuntime.setAgentSubsystemEnabled(true)
      }
      return { ok: true }
    }
    return await cliService.restartAutoStart()
  }

  @IpcMethod()
  async terminate() {
    const { event } = getIpcContext()
    const { cliService, appServerRuntime } = getIpcServiceDeps()
    cliService.attachCliStateSender(event.sender)
    if (appServerRuntime?.isHostControlActive) {
      await appServerRuntime.setAgentSubsystemEnabled(false)
      return { ok: true }
    }
    return await cliService.terminateAutoStart()
  }

  @IpcMethod()
  async getAutoStartEnabled() {
    return { enabled: getIpcServiceDeps().cliService.getCliAutoStartEnabled() }
  }

  @IpcMethod()
  async getDisabledLocalMachineId() {
    return getIpcServiceDeps().cliService.getDisabledLocalMachineId()
  }

  @IpcMethod()
  async setAutoStartEnabled(enabledRaw: boolean) {
    const { event } = getIpcContext()
    const { cliService, loroDataPlaneRelay, appServerRuntime } = getIpcServiceDeps()
    if (typeof enabledRaw !== 'boolean') {
      return { ok: false, enabled: cliService.getCliAutoStartEnabled() }
    }
    cliService.attachCliStateSender(event.sender)
    if (appServerRuntime?.isHostControlActive) {
      cliService.setCliAutoStartPreference(enabledRaw)
      loroDataPlaneRelay.setEnabled(enabledRaw)
      await appServerRuntime.setAgentSubsystemEnabled(enabledRaw)
      return { ok: true, enabled: enabledRaw }
    }
    cliService.setCliAutoStartEnabled(enabledRaw)
    loroDataPlaneRelay.setEnabled(enabledRaw)
    return { ok: true, enabled: enabledRaw }
  }
}
