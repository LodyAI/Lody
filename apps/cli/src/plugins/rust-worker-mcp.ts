import { existsSync } from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import { pluginInitialRole } from '@lody/shared/plugins/machine-rpc';
import type { ResolvedMcpServer } from '@lody/shared';
import { SessionCreateReceipts } from './session-create-receipts';
import type { PluginRuntime } from './plugin-runtime';
import { Registry } from './workflow/plugin-registry';
import {
  bindWorkflowHttp,
  bindWorkflowStdio,
  spawnWorkflowMcp,
} from './workflow/plugin-mcp-session';
import { bindPluginToolMcp } from './workflow/plugin-tool-mcp';
import type { SessionBackend } from '../session/session-backend';

export type BindSessionMcpFrame = {
  id: number;
  kind: 'bind-session-mcp';
  workspaceId: string;
  machineId: string;
  sessionId: string;
  userId: string;
  machineOwner: boolean;
  requesterUserId: string;
  projectId?: string;
  agentRoleId?: string;
  mcpServerIds: string[];
  turn?: {
    turnId: string;
    sourceTurnId: string;
    userId: string;
  };
  encrypted?: boolean;
  encryptedRoot?: string;
};

export type ReleaseSessionMcpFrame = {
  id: number;
  kind: 'release-session-mcp';
  workspaceId: string;
  machineId: string;
  sessionId: string;
  turnOnly?: boolean;
};

type McpBinding = {
  entry: ResolvedMcpServer;
  release: () => Promise<void>;
};

export function createSessionMcpManager() {
  const sessionBindings = new Map<string, Map<string, Promise<McpBinding>>>();
  const activeTurnKeys = new Map<string, string>();

  const sessionKey = (workspaceId: string, machineId: string, sessionId: string) =>
    `${workspaceId}\0${machineId}\0${sessionId}`;

  const getOrCreateMap = (key: string) => {
    let map = sessionBindings.get(key);
    if (!map) {
      map = new Map();
      sessionBindings.set(key, map);
    }
    return map;
  };

  const authorizeWorkflowChild = async (
    runtime: PluginRuntime,
    frame: BindSessionMcpFrame,
    root: string,
    kind: 'acpProviders' | 'mcpServers',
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
      if (pluginInitialRole.parse(receipts.initialRole(frame.sessionId)).snapshot.id !== frame.agentRoleId) {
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
    return () => {
      if (!lease) throw new Error('Workflow grant revoked');
    };
  };

  const makeWorkerTurnHistory = (
    sessionId: string,
    turnId: string,
    isCurrent: () => boolean
  ): SessionBackend => {
    const items: Array<{ type: 'text'; text: string }> = [];
    return {
      getMetaState: async () => ({
        id: sessionId,
        isArchived: false,
      }),
      readTurn: async (id: string) =>
        id === turnId && isCurrent()
          ? {
              state: 'ready' as const,
              turn: {
                id: turnId,
                role: 'assistant' as const,
                finished: false,
                items,
              },
            }
          : { state: 'missing' as const },
      applyAgentBatch: async (batch: { contents?: Array<{ type: string; text?: string }> }) => {
        for (const c of batch.contents ?? []) {
          if (c.type === 'text' && typeof c.text === 'string') {
            items.push({ type: 'text', text: c.text });
          }
        }
      },
      flushLocalWrites: async () => {},
    } as unknown as SessionBackend;
  };

  const bindSessionMcp = async (
    runtime: PluginRuntime,
    root: string,
    frame: BindSessionMcpFrame,
    isShuttingDown: () => boolean
  ): Promise<ResolvedMcpServer[]> => {
    const selected = new Set<string>(
      (frame.mcpServerIds ?? []).filter((id) => id.startsWith('plugin:'))
    );
    const workflowSelected = selected.size > 0 || !!frame.agentRoleId?.startsWith('plugin:');
    const rows = workflowSelected
      ? await runtime.runPromise(Effect.map(Registry, (r) => r.workflow.catalog()))
      : [];
    for (const row of rows) {
      for (const id of row.roles.get(frame.agentRoleId ?? '')?.mcpServers ?? []) {
        selected.add(id);
      }
    }

    const sKey = sessionKey(frame.workspaceId, frame.machineId, frame.sessionId);
    const bindings = getOrCreateMap(sKey);
    const servers: ResolvedMcpServer[] = [];

    if (
      frame.turn &&
      frame.turn.userId === frame.requesterUserId &&
      (await runtime.runPromise(Effect.map(Registry, (r) => r.sessionTools()))).length > 0 &&
      !isShuttingDown()
    ) {
      const turnKey = `lody-plugin-tools:${frame.turn.turnId}:${frame.turn.sourceTurnId}`;
      activeTurnKeys.set(sKey, turnKey);
      for (const [old, binding] of bindings) {
        if (old.startsWith('lody-plugin-tools:') && old !== turnKey) {
          bindings.delete(old);
          await binding.then(
            (b) => b.release(),
            () => {}
          );
        }
      }
      let binding = bindings.get(turnKey);
      if (!binding) {
        const turn = frame.turn;
        const isCurrent = () => activeTurnKeys.get(sKey) === turnKey && !isShuttingDown();
        const history = makeWorkerTurnHistory(frame.sessionId, turn.turnId, isCurrent);
        binding = bindPluginToolMcp(
          runtime,
          {
            turnId: turn.turnId,
            sourceTurnId: turn.sourceTurnId,
            userId: turn.userId,
            sessionId: frame.sessionId,
            projectId: frame.projectId,
            isCurrent,
          },
          async (toolCallId, signal) => ({
            documents: { pluginResultRepository: root },
            history,
            sessionId: frame.sessionId,
            turnId: turn.turnId,
            toolCallId,
            signal,
            authorize: async () => {
              if (!isCurrent()) throw new Error('Plugin turn ended');
            },
          })
        );
        bindings.set(turnKey, binding);
      }
      servers.push((await binding).entry);
    }

    for (const id of selected) {
      const row = rows.find((g) => g.mcpServers.has(id))?.mcpServers.get(id);
      if (!row) {
        throw Object.assign(new Error('Workflow MCP unavailable'), { code: 'unavailable' });
      }
      let binding = bindings.get(id);
      if (!binding) {
        const admit = await authorizeWorkflowChild(runtime, frame, root, 'mcpServers', id);
        binding = spawnWorkflowMcp(runtime, id, undefined, admit).then(async (child) =>
          child.socketPath
            ? await bindWorkflowHttp(id, child, child.socketPath)
            : await bindWorkflowStdio(id, child)
        );
        bindings.set(id, binding);
      }
      servers.push((await binding).entry);
    }

    return servers;
  };

  const releaseSessionMcp = async (frame: ReleaseSessionMcpFrame) => {
    const sKey = sessionKey(frame.workspaceId, frame.machineId, frame.sessionId);
    const bindings = sessionBindings.get(sKey);
    if (!bindings) {
      activeTurnKeys.delete(sKey);
      return;
    }
    if (frame.turnOnly) {
      activeTurnKeys.delete(sKey);
      const toRelease: Promise<McpBinding>[] = [];
      for (const [k, b] of bindings) {
        if (k.startsWith('lody-plugin-tools:')) {
          bindings.delete(k);
          toRelease.push(b);
        }
      }
      await Promise.allSettled(
        toRelease.map((b) =>
          b.then(
            (v) => v.release(),
            () => {}
          )
        )
      );
      if (bindings.size === 0) sessionBindings.delete(sKey);
      return;
    }
    activeTurnKeys.delete(sKey);
    sessionBindings.delete(sKey);
    await Promise.allSettled(
      [...bindings.values()].map((b) =>
        b.then(
          (v) => v.release(),
          () => {}
        )
      )
    );
  };

  const releaseWorkspaceMcp = async (workspaceId: string) => {
    const prefix = `${workspaceId}\0`;
    const toRelease: Promise<McpBinding>[] = [];
    for (const [sKey, bindings] of sessionBindings) {
      if (sKey.startsWith(prefix)) {
        sessionBindings.delete(sKey);
        activeTurnKeys.delete(sKey);
        toRelease.push(...bindings.values());
      }
    }
    await Promise.allSettled(
      toRelease.map((b) =>
        b.then(
          (v) => v.release(),
          () => {}
        )
      )
    );
  };

  const releaseAllMcp = async () => {
    const toRelease: Promise<McpBinding>[] = [];
    for (const bindings of sessionBindings.values()) {
      toRelease.push(...bindings.values());
    }
    sessionBindings.clear();
    activeTurnKeys.clear();
    await Promise.allSettled(
      toRelease.map((b) =>
        b.then(
          (v) => v.release(),
          () => {}
        )
      )
    );
  };

  return {
    bindSessionMcp,
    releaseSessionMcp,
    releaseWorkspaceMcp,
    releaseAllMcp,
  };
}
