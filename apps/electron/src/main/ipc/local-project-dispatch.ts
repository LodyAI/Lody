import type { LocalProjectControlRequest } from '@lody/shared/message'
import type { CliService } from '../services/cli-service'
import { getIpcServiceDeps } from './ipc-service-deps'

/** `local_agent_disabled` lets the renderer offer to turn **Run local agent** back on. */
export function describeLocalAgentUnavailable(
  cliService: Pick<CliService, 'getCliAutoStartEnabled'>
) {
  return cliService.getCliAutoStartEnabled()
    ? ({
        error: 'daemon_unavailable',
        message: 'The local agent is not running yet. Try again in a moment.'
      } as const)
    : ({ error: 'local_agent_disabled', message: 'The local agent is turned off.' } as const)
}

type LocalProjectControlRequestWithoutMachine = LocalProjectControlRequest extends infer T
  ? T extends { machineId: unknown }
    ? Omit<T, 'machineId'>
    : never
  : never

export async function sendLocalProjectControl(
  request: LocalProjectControlRequest | LocalProjectControlRequestWithoutMachine,
  knownMachineId?: string
) {
  const { cliService } = getIpcServiceDeps()
  const machineId = knownMachineId ?? (await cliService.getLocalMachineId())
  if (!machineId) {
    return { ok: false, type: request.type, ...describeLocalAgentUnavailable(cliService) } as const
  }

  const requestWithMachineId = {
    ...request,
    machineId
  } as LocalProjectControlRequest
  const response = await cliService.sendLocalProjectControl(requestWithMachineId)
  if (response.ok || response.error !== 'machine_mismatch') {
    return response
  }

  const refreshedMachineId = await cliService.getLocalMachineId({ forceRefresh: true })
  if (!refreshedMachineId || refreshedMachineId === machineId) {
    return response
  }

  return await cliService.sendLocalProjectControl({
    ...request,
    machineId: refreshedMachineId
  } as LocalProjectControlRequest)
}
