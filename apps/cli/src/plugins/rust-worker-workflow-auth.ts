import { existsSync } from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import { pluginInitialRole } from '@lody/shared/plugins/machine-rpc';
import { SessionCreateReceipts } from './session-create-receipts';
import type { PluginRuntime } from './plugin-runtime';
import { Registry } from './workflow/plugin-registry';

export type WorkflowChildAuthRequest = {
  workspaceId: string;
  machineId: string;
  sessionId: string;
  machineOwner: boolean;
  requesterUserId: string;
  projectId?: string;
  agentRoleId?: string;
  encrypted?: boolean;
};

export type WorkflowChildAuthorization = {
  admitSync: () => void;
  verifyStillCurrent: () => Promise<void>;
};

export async function authorizeWorkflowChild(
  runtime: PluginRuntime,
  callHost: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  frame: WorkflowChildAuthRequest,
  root: string,
  kind: 'acpProviders' | 'mcpServers',
  descriptorId: string
): Promise<WorkflowChildAuthorization | undefined> {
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
  const lease = await runtime.runPromise(Effect.map(Registry, (r) => r.workflowLease(pluginId)));
  const installationId = frame.requesterUserId.slice(prefix.length);
  if (!lease || lease.installationId !== installationId || !lease.isCurrent()) {
    throw Object.assign(new Error('Workflow grant unavailable'), { code: 'forbidden' });
  }
  const rows = await runtime.runPromise(Effect.map(Registry, (r) => r.workflow.catalog()));
  const role = rows.find((g) => g.pluginId === pluginId)?.roles.get(frame.agentRoleId);
  if (
    !role ||
    !(kind === 'acpProviders'
      ? role.defaultProvider === descriptorId
      : role.mcpServers.includes(descriptorId))
  ) {
    throw Object.assign(new Error('Workflow child not bound to approved role'), {
      code: 'forbidden',
    });
  }

  const verifyGrantWithHost = async () => {
    if (!lease.isCurrent()) {
      throw Object.assign(new Error('Workflow approval withdrawn'), { code: 'forbidden' });
    }
    let res: unknown;
    try {
      res = await callHost('verify-workflow-grant', {
        workspaceId: frame.workspaceId,
        machineId: frame.machineId,
        pluginId,
        installationId,
        machineDigest: lease.machineDigest,
        projectId: frame.projectId,
        roleId: frame.agentRoleId,
        signature: lease.signature,
      });
    } catch {
      throw Object.assign(new Error('Workflow approval unavailable'), { code: 'forbidden' });
    }
    if (!res || typeof res !== 'object' || (res as { approved?: unknown }).approved !== true) {
      throw Object.assign(new Error('Workflow approval mismatch'), { code: 'forbidden' });
    }
    if (!lease.isCurrent()) {
      throw Object.assign(new Error('Workflow approval withdrawn'), { code: 'forbidden' });
    }
  };

  await verifyGrantWithHost();

  return {
    admitSync: () => {
      if (!lease.isCurrent()) {
        throw Object.assign(new Error('Workflow approval withdrawn'), { code: 'forbidden' });
      }
    },
    verifyStillCurrent: verifyGrantWithHost,
  };
}
