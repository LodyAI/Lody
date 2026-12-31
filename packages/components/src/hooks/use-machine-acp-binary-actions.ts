import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  MachineAcpBinaryStatusRequest,
  MachineAcpBinaryStatusResponse,
  MachineId,
  WorkspaceId,
} from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';

export type MachineAcpBinaryStatusArgs = Pick<
  MachineAcpBinaryStatusRequest,
  'machineId' | 'agentType' | 'includeRuntimeUpdate'
>;
export type MachineAcpBinaryActionArgs = Pick<
  MachineAcpBinaryStatusArgs,
  'machineId' | 'agentType'
>;
export type BinaryStatus = Pick<
  MachineAcpBinaryStatusResponse,
  'status' | 'platformArch' | 'version' | 'runtimeUpdate' | 'current' | 'required' | 'command'
>;

const installRequestsByRuntime = new WeakMap<WorkspaceRuntime, Map<string, Promise<void>>>();

function runDedupedInstall(
  runtime: WorkspaceRuntime,
  machineId: MachineId,
  agentType: string,
  install: () => Promise<void>
): Promise<void> {
  const requests = installRequestsByRuntime.get(runtime) ?? new Map<string, Promise<void>>();
  installRequestsByRuntime.set(runtime, requests);
  const key = `${machineId}\0${agentType}`;
  const existing = requests.get(key);
  if (existing) return existing;
  let request!: Promise<void>;
  request = install().finally(() => {
    if (requests.get(key) === request) {
      requests.delete(key);
    }
  });
  requests.set(key, request);
  return request;
}

/**
 * Registry binaries and managed builtin runtimes share the same status/install
 * round-trip. Onboarding and machine settings use this hook so timeout/error
 * handling stays identical.
 */
export function useMachineAcpBinaryActions(
  runtime: WorkspaceRuntime | null,
  workspaceId: WorkspaceId | null
) {
  const { t } = useTranslation();

  const checkBinaryStatus = useCallback(
    async (args: MachineAcpBinaryStatusArgs): Promise<BinaryStatus> => {
      if (!runtime || workspaceId == null) {
        throw new Error(t('chat.validation.missingContext', 'Missing workspace context'));
      }
      const responsePromise = runtime.waitForMachineAcpBinaryStatusResponse(
        args.machineId,
        args.agentType,
        {
          timeoutMs: 30000,
        }
      );
      runtime.sendControl({ ...args, type: 'machine/acp-binary-status', workspaceId });
      const response = await responsePromise;
      if (!response) {
        throw new Error(
          t('agents.acpBinary.statusTimeout', 'Could not check the agent download, try again')
        );
      }
      if (!response.success || response.status === 'error') {
        throw new Error(
          response.error || t('agents.acpBinary.statusError', 'Could not check the agent download')
        );
      }
      return response;
    },
    [runtime, t, workspaceId]
  );

  const installBinary = useCallback(
    async ({ machineId, agentType }: MachineAcpBinaryActionArgs) => {
      if (!runtime || workspaceId == null) {
        throw new Error(t('chat.validation.missingContext', 'Missing workspace context'));
      }
      await runDedupedInstall(runtime, machineId, agentType, async () => {
        const responsePromise = runtime.waitForMachineAcpBinaryInstallResponse(
          machineId,
          agentType,
          { timeoutMs: 300000 }
        );
        runtime.sendControl({
          type: 'machine/acp-binary-install',
          machineId,
          workspaceId,
          agentType,
        });
        const response = await responsePromise;
        if (!response) {
          throw new Error(
            t('agents.acpBinary.installTimeout', 'The download timed out, please try again')
          );
        }
        if (!response.success) {
          throw new Error(response.error || t('agents.acpBinary.installError', 'Download failed'));
        }
      });
    },
    [runtime, t, workspaceId]
  );

  return { checkBinaryStatus, installBinary };
}
