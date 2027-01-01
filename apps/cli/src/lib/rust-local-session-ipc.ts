import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { isRecord, type MachineId, type SessionId, type SessionMeta } from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { z } from 'zod';
import type {
  SessionChatDelivery,
  SessionChatDeliveryMode,
  SessionTranscriptEntry,
} from '@/commands/session';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { detectRunningRustDaemon } from '@/lib/rust-daemon-detect';
import { getSessionCommandEnvironment } from '@/lib/session-command-environment';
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

function isLocalPlatform(): boolean {
  if (process.env.LODY_PLATFORM?.trim().toLowerCase() === 'local') {
    return true;
  }
  try {
    return getCliPlatformKind() === 'local';
  } catch {
    return false;
  }
}

/**
 * Resolves whether a CLI command targets a local-only workspace (`local` / `lw_*`).
 *
 * Precedence matches `resolveWorkspaceSelectorEnv`:
 *   1. `--workspace`
 *   2. workspace embedded in a session link
 *   3. `LODY_WORKSPACE` / `LODY_WORKSPACE_ID`
 * If any selector is set, routes ONLY when it is `local` or `lw_*`.
 * With no selector set, routes ONLY when the platform is `local`.
 * Never routes when `getSessionCommandEnvironment()` binds a cloud workspace.
 */
export function resolveEffectiveLocalWorkspaceId(
  requestedWorkspace?: string,
  linkWorkspaceId?: string
): string | null {
  const sessionEnv = getSessionCommandEnvironment();
  if (sessionEnv && !isLocalOnlyWorkspaceId(sessionEnv.workspace.id)) {
    return null;
  }

  const explicit =
    requestedWorkspace?.trim() ||
    linkWorkspaceId?.trim() ||
    process.env.LODY_WORKSPACE?.trim() ||
    process.env.LODY_WORKSPACE_ID?.trim();
  if (explicit) {
    return isLocalOnlyWorkspaceId(explicit) ? explicit : null;
  }

  return isLocalPlatform() ? 'local' : null;
}

export function shouldRouteLocalWorkspaceToRustIpc(
  requestedWorkspace?: string,
  linkWorkspaceId?: string
): boolean {
  return resolveEffectiveLocalWorkspaceId(requestedWorkspace, linkWorkspaceId) !== null;
}

/**
 * Shared guard so no CLI option is silently dropped on the Rust local IPC path.
 */
export function assertSupportedLocalIpcOptions(
  commandName: string,
  unsupported: ReadonlyArray<readonly [flag: string, present: boolean]>
): void {
  const used = unsupported.filter(([, present]) => present).map(([flag]) => flag);
  if (used.length > 0) {
    throw new Error(
      `Local workspace is owned by a running Rust daemon; ${used.join(', ')} ${used.length === 1 ? 'is' : 'are'} not supported on the local IPC path for \`lody ${commandName}\`. Use the Rust \`lody\` binary or the desktop app instead.`
    );
  }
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
  options: { dataDir?: string; linkWorkspaceId?: string } = {}
): Promise<RustLocalControlTarget | null> {
  const workspaceId = resolveEffectiveLocalWorkspaceId(requestedWorkspace, options.linkWorkspaceId);
  if (!workspaceId) {
    return null;
  }
  const dataDir = options.dataDir ?? getLodyDataDir();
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
    workspaceId,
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

async function resolveLocalProjectIdViaRustIpc(
  target: RustLocalControlTarget,
  selector: string
): Promise<string> {
  try {
    const res = await sendUnixHttp(
      target.controlSocketPath,
      'POST',
      '/project-control',
      target.token,
      {
        type: 'local-project/list',
        workspaceId: target.workspaceId,
        ...(target.machineId ? { machineId: target.machineId } : {}),
      }
    );
    if (res.status < 200 || res.status >= 300) return selector;
    const parsed = JSON.parse(res.body) as {
      result?: {
        workspaces?: Array<{
          projects?: Array<{ localProjectId?: string; name?: string; rootPath?: string }>;
        }>;
      };
    };
    const resolvedPath = path.resolve(selector);
    for (const ws of parsed.result?.workspaces ?? []) {
      for (const proj of ws.projects ?? []) {
        if (!proj.localProjectId) continue;
        if (
          proj.localProjectId === selector ||
          proj.name === selector ||
          proj.rootPath === selector ||
          (proj.rootPath && path.resolve(proj.rootPath) === resolvedPath)
        ) {
          return proj.localProjectId;
        }
      }
    }
  } catch {
    // Fall back to passing the selector through if project lookup is unavailable.
  }
  return selector;
}

async function resolveAgentConfigViaRustIpc(
  target: RustLocalControlTarget,
  selector: string
): Promise<{ agentConfigId: string; cliType?: string; agentType?: string }> {
  try {
    const res = await sendUnixHttp(target.controlSocketPath, 'POST', '/machine-rpc', target.token, {
      method: 'machine/agent-config',
      workspaceId: target.workspaceId,
      ...(target.machineId ? { machineId: target.machineId } : {}),
      params: { action: 'list' },
    });
    if (res.status >= 200 && res.status < 300) {
      const parsed = JSON.parse(res.body) as {
        result?: {
          configs?: Array<{
            id?: string;
            name?: string;
            cliType?: string;
            agentType?: string;
          }>;
        };
      };
      const configs = parsed.result?.configs ?? [];
      const exactId = configs.find((c) => c.id === selector);
      const match = exactId ?? configs.find((c) => c.name === selector);
      if (match?.id) {
        return {
          agentConfigId: match.id,
          cliType: match.cliType,
          agentType: match.agentType,
        };
      }
    }
  } catch {
    // Fall back to passing selector as agentConfigId.
  }
  return { agentConfigId: selector };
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
    agentConfig?: string;
    localProject?: string;
    worktree?: boolean;
    branch?: string;
    newBranch?: string;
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

  if (options.agentConfig) {
    const resolved = await resolveAgentConfigViaRustIpc(target, options.agentConfig);
    acpSessionConfig.agentConfigId = resolved.agentConfigId;
    if (resolved.cliType) acpSessionConfig.cliType = resolved.cliType;
    if (resolved.agentType) acpSessionConfig.agentType = resolved.agentType;
  } else if (options.agent) {
    acpSessionConfig.cliType = options.agent;
  }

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
  if (options.title) req.title = options.title;

  const localProjectId = options.localProject
    ? await resolveLocalProjectIdViaRustIpc(target, options.localProject)
    : undefined;
  if (localProjectId || options.branch || options.newBranch || options.worktree) {
    const project: Record<string, unknown> = {};
    if (localProjectId) project.localProjectId = localProjectId;
    if (options.branch) project.branch = options.branch;
    if (options.newBranch) project.newBranch = options.newBranch;
    if (options.worktree) project.useWorktree = true;
    req.project = project;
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

// The alias "local" does not identify the workspace that owns an existing
// session. Older daemons only search attached workspaces when workspaceId is
// absent. Check their answer before allowing any mutation.
async function resolveLocalSessionStatus(target: RustLocalControlTarget, sessionId: SessionId) {
  const resp = await postRustSessionControl(target, {
    type: 'session/status',
    ...(target.workspaceId === 'local' ? { localOnly: true } : { workspaceId: target.workspaceId }),
    sessionId,
  });
  const workspaceId = typeof resp.workspaceId === 'string' ? resp.workspaceId.trim() : '';
  const { value } = resp;
  if (
    resp.sessionId !== sessionId ||
    !isRecord(value) ||
    Array.isArray(value) ||
    !isLocalOnlyWorkspaceId(workspaceId) ||
    (target.workspaceId !== 'local' && workspaceId !== target.workspaceId)
  ) {
    throw new Error('Rust daemon could not confirm the local workspace for this session.');
  }
  const summary = isRecord(value.summary) ? value.summary : value;
  if (summary.id !== undefined && summary.id !== sessionId) {
    throw new Error('Rust daemon returned a different session for this selector.');
  }
  const execution = isRecord(value.execution) ? value.execution : {};
  // Older daemons used a different name for the active assistant. Always bind
  // the cancellation target to this same snapshot, before admitting the input.
  const activeTurnId = [execution.activeTurnId, execution.activeAssistantTurnId, value.activeTurnId]
    .find((id): id is string => typeof id === 'string' && id.trim() !== '')
    ?.trim();
  const executionState =
    execution.executionState ?? value.executionState ?? summary.executionState ?? value.state;
  return { workspaceId, summary, execution, activeTurnId, executionState };
}

async function existingLocalWorkspaceId(target: RustLocalControlTarget, sessionId: SessionId) {
  return target.workspaceId === 'local'
    ? (await resolveLocalSessionStatus(target, sessionId)).workspaceId
    : target.workspaceId;
}

type RustChatDelivery = Exclude<SessionChatDelivery, 'steered'>;

export async function chatLocalSessionViaRustIpc(
  target: RustLocalControlTarget,
  sessionId: SessionId,
  prompt: string,
  options: {
    mode?: string;
    model?: string;
    mcpServerIds?: string[];
    deliveryMode?: SessionChatDeliveryMode;
  }
): Promise<{
  ok: true;
  sessionId: SessionId;
  workspaceId: string;
  machineId: MachineId;
  userTurnId: string;
  delivery: RustChatDelivery;
}> {
  if (options.deliveryMode === 'steer') {
    throw new Error(
      'Local workspace is owned by a running Rust daemon; --delivery-mode steer is not supported on the local IPC path. Use queue or interrupt, or use the desktop app.'
    );
  }

  const userTurnId = `turn_${crypto.randomUUID().replace(/-/g, '')}`;
  const { workspaceId, activeTurnId, executionState } = await resolveLocalSessionStatus(
    target,
    sessionId
  );
  const session = { workspaceId, sessionId, machineId: target.machineId };
  const ack = await postRustSessionControl(target, {
    ...session,
    type: 'session/chat',
    userTurnId,
    acpSessionConfig: {
      prompt,
      modeId: options.mode,
      modelId: options.model,
      mcpServerIds: options.mcpServerIds,
    },
  });
  if (
    ack.sessionId !== sessionId ||
    ack.userTurnId !== userTurnId ||
    (ack.workspaceId !== undefined && ack.workspaceId !== workspaceId) ||
    ack.success === false
  ) {
    throw new Error('Session chat admission unconfirmed');
  }

  let delivery: RustChatDelivery =
    activeTurnId || executionState === 'busy' ? 'queued' : 'dispatched';
  if (options.deliveryMode === 'interrupt' && activeTurnId) {
    // Admission is durable. If cancellation is unconfirmed, keep the queued
    // receipt so the caller never retries an already accepted turn.
    const reply = await postRustSessionControl(target, {
      ...session,
      type: 'session/cancel',
      turnId: activeTurnId,
      pauseInbox: false,
    }).catch(() => undefined);
    if (reply?.sessionId === sessionId && reply.success === true && reply.applied === true) {
      delivery = 'interrupt_requested';
    }
  }
  return {
    ok: true,
    sessionId,
    workspaceId,
    machineId: (target.machineId ?? '') as MachineId,
    userTurnId,
    delivery,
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
  const {
    workspaceId: wsId,
    summary,
    execution,
    activeTurnId,
    executionState,
  } = await resolveLocalSessionStatus(target, sessionId);
  const live = isRecord(summary.live) ? summary.live : {};
  const rawLive = live.status ?? execution.liveStatus ?? execution.state ?? executionState;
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
  const statusType =
    executionState === 'busy' ? 'running' : executionState === 'failed' ? 'error' : 'idle';
  const agent = isRecord(summary.agent) ? summary.agent : {};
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

const CliHistoryPage = z.object({
  sessionId: z.string().optional(),
  total: z.number().int().nonnegative().optional(),
  hasMore: z.boolean().optional(),
  nextCursor: z
    .string()
    .refine((value) => value.trim().length > 0)
    .nullish(),
  items: z.array(
    z.object({
      index: z.number().int().nonnegative().optional(),
      id: z.string(),
      role: z.enum(['user', 'assistant', 'system']),
      timestamp: z.string().optional(),
      createdAt: z.string().optional(),
      text: z.string().optional(),
      truncated: z.boolean().optional(),
      omittedBytes: z.number().int().nonnegative().optional(),
      items: z.array(z.object({ text: z.string().optional() })).optional(),
    })
  ),
});

export async function historyLocalSessionViaRustIpc(
  target: RustLocalControlTarget,
  sessionId: SessionId,
  options: { limit?: number; all?: boolean; reverse?: boolean; cursor?: string }
): Promise<{
  workspaceId: string;
  total?: number;
  hasMore: boolean;
  nextCursor?: string;
  entries: SessionTranscriptEntry[];
}> {
  if (options.all && (options.limit !== undefined || options.cursor !== undefined)) {
    throw new Error('--all cannot be combined with a limit or cursor.');
  }
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit <= 0)) {
    throw new Error('--limit must be a positive integer.');
  }
  const { cursor } = options;
  if (cursor !== undefined && !cursor.trim()) {
    throw new Error('Empty history cursor.');
  }
  const requestedLimit = options.all ? undefined : (options.limit ?? 50);
  const workspaceId = await existingLocalWorkspaceId(target, sessionId);
  const resp = await postRustSessionControl(target, {
    type: 'session/cli-history',
    workspaceId,
    sessionId,
    // Older daemons fall back to MCP's ten entries when limit is absent.
    ...(options.all ? { all: true } : { limit: requestedLimit, ...(cursor ? { cursor } : {}) }),
  });
  if (resp.workspaceId !== workspaceId) {
    throw new Error('Rust daemon returned an invalid session history response.');
  }
  const parsed = CliHistoryPage.safeParse(resp.result);
  if (
    !parsed.success ||
    (parsed.data.sessionId !== undefined && parsed.data.sessionId !== sessionId)
  ) {
    throw new Error('Invalid transcript page from the Rust daemon.');
  }
  const { total, nextCursor, items, hasMore: more } = parsed.data;
  // The original daemon returned only a backward cursor and ignored --all.
  const hasMore =
    more === true || !!nextCursor || (!cursor && total !== undefined && total > items.length);
  if (cursor && more === undefined) {
    throw new Error('Update the Rust daemon to continue a transcript from a cursor.');
  }
  const hasPartialItem = items.some(
    (entry) => entry.truncated || (entry.omittedBytes !== undefined && entry.omittedBytes > 0)
  );
  if (
    hasPartialItem ||
    (hasMore && (requestedLimit === undefined || items.length < requestedLimit))
  ) {
    throw new Error(
      'The Rust daemon returned a partial transcript. Update and restart it to read complete history.'
    );
  }
  const entries = items.map((item, idx) => ({
    index: item.index ?? idx,
    id: item.id,
    role: item.role,
    timestamp: item.timestamp ?? item.createdAt ?? '',
    text: item.text ?? item.items?.map((part) => part.text ?? '').join('') ?? '',
  }));
  if (options.reverse) entries.reverse();
  return {
    workspaceId,
    ...(total === undefined ? {} : { total }),
    hasMore,
    ...(nextCursor ? { nextCursor } : {}),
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
    workspaceId: await existingLocalWorkspaceId(target, sessionId),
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
  const resp = await postRustSessionControl(target, {
    type: 'session/archive',
    workspaceId: await existingLocalWorkspaceId(target, sessionId),
    sessionId,
    ...(target.machineId ? { machineId: target.machineId } : {}),
  });
  const archivedChildSessionIds = Array.isArray(resp.archivedChildSessionIds)
    ? resp.archivedChildSessionIds.filter((id): id is SessionId => typeof id === 'string')
    : [];
  return { ok: true, sessionId, archivedChildSessionIds };
}
