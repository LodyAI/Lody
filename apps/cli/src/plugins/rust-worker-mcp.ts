import { Effect } from 'effect';
import type { ResolvedMcpServer } from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import { rootLogger } from '@/utils/logger';
import type { PluginRuntime } from './plugin-runtime';
import { Registry } from './workflow/plugin-registry';
import {
  bindWorkflowHttp,
  bindWorkflowStdio,
  spawnWorkflowMcp,
} from './workflow/plugin-mcp-session';
import { bindPluginToolMcp } from './workflow/plugin-tool-mcp';
import type { SessionBackend } from '../session/session-backend';
import {
  authorizeWorkflowChild,
  type WorkflowChildAuthorization,
} from './rust-worker-workflow-auth';
import { forgetPluginToolResults } from './tool-result-history';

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
  auth?: WorkflowChildAuthorization;
};

export function createSessionMcpManager(
  callHost: (method: string, params: Record<string, unknown>) => Promise<unknown>
) {
  const sessionBindings = new Map<string, Map<string, Promise<McpBinding>>>();
  const activeTurnKeys = new Map<string, string>();
  const sessionRoots = new Map<string, string>();

  const purgeToolResults = (repository: string, sessionId: string, turnId?: string) => {
    try {
      forgetPluginToolResults(repository, sessionId, turnId);
    } catch (err) {
      rootLogger.warn(
        `Failed to purge plugin tool results for session ${sessionId}: ${formatErrorMessage(err)}`
      );
    }
  };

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
    sessionRoots.set(sKey, root);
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
        const created: Promise<McpBinding> = bindPluginToolMcp(
          runtime,
          {
            userId: turn.userId,
            sessionId: frame.sessionId,
            projectId: frame.projectId,
            isCurrent,
            // Running Lody commands from a plugin tool is not available in the Rust daemon yet.
            executeHostCall: async () => {
              throw Object.assign(new Error('Plugin tool forbidden'), { code: 'forbidden' });
            },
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
        )
          .then((bound) => ({
            ...bound,
            release: async () => {
              try {
                await bound.release();
              } finally {
                purgeToolResults(root, frame.sessionId, turn.turnId);
              }
            },
          }))
          .catch((err) => {
            if (bindings.get(turnKey) === created) bindings.delete(turnKey);
            throw err;
          });
        bindings.set(turnKey, created);
        binding = created;
      }
      servers.push((await binding).entry);
    }

    for (const id of selected) {
      const row = rows.find((g) => g.mcpServers.has(id))?.mcpServers.get(id);
      if (!row) {
        throw Object.assign(new Error('Workflow MCP unavailable'), { code: 'unavailable' });
      }
      let binding = bindings.get(id);
      if (binding) {
        const resolved = await binding;
        if (!frame.machineOwner) {
          try {
            if (resolved.auth) {
              await resolved.auth.verifyStillCurrent();
            } else {
              await authorizeWorkflowChild(runtime, callHost, frame, root, 'mcpServers', id);
            }
          } catch (err) {
            if (bindings.get(id) === binding) bindings.delete(id);
            await resolved.release().catch(() => {});
            throw err;
          }
        }
        servers.push(resolved.entry);
        continue;
      }
      const auth = await authorizeWorkflowChild(runtime, callHost, frame, root, 'mcpServers', id);
      const created: Promise<McpBinding> = spawnWorkflowMcp(runtime, id, undefined, auth?.admitSync)
        .then(async (child) => {
          const bound = child.socketPath
            ? await bindWorkflowHttp(id, child, child.socketPath)
            : await bindWorkflowStdio(id, child);
          return { ...bound, auth };
        })
        .catch((err) => {
          if (bindings.get(id) === created) bindings.delete(id);
          throw err;
        });
      bindings.set(id, created);
      servers.push((await created).entry);
    }

    return servers;
  };

  const releaseSessionMcp = async (frame: ReleaseSessionMcpFrame) => {
    const sKey = sessionKey(frame.workspaceId, frame.machineId, frame.sessionId);
    const bindings = sessionBindings.get(sKey);
    if (frame.turnOnly) {
      activeTurnKeys.delete(sKey);
      if (!bindings) return;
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
    const savedRoot = sessionRoots.get(sKey);
    sessionRoots.delete(sKey);
    if (bindings) {
      await Promise.allSettled(
        [...bindings.values()].map((b) =>
          b.then(
            (v) => v.release(),
            () => {}
          )
        )
      );
    }
    if (savedRoot) purgeToolResults(savedRoot, frame.sessionId);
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
    const rootsToPurge: Array<{ root: string; sessionId: string }> = [];
    for (const [sKey, savedRoot] of sessionRoots) {
      if (sKey.startsWith(prefix)) {
        sessionRoots.delete(sKey);
        const sessionId = sKey.split('\0').slice(2).join('\0');
        if (sessionId) rootsToPurge.push({ root: savedRoot, sessionId });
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
    for (const { root, sessionId } of rootsToPurge) {
      purgeToolResults(root, sessionId);
    }
  };

  const releaseAllMcp = async () => {
    const toRelease: Promise<McpBinding>[] = [];
    for (const bindings of sessionBindings.values()) {
      toRelease.push(...bindings.values());
    }
    const rootsToPurge: Array<{ root: string; sessionId: string }> = [];
    for (const [sKey, savedRoot] of sessionRoots) {
      const sessionId = sKey.split('\0').slice(2).join('\0');
      if (sessionId) rootsToPurge.push({ root: savedRoot, sessionId });
    }
    sessionBindings.clear();
    activeTurnKeys.clear();
    sessionRoots.clear();
    await Promise.allSettled(
      toRelease.map((b) =>
        b.then(
          (v) => v.release(),
          () => {}
        )
      )
    );
    for (const { root, sessionId } of rootsToPurge) {
      purgeToolResults(root, sessionId);
    }
  };

  return {
    bindSessionMcp,
    releaseSessionMcp,
    releaseWorkspaceMcp,
    releaseAllMcp,
  };
}
