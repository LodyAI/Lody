import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import type { PluginRuntime } from './plugin-runtime';
import { Registry } from './workflow/plugin-registry';
import type { SessionProcessHandle } from '../session/session-sandbox';
import { authorizeWorkflowChild } from './rust-worker-workflow-auth';

export type AcquireWorkflowProviderFrame = {
  id: number;
  kind: 'workflow-provider-acquire';
  workspaceId: string;
  machineId: string;
  sessionId: string;
  userId: string;
  machineOwner: boolean;
  requesterUserId: string;
  projectId?: string;
  agentRoleId?: string;
  agentConfigId?: string;
  cliType: string;
  agentType: string;
  encrypted?: boolean;
  encryptedRoot?: string;
};

export type ReleaseWorkflowProviderFrame = {
  id: number;
  kind: 'workflow-provider-release';
  leaseId: string;
};

export function createWorkflowProviderManager(
  callHost: (method: string, params: Record<string, unknown>) => Promise<unknown>
) {
  const activeLeases = new Map<string, { workspaceId: string; close: () => void }>();

  const acquireProvider = async (
    runtime: PluginRuntime,
    root: string,
    frame: AcquireWorkflowProviderFrame
  ): Promise<{ leaseId: string; providerId: string; managedAgent: string }> => {
    if (frame.cliType !== 'builtin') {
      throw Object.assign(new Error('Workflow provider unavailable'), { code: 'unavailable' });
    }
    const rows = await runtime.runPromise(Effect.map(Registry, (r) => r.workflow.catalog()));
    let providerId = frame.agentConfigId?.startsWith('plugin:') ? frame.agentConfigId : undefined;
    if (!providerId && frame.agentRoleId?.startsWith('plugin:')) {
      for (const row of rows) {
        const role = row.roles.get(frame.agentRoleId);
        if (role?.defaultProvider?.startsWith('plugin:')) {
          providerId = role.defaultProvider;
          break;
        }
      }
    }
    if (!providerId) {
      throw Object.assign(new Error('Workflow provider unavailable'), { code: 'unavailable' });
    }
    const declared = rows
      .find((g) => g.acpProviders.has(providerId))
      ?.acpProviders.get(providerId);
    if (!declared) {
      throw Object.assign(new Error('Workflow provider unavailable'), { code: 'unavailable' });
    }
    const managedAgent = frame.agentType || declared.managedAgent;
    const bind = await runtime.runPromise(
      Effect.map(Registry, (r) => r.workflow.provider(providerId, managedAgent))
    );
    const auth = await authorizeWorkflowChild(
      runtime,
      callHost,
      frame,
      root,
      'acpProviders',
      providerId
    );
    auth?.admitSync();

    const leaseId = randomUUID();
    const closeListeners = new Set<() => void>();
    let closed = false;
    const notifyClose = () => {
      if (closed) return;
      closed = true;
      activeLeases.delete(leaseId);
      for (const cb of closeListeners) {
        try {
          cb();
        } catch {
          // ignore listener errors
        }
      }
      closeListeners.clear();
    };
    activeLeases.set(leaseId, { workspaceId: frame.workspaceId, close: notifyClose });

    const virtualHandle = {
      terminate: async () => {
        notifyClose();
        await callHost('workflow-provider-revoke', {
          leaseId,
          workspaceId: frame.workspaceId,
          sessionId: frame.sessionId,
        }).catch(() => undefined);
      },
      onClose: (cb: () => void) => {
        if (closed) cb();
        else closeListeners.add(cb);
      },
    } as unknown as SessionProcessHandle;

    await bind(async () => virtualHandle);
    return { leaseId, providerId, managedAgent };
  };

  const releaseProvider = (leaseId: string) => {
    const entry = activeLeases.get(leaseId);
    if (entry) {
      entry.close();
    }
  };

  return {
    acquireProvider,
    releaseProvider,
  };
}
