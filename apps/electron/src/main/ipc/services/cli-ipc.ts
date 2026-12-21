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
    const { cliService, appServerRuntime } = getIpcServiceDeps()
    cliService.attachCliStateSender(event.sender)
    if (appServerRuntime?.isHostControlActive) {
      return appServerRuntime.getAgentSubsystemCliState({
        localAgentEnabled: cliService.getCliAutoStartEnabled(),
        preventSleepEnabled: cliService.getCliState().preventSleepEnabled
      })
    }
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

  @IpcMethod()
  async getIncompatibleE2eeWorkspaces() {
    const { event } = getIpcContext()
    const { cliService } = getIpcServiceDeps()
    cliService.attachCliStateSender(event.sender)
    return cliService.getIncompatibleE2eeWorkspaces()
  }

  @IpcMethod()
  async resetIncompatibleLocalE2ee(input: { workspaceId: string; resetId: string }) {
    const { event } = getIpcContext()
    const { authService, cliService } = getIpcServiceDeps()
    cliService.attachCliStateSender(event.sender)
    if (
      !input ||
      typeof input.workspaceId !== 'string' ||
      typeof input.resetId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(input.workspaceId) ||
      !/^[a-f0-9-]{36}$/.test(input.resetId)
    ) {
      throw new Error('e2ee_invalid-input')
    }
    const accountId = authService.getCachedSessionIdentity().userId
    if (!accountId) {
      throw new Error('e2ee_account_unavailable')
    }
    const machineId = await cliService.getLocalMachineId({ forceRefresh: true })
    if (!machineId) {
      throw new Error('e2ee_local_agent_unavailable')
    }
    await cliService.resetLocalE2eeIdentity({
      accountId,
      machineId,
      workspaceId: input.workspaceId,
      resetId: input.resetId
    })
    return {
      ok: true as const,
      workspaceId: input.workspaceId,
      resetId: input.resetId,
      incompatibleWorkspaces: cliService.getIncompatibleE2eeWorkspaces()
    }
  }
}
