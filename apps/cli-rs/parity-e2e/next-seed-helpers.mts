import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type DaemonHandle,
  Flock,
  WaitAbortError,
  waitUntil,
} from './harness.mts';
import { control } from './local-workspace-lib.mts';

export type HistoryItem = { type?: string; text?: string };
export type HistoryEntry = {
  id: string;
  role: string;
  status?: string;
  finished?: boolean;
  userTurnId?: string;
  items?: HistoryItem[];
};

export function requireExecutableEnv(name: string, requireAbsolute = false): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} must be set to an executable binary path`);
  }
  if (requireAbsolute && !path.isAbsolute(value)) {
    throw new Error(`${name} must be an absolute executable binary path`);
  }
  const resolved = requireAbsolute ? value : path.resolve(value);
  fs.accessSync(resolved, fs.constants.X_OK);
  if (!fs.statSync(resolved).isFile()) {
    throw new Error(`${name} must point to an executable file: ${resolved}`);
  }
  return resolved;
}

export async function resolveOwnerUserId(daemon: DaemonHandle): Promise<string> {
  const listed = await control(daemon, { type: 'list' }).catch(() => null);
  return typeof listed?.ownerUserId === 'string' && listed.ownerUserId.trim()
    ? listed.ownerUserId.trim()
    : daemon.userId;
}

export function buildTextEntry(
  id: string,
  role: 'user' | 'assistant',
  text: string,
  timestamp: string,
  userId: string,
  userTurnId?: string
): Record<string, unknown> {
  if (role === 'user') {
    return {
      id,
      role,
      userId,
      timestamp,
      status: 'handled',
      inputConfig: { prompt: text },
      finished: true,
      fileDiff: [],
      items: [{ type: 'text', text }],
    };
  }
  return {
    id,
    role,
    ...(userTurnId ? { userTurnId } : {}),
    timestamp,
    finished: true,
    fileDiff: [],
    items: [{ type: 'text', text }],
  };
}

export function isTransientPreparing(response: { status: number; json: unknown }): boolean {
  const text = JSON.stringify(response.json ?? {}).toLowerCase();
  return response.status === 503 || text.includes('prepar') || text.includes('not ready');
}

export function writeSessionMeta(
  meta: { set(path: string[], value: unknown): void },
  sessionId: string,
  fields: Record<string, unknown>
): void {
  const roomId = `session-${sessionId}`;
  meta.set(['e', roomId], true);
  for (const [key, value] of Object.entries(fields)) {
    meta.set(['m', roomId, key], value);
  }
}

export async function saveScriptedAgentConfig(
  daemon: DaemonHandle,
  scriptedBin: string,
  eventLogPath: string,
  options: {
    agentConfigId: string;
    description: string;
    extraArgs?: string[];
    peer: string;
  }
): Promise<string> {
  const { agentConfigId, description, extraArgs = [], peer } = options;
  const config = {
    id: agentConfigId,
    machineId: daemon.machineId,
    cliType: 'custom',
    agentType: 'scripted-conformance',
    name: 'Scripted ACP',
    description,
    env: {},
    customAcp: {
      command: scriptedBin,
      args: ['--event-log', eventLogPath, ...extraArgs],
    },
  };
  const operationId = crypto.randomUUID();
  await waitUntil(
    async () => {
      const saved = await daemon.machineRpc({
        workspaceId: daemon.workspaceId,
        machineId: daemon.machineId,
        method: 'machine/agent-config',
        params: {
          action: 'save',
          operationId,
          expectedRevision: null,
          config,
        },
      });
      if (
        saved.status === 200 &&
        saved.json?.ok === true &&
        saved.json?.result?.outcome?.ok === true
      ) {
        return true;
      }
      if (!isTransientPreparing(saved)) {
        throw new WaitAbortError(
          `Failed to save scripted ACP AgentConfig ${agentConfigId} (status=${saved.status}): ${JSON.stringify(saved.json)}`
        );
      }
      return false;
    },
    `save scripted ACP AgentConfig ${agentConfigId}`,
    20_000,
    30
  );

  const dp = await daemon.connectDataPlane();
  try {
    const room = {
      scope: 'flock-doc' as const,
      flockDocId: `${daemon.workspaceId}:mf:${daemon.machineId}`,
    };
    await waitUntil(async () => {
      const joined = await dp.join(daemon.workspaceId, peer, room);
      const catalog = new Flock(peer);
      try {
        if (joined.payload?.bundle) catalog.importJson(joined.payload.bundle);
        return catalog.get(['agentConfig', agentConfigId])?.agentType === 'scripted-conformance';
      } finally {
        catalog.free?.();
      }
    }, 'scripted ACP AgentConfig visible in machine flock');
  } finally {
    dp.close();
  }
  return agentConfigId;
}

export async function copyHistoryBatch(
  daemon: DaemonHandle,
  sessionId: string,
  entries: Array<Record<string, unknown>>
): Promise<void> {
  const { status, final } = await daemon.sessionControl({
    type: 'session/history-write',
    machineId: daemon.machineId,
    workspaceId: daemon.workspaceId,
    sessionId,
    operation: 'copy_history',
    payload: { history: entries },
  });
  if (status !== 200 || final?.success !== true) {
    throw new Error(
      `copy_history failed for ${sessionId} (status=${status}): ${JSON.stringify(final)}`
    );
  }
}
