import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { MachineId, SessionId, SessionMeta } from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { detectRunningRustDaemon } from '@/lib/rust-daemon-detect';
import type { WorkspaceSummary } from '@/lib/workspace';

export type RustLocalControlTarget = {
  controlSocketPath: string;
  token?: string;
  workspaceId: string;
  machineId?: string;
};

export function isLocalOnlyWorkspaceId(workspaceId: string | undefined): boolean {
  const trimmed = workspaceId?.trim();
  if (!trimmed) return false;
  return trimmed === 'local' || trimmed.startsWith('lw_');
}

export function shouldRouteLocalWorkspaceToRustIpc(
  requestedWorkspace?: string,
  dataDir?: string
): boolean {
  const trimmed = requestedWorkspace?.trim();
  if (trimmed) return isLocalOnlyWorkspaceId(trimmed);
  if (process.env.LODY_PLATFORM?.trim().toLowerCase() === 'local') {
    return true;
  }
  try {
    if (getCliPlatformKind() === 'local') return true;
  } catch {
    // ignore
  }
  const resolvedDataDir = dataDir ?? getLodyDataDir();
  return !fs.existsSync(path.join(resolvedDataDir, 'credentials.json'));
}

function canConnectSocket(socketPath: string, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ path: socketPath });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function readDaemonRunFile(dataDir: string): {
  controlSocketPath?: string;
  socketPath?: string;
  token?: string;
} | null {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'run', 'daemon.json'), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      controlSocketPath:
        typeof parsed.controlSocketPath === 'string' && parsed.controlSocketPath.trim()
          ? parsed.controlSocketPath.trim()
          : undefined,
      socketPath:
        typeof parsed.socketPath === 'string' && parsed.socketPath.trim()
          ? parsed.socketPath.trim()
          : undefined,
      token:
        typeof parsed.token === 'string' && parsed.token.trim() ? parsed.token.trim() : undefined,
    };
  } catch {
    return null;
  }
}

async function queryDaemonMachineId(
  socketPath: string | undefined,
  token: string | undefined
): Promise<string | undefined> {
  if (!socketPath) return undefined;
  try {
    const res = await sendUnixHttp(socketPath, 'GET', '/healthz', token);
    if (res.status < 200 || res.status >= 300) return undefined;
    const parsed = JSON.parse(res.body) as { machineId?: unknown };
    return typeof parsed.machineId === 'string' && parsed.machineId.trim()
      ? parsed.machineId.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function sendUnixHttp(
  socketPath: string,
  method: 'GET' | 'POST',
  route: string,
  token?: string,
  payload?: unknown,
  timeoutMs = 15_000
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const bodyText = payload !== undefined ? JSON.stringify(payload) : undefined;
    const headers: Record<string, string | number> = {
      'x-lody-local-control': '1',
    };
    if (token) headers['x-lody-local-token'] = token;
    if (bodyText !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(bodyText);
    }

    const req = http.request({ socketPath, path: route, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out waiting for Rust daemon on ${route}`));
    });
    req.on('error', reject);
    if (bodyText !== undefined) req.write(bodyText);
    req.end();
  });
}

export async function resolveRustLocalControlTarget(
  requestedWorkspace?: string,
  options: { dataDir?: string } = {}
): Promise<RustLocalControlTarget | null> {
  const dataDir = options.dataDir ?? getLodyDataDir();
  if (!shouldRouteLocalWorkspaceToRustIpc(requestedWorkspace, dataDir)) {
    return null;
  }
  const rustDaemon = await detectRunningRustDaemon({
    dataDir,
    skipTsHostCheck: options.dataDir !== undefined,
  });
  if (!rustDaemon) {
    return null;
  }
  const runMeta = readDaemonRunFile(dataDir);
  const controlSocketPath =
    rustDaemon.kind === 'standalone' ? rustDaemon.controlSocketPath : runMeta?.controlSocketPath;
  if (!controlSocketPath || !(await canConnectSocket(controlSocketPath))) {
    throw new Error(
      "The desktop app's Rust engine (lody-app-server) owns this data directory, but its embedded daemon control socket is not active."
    );
  }
  const token = (rustDaemon.kind === 'standalone' ? rustDaemon.token : runMeta?.token) ?? undefined;
  const machineId = await queryDaemonMachineId(runMeta?.socketPath, token);
  return {
    controlSocketPath,
    token,
    workspaceId: requestedWorkspace?.trim() || 'local',
    machineId,
  };
}

export async function postRustSessionControl(
  target: RustLocalControlTarget,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const res = await sendUnixHttp(
    target.controlSocketPath,
    'POST',
    '/session-control',
    target.token,
    payload
  );
  const firstLine = res.body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    throw new Error(`Empty response from Rust daemon (HTTP ${res.status})`);
  }
  const parsed = JSON.parse(firstLine) as Record<string, unknown>;
  if (parsed.ok === false) {
    throw new Error(
      typeof parsed.error === 'string' && parsed.error
        ? parsed.error
        : `Rust daemon rejected request (HTTP ${res.status})`
    );
  }
  const inner =
    Array.isArray(parsed.responses) && parsed.responses.length > 0
      ? (parsed.responses[0] as Record<string, unknown>)
      : parsed;
  if (inner.success === false && typeof inner.error === 'string') {
    throw new Error(inner.error);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(
      typeof inner.error === 'string' ? inner.error : `Rust daemon error (HTTP ${res.status})`
    );
  }
  return inner;
}

function mapRustListItemToSessionMeta(item: Record<string, unknown>): SessionMeta {
  const execState = typeof item.executionState === 'string' ? item.executionState : 'idle';
  const statusType =
    execState === 'busy'
      ? 'running'
      : execState === 'failed'
        ? 'error'
        : execState === 'waiting_permission'
          ? 'waiting_permission'
          : 'idle';
  const live = item.live as Record<string, unknown> | undefined;
  const agent = item.agent as Record<string, unknown> | undefined;
  return {
    id: String(item.id ?? '') as SessionId,
    userId: typeof item.ownerUserId === 'string' ? item.ownerUserId : '',
    title: typeof item.title === 'string' ? item.title : undefined,
    machineId: String(item.machineId ?? '') as MachineId,
    isArchived: item.archived === true,
    status: {
      type: statusType,
      ...(typeof live?.status === 'string' ? { detail: live.status } : {}),
    } as SessionMeta['status'],
    cliType: (typeof agent?.cliType === 'string'
      ? agent.cliType
      : typeof item.cliType === 'string'
        ? item.cliType
        : 'builtin') as SessionMeta['cliType'],
    agentType: (typeof agent?.agentType === 'string'
      ? agent.agentType
      : typeof item.agentType === 'string'
        ? item.agentType
        : 'codex') as SessionMeta['agentType'],
    agentConfigId:
      typeof agent?.agentConfigId === 'string'
        ? agent.agentConfigId
        : typeof item.agentConfigId === 'string'
          ? item.agentConfigId
          : undefined,
    repoFullName: typeof item.repoFullName === 'string' ? item.repoFullName : undefined,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date(0).toISOString(),
    updatedAt:
      typeof item.lastActivityAt === 'string'
        ? item.lastActivityAt
        : typeof item.createdAt === 'string'
          ? item.createdAt
          : new Date(0).toISOString(),
  } as unknown as SessionMeta;
}

export async function listLocalSessionsViaRustIpc(
  target: RustLocalControlTarget,
  options: {
    archived?: boolean;
    all?: boolean;
    query?: string;
    machineId?: string;
    agentConfigId?: string;
    agentRoleId?: string;
    openedBySessionId?: string;
    limit?: number;
  }
): Promise<{ workspaceId: string; sessions: SessionMeta[] }> {
  const params: Record<string, unknown> = {
    archive: options.archived ? 'archived' : options.all ? 'any' : 'active',
  };
  if (options.query) params.query = options.query;
  if (options.machineId) params.machineId = options.machineId;
  if (options.agentConfigId) params.agentConfigId = options.agentConfigId;
  if (options.agentRoleId) params.agentRoleId = options.agentRoleId;
  if (options.openedBySessionId) params.openedBy = options.openedBySessionId;
  if (typeof options.limit === 'number') params.limit = options.limit;

  const resp = await postRustSessionControl(target, {
    type: 'session/list',
    workspaceId: target.workspaceId,
    params,
  });
  const result = (resp.result ?? {}) as { items?: unknown[] };
  const items = Array.isArray(result.items) ? result.items : [];
  return {
    workspaceId:
      typeof resp.workspaceId === 'string' && resp.workspaceId
        ? resp.workspaceId
        : target.workspaceId,
    sessions: items
      .filter((entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === 'object')
      )
      .map(mapRustListItemToSessionMeta),
  };
}

export async function createLocalSessionViaRustIpc(
  target: RustLocalControlTarget,
  prompt: string,
  options: {
    agent?: string;
    localProject?: string;
    worktree?: boolean;
    branch?: string;
    mode?: string;
    model?: string;
    mcpServerIds?: string[];
    title?: string;
  }
): Promise<{
  ok: true;
  sessionId: SessionId;
  workspaceId: string;
  machineId: MachineId;
  userTurnId: string;
}> {
  const sessionId = `sess_${crypto.randomUUID().replace(/-/g, '')}` as SessionId;
  const userTurnId = `turn_${crypto.randomUUID().replace(/-/g, '')}`;
  const acpSessionConfig: Record<string, unknown> = { prompt };
  if (options.mode) acpSessionConfig.modeId = options.mode;
  if (options.model) acpSessionConfig.modelId = options.model;
  if (options.mcpServerIds) acpSessionConfig.mcpServerIds = options.mcpServerIds;

  const req: Record<string, unknown> = {
    type: 'session/create',
    workspaceId: target.workspaceId,
    sessionId,
    userTurnId,
    acpSessionConfig,
  };
  if (target.machineId) req.machineId = target.machineId;
  if (options.agent) req.agentConfigId = options.agent;
  if (options.title) req.title = options.title;
  if (options.localProject) {
    req.project = {
      type: 'local',
      localProjectId: options.localProject,
      ...(options.worktree ? { worktree: true } : {}),
      ...(options.branch ? { branch: options.branch } : {}),
    };
  }

  await postRustSessionControl(target, req);
  return {
    ok: true,
    sessionId,
    workspaceId: target.workspaceId,
    machineId: (target.machineId ?? '') as MachineId,
    userTurnId,
  };
}

export async function chatLocalSessionViaRustIpc(
  target: RustLocalControlTarget,
  sessionId: SessionId,
  prompt: string,
  options: {
    mode?: string;
    model?: string;
    mcpServerIds?: string[];
    deliveryMode?: string;
  }
): Promise<{
  ok: true;
  sessionId: SessionId;
  workspaceId: string;
  machineId: MachineId;
  userTurnId: string;
  delivery?: string;
}> {
  const userTurnId = `turn_${crypto.randomUUID().replace(/-/g, '')}`;
  const acpSessionConfig: Record<string, unknown> = { prompt };
  if (options.mode) acpSessionConfig.modeId = options.mode;
  if (options.model) acpSessionConfig.modelId = options.model;
  if (options.mcpServerIds) acpSessionConfig.mcpServerIds = options.mcpServerIds;

  const req: Record<string, unknown> = {
    type: 'session/chat',
    workspaceId: target.workspaceId,
    sessionId,
    userTurnId,
    acpSessionConfig,
  };
  if (target.machineId) req.machineId = target.machineId;
  await postRustSessionControl(target, req);

  let delivery: string | undefined;
  if (options.deliveryMode === 'interrupt') {
    const cancelResp = await postRustSessionControl(target, {
      type: 'session/cancel',
      workspaceId: target.workspaceId,
      sessionId,
      pauseInbox: false,
      ...(target.machineId ? { machineId: target.machineId } : {}),
    });
    delivery = cancelResp.applied === true ? 'interrupt_requested' : 'queued';
  }

  return {
    ok: true,
    sessionId,
    workspaceId: target.workspaceId,
    machineId: (target.machineId ?? '') as MachineId,
    userTurnId,
    ...(delivery ? { delivery } : {}),
  };
}

export async function statusLocalSessionViaRustIpc(
  target: RustLocalControlTarget,
  sessionId: SessionId
): Promise<{
  workspace: WorkspaceSummary;
  sessionId: SessionId;
  status: SessionMeta['status'];
  liveStatus: {
    state: 'idle' | 'initializing' | 'running' | 'waiting' | 'unavailable' | 'unknown';
    source: 'machine' | 'none';
    reason?: string;
  };
  machineId: MachineId;
  machineOnline: boolean;
  agent: {
    cliType: SessionMeta['cliType'];
    agentType: SessionMeta['agentType'];
    agentConfigId?: SessionMeta['agentConfigId'];
  };
  archived: boolean;
  activeTurn?: {
    assistantTurnId: string;
    processingUserMsgId?: string;
    latestUserMsgId?: string;
  };
}> {
  const resp = await postRustSessionControl(target, {
    type: 'session/status',
    workspaceId: target.workspaceId,
    sessionId,
  });
  const wsId =
    typeof resp.workspaceId === 'string' && resp.workspaceId
      ? resp.workspaceId
      : target.workspaceId;
  const val = (resp.value ?? {}) as Record<string, unknown>;
  const summary = (val.summary ?? val) as Record<string, unknown>;
  const execution = (val.execution ?? {}) as Record<string, unknown>;
  const live = (summary.live ?? {}) as Record<string, unknown>;
  const rawLive =
    typeof live.status === 'string'
      ? live.status
      : typeof execution.state === 'string'
        ? execution.state
        : 'unknown';
  const liveState =
    rawLive === 'idle' ||
    rawLive === 'initializing' ||
    rawLive === 'running' ||
    rawLive === 'waiting' ||
    rawLive === 'unavailable'
      ? rawLive
      : rawLive === 'busy'
        ? 'running'
        : 'unknown';
  const execState = typeof summary.executionState === 'string' ? summary.executionState : 'idle';
  const statusType = execState === 'busy' ? 'running' : execState === 'failed' ? 'error' : 'idle';
  const agent = (summary.agent ?? {}) as Record<string, unknown>;
  const activeTurnId =
    typeof execution.activeAssistantTurnId === 'string'
      ? execution.activeAssistantTurnId
      : undefined;

  return {
    workspace: {
      id: wsId,
      name: wsId === 'local' ? 'Local Workspace' : wsId,
      slug: wsId,
    } as WorkspaceSummary,
    sessionId,
    status: { type: statusType } as SessionMeta['status'],
    liveStatus: {
      state: liveState,
      source: 'machine',
    },
    machineId: String(summary.machineId ?? target.machineId ?? '') as MachineId,
    machineOnline: true,
    agent: {
      cliType: (typeof agent.cliType === 'string'
        ? agent.cliType
        : 'builtin') as SessionMeta['cliType'],
      agentType: (typeof agent.agentType === 'string'
        ? agent.agentType
        : 'codex') as SessionMeta['agentType'],
      agentConfigId: (typeof agent.agentConfigId === 'string'
        ? agent.agentConfigId
        : undefined) as SessionMeta['agentConfigId'],
    },
    archived: summary.archived === true,
    ...(activeTurnId ? { activeTurn: { assistantTurnId: activeTurnId } } : {}),
  };
}

export async function historyLocalSessionViaRustIpc(
  target: RustLocalControlTarget,
  sessionId: SessionId,
  options: { limit?: number; all?: boolean; reverse?: boolean }
): Promise<{
  workspaceId: string;
  total?: number;
  hasMore: boolean;
  entries: Array<{
    index: number;
    id: string;
    role: 'user' | 'assistant' | 'system';
    timestamp: string;
    text: string;
  }>;
}> {
  const req: Record<string, unknown> = {
    type: 'session/cli-history',
    workspaceId: target.workspaceId,
    sessionId,
  };
  if (!options.all && typeof options.limit === 'number') {
    req.limit = options.limit;
  }
  const resp = await postRustSessionControl(target, req);
  const result = (resp.result ?? {}) as Record<string, unknown>;
  const rawItems = Array.isArray(result.items) ? result.items : [];
  let entries = rawItems
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item, idx) => {
      const rawRole = typeof item.role === 'string' ? item.role : 'assistant';
      const role: 'user' | 'assistant' | 'system' =
        rawRole === 'user' || rawRole === 'assistant' || rawRole === 'system'
          ? rawRole
          : 'assistant';
      const text =
        typeof item.text === 'string'
          ? item.text
          : Array.isArray(item.items)
            ? item.items
                .map((part) =>
                  part &&
                  typeof part === 'object' &&
                  typeof (part as { text?: unknown }).text === 'string'
                    ? (part as { text: string }).text
                    : ''
                )
                .join('')
            : '';
      return {
        index: idx,
        id: String(item.id ?? `entry-${idx}`),
        role,
        timestamp:
          typeof item.timestamp === 'string'
            ? item.timestamp
            : typeof item.createdAt === 'string'
              ? item.createdAt
              : '',
        text,
      };
    });
  if (options.reverse) {
    entries = [...entries].reverse();
  }
  const total = typeof result.total === 'number' ? result.total : undefined;
  const hasMore = result.hasMore === true;
  return {
    workspaceId:
      typeof resp.workspaceId === 'string' && resp.workspaceId
        ? resp.workspaceId
        : target.workspaceId,
    ...(total === undefined ? {} : { total }),
    hasMore,
    entries,
  };
}

export async function cancelLocalSessionViaRustIpc(
  target: RustLocalControlTarget,
  sessionId: SessionId,
  options: { turnId?: string }
): Promise<{
  ok: true;
  sessionId: SessionId;
  response?: Record<string, unknown>;
  expectedTurnId?: string;
}> {
  const resp = await postRustSessionControl(target, {
    type: 'session/cancel',
    workspaceId: target.workspaceId,
    sessionId,
    ...(options.turnId ? { turnId: options.turnId } : {}),
    ...(target.machineId ? { machineId: target.machineId } : {}),
  });
  if (resp.applied === false) {
    return {
      ok: true,
      sessionId,
      ...(options.turnId ? { expectedTurnId: options.turnId } : {}),
    };
  }
  return { ok: true, sessionId, response: resp };
}

export async function archiveLocalSessionViaRustIpc(
  target: RustLocalControlTarget,
  sessionId: SessionId
): Promise<{ ok: true; sessionId: SessionId; archivedChildSessionIds: SessionId[] }> {
  await postRustSessionControl(target, {
    type: 'session/archive',
    workspaceId: target.workspaceId,
    sessionId,
    ...(target.machineId ? { machineId: target.machineId } : {}),
  });
  return { ok: true, sessionId, archivedChildSessionIds: [] };
}
