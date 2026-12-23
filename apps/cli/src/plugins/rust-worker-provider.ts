import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import { pluginInitialRole } from '@lody/shared/plugins/machine-rpc';
import { SessionCreateReceipts } from './session-create-receipts';
import type { PluginRuntime } from './plugin-runtime';
import { Registry } from './workflow/plugin-registry';
import type { SessionProcessHandle } from '../session/session-sandbox';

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

  const authorizeWorkflowChild = async (
    runtime: PluginRuntime,
    frame: AcquireWorkflowProviderFrame,
    root: string,
    descriptorId: string
  ) => {
    if (frame.machineOwner) return undefined;
    const pluginId = descriptorId.split(':')[1];
    const prefix = `plugin-workflow:${pluginId}:`;
    const receiptsPath = path.join(root, 'receipts.sqlite');
    if (
      !frame.encrypted ||
      !frame.requesterUserId.startsWith(prefix) ||
      !frame.projectId ||
      !frame.agentRoleId ||
      !pluginId ||
      !existsSync(receiptsPath)
    ) {
      throw Object.assign(new Error('Workflow child forbidden'), { code: 'forbidden' });
    }
    const receipts = new SessionCreateReceipts(receiptsPath);
    try {
      if (
        !receipts.matchesScope(frame.sessionId, {
          workspaceId: frame.workspaceId,
          callerUserId: frame.requesterUserId,
          canonicalTargetKey: JSON.stringify([frame.machineId, frame.projectId]),
          pluginId,
        })
      ) {
        throw Object.assign(new Error('Workflow session receipt mismatch'), { code: 'forbidden' });
      }
      if (
        pluginInitialRole.parse(receipts.initialRole(frame.sessionId)).snapshot.id !==
        frame.agentRoleId
      ) {
        throw Object.assign(new Error('Workflow role mismatch'), { code: 'forbidden' });
      }
    } finally {
      receipts.close();
    }
    const lease = await runtime.runPromise(
      Effect.map(Registry, (r) => r.workflowLease(pluginId))
    );
    const installationId = frame.requesterUserId.slice(prefix.length);
    if (!lease || lease.installationId !== installationId) {
      throw Object.assign(new Error('Workflow grant unavailable'), { code: 'forbidden' });
    }
    const rows = await runtime.runPromise(Effect.map(Registry, (r) => r.workflow.catalog()));
    const role = rows.find((g) => g.pluginId === pluginId)?.roles.get(frame.agentRoleId);
    if (!role || role.defaultProvider !== descriptorId) {
      throw Object.assign(new Error('Workflow child not bound to approved role'), {
        code: 'forbidden',
      });
    }
    return () => {
      if (!lease) throw new Error('Workflow grant revoked');
    };
  };

  const acquireProvider = async (
    runtime: PluginRuntime,
    root: string,
    frame: AcquireWorkflowProviderFrame
  ): Promise<{ leaseId: string; providerId: string; managedAgent: string }> => {
    if (frame.cliType !== 'builtin') {
      throw Object.assign(new Error('Workflow provider unavailable'), { code: 'unavailable' });
    }
    const rows = await runtime.runPromise(Effect.map(Registry, (r) => r.workflow.catalog()));
    let providerId = frame.agentConfigId?.startsWith('plugin:')
      ? frame.agentConfigId
      : undefined;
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
    const admit = await authorizeWorkflowChild(runtime, frame, root, providerId);
    admit?.();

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
