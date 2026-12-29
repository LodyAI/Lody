import { ProductWindowIpcService } from '../product-window-ipc-service'
import { getIpcContext, IpcMethod } from 'electron-ipc-decorator'
import { getIpcServiceDeps } from '../ipc-service-deps'

export class CliIpc extends ProductWindowIpcService {
  static override readonly groupName = 'cli'

  @IpcMethod()
  async getOutputBacklog() {
    const { cliService, appServerRuntime } = getIpcServiceDeps()
    if (appServerRuntime?.isHostControlActive) {
      return appServerRuntime.getOutputBacklog()
    }
    return cliService.getOutputBacklog()
  }

  @IpcMethod()
  async getState() {
    const { event } = getIpcContext()
    const { cliService, appServerRuntime } = getIpcServiceDeps()
    cliService.attachCliStateSender(event.sender)
    if (appServerRuntime?.isHostControlActive) {
      await appServerRuntime.refreshAgentSubsystemStatus()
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
      await appServerRuntime.restartAgentSubsystem(() => cliService.getCliAutoStartEnabled())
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
      appServerRuntime.setDataPlaneEnabled(enabledRaw)
      await appServerRuntime.setAgentSubsystemEnabled(enabledRaw)
      return { ok: true, enabled: enabledRaw }
    }
    cliService.setCliAutoStartEnabled(enabledRaw)
    loroDataPlaneRelay.setEnabled(enabledRaw)
    return { ok: true, enabled: enabledRaw }
  }

  @IpcMethod()
  async getKeepAgentsRunning() {
    const { cliService, appServerRuntime } = getIpcServiceDeps()
    return {
      supported:
        !appServerRuntime?.isHostControlActive && cliService.isKeepAgentsRunningSupported(),
      enabled: cliService.getKeepAgentsRunning()
    }
  }

  @IpcMethod()
  async setKeepAgentsRunning(enabledRaw: boolean) {
    const { event } = getIpcContext()
    const { cliService, appServerRuntime } = getIpcServiceDeps()
    if (typeof enabledRaw !== 'boolean' || appServerRuntime?.isHostControlActive) {
      return { ok: false, enabled: cliService.getKeepAgentsRunning() }
    }
    cliService.attachCliStateSender(event.sender)
    try {
      await cliService.setKeepAgentsRunning(enabledRaw)
      return { ok: true, enabled: cliService.getKeepAgentsRunning() }
    } catch (error) {
      return {
        ok: false,
        enabled: cliService.getKeepAgentsRunning(),
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  @IpcMethod()
  async getIncompatibleE2eeWorkspaces() {
    const { event } = getIpcContext()
    const { cliService, appServerRuntime } = getIpcServiceDeps()
    cliService.attachCliStateSender(event.sender)
    if (appServerRuntime?.isHostControlActive) {
      await appServerRuntime.refreshAgentSubsystemStatus()
      return appServerRuntime.getIncompatibleE2eeWorkspaces({
        localAgentEnabled: cliService.getCliAutoStartEnabled(),
        preventSleepEnabled: cliService.getCliState().preventSleepEnabled
      })
    }
    return cliService.getIncompatibleE2eeWorkspaces()
  }

  @IpcMethod()
  async resetIncompatibleLocalE2ee(input: { workspaceId: string; resetId: string }) {
    const { event } = getIpcContext()
    const { authService, cliService, appServerRuntime } = getIpcServiceDeps()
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
    const accountId =
      authService.getVerifiedSessionAccountId?.() ?? authService.getCachedSessionIdentity().userId
    if (!accountId) {
      throw new Error('e2ee_account_unavailable')
    }
    if (appServerRuntime?.isHostControlActive) {
      return await appServerRuntime.resetIncompatibleLocalE2ee({
        accountId,
        workspaceId: input.workspaceId,
        resetId: input.resetId,
        localAgentEnabled: cliService.getCliAutoStartEnabled(),
        preventSleepEnabled: cliService.getCliState().preventSleepEnabled,
        fallbackReset: (msg) => cliService.resetLocalE2eeIdentity(msg),
        fallbackMachineId: () => cliService.getLocalMachineId({ forceRefresh: true })
      })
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
