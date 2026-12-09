import type { ChildProcess } from 'child_process';
import path from 'path';
import * as fs from 'fs/promises';
import {
  ACP_V1_PROTOCOL_VERSION,
  ndJsonStream,
  type AcpWireSessionId,
  type InitializeResponse,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionInfo,
  type SessionNotification,
  type Stream,
  type V2InitializeResponse,
  type V2RequestPermissionResponse,
  type V2UpdateSessionNotification,
} from '@/agent/drivers/protocol-driver';
import {
  negotiateWireDriverOnStream,
  type NegotiatedWireHandshake,
} from '@/agent/drivers/negotiate-connection';
import type { V1WireConnection } from '@/agent/drivers/v1/v1-driver';
import type { V2WireConnection } from '@/agent/drivers/v2/v2-driver';
import {
  applyDomainEventToEntityStore,
  asAgentWireSessionId,
  createAcpEntityStore,
  resolveEntitySessionScope,
} from '@lody/shared/agent-domain';
import { asKnownV2, mapV2SessionNotification } from '@/agent/drivers/v2/v2-event-mapper';
import {
  projectEntityTransitionsToLegacyNotifications,
  toLegacyConfigOptions,
} from '@/agent/drivers/v2/v2-legacy-compat';
import { parseLodyExtensionCapabilities } from '@/agent/drivers/extensions/lody-extensions';

import {
  daemonProtocolVersionCache,
  spawnAcpProcess,
  prepareAcpProcessEnvironmentLegacy,
  terminateAcpProcessTree,
} from '@/agent/acp-runner';
import { withAcpSessionStartSlot } from '@/agent/acp-session-start-gate';
import { withLodyNpmCacheForNpx } from '@/agent/npx-cache';
import { appendStderrTail, createAcpStartupMonitor } from '@/agent/acp-startup-monitor';
import { getLoginShellEnvLegacy } from '@/agent/login-shell-env';
import {
  mergeACPProcessEnv,
  mergeLoginShellEnv,
  resolveACPProcessLaunchAsync,
  withDefaultAcpPathEntries,
  type ResolveACPSettingInput,
  type ResolvedACPProcessLaunch,
} from '@/agent/setting';
import { createStdinWritableStream, createStdoutReadableStream } from '@/utils/stream';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import {
  type AcpSessionNotification,
  parseSessionNotification,
  type ACPSessionId,
  getLocalProjectHistoryProviderKey,
  type LocalProjectHistoryProvider,
  type SessionAcpRuntimeConfigPatch,
} from '@lody/shared';
import { getAcpRuntimeConfigPatchFromOptions } from '@/lib/acp/runtime-config';
import { LODY_EXTENSION_METHODS } from 'acp-extension-core';

const ACP_OPERATION_TIMEOUT_MS = 120_000;
const ACP_PROCESS_EXIT_TIMEOUT_MS = 3_000;
export const MAX_LOCAL_PROJECT_HISTORY_CATALOG_SESSIONS = 100;

async function terminateHistoryAcpProcess(
  child: ChildProcess,
  logger: Logger,
  provider: HistoryProviderLaunch
): Promise<void> {
  const label = `${getProviderLabel(provider)}-history-sync`;
  try {
    await terminateAcpProcessTree(child, {
      logger,
      sessionLabel: label,
      exitTimeoutMs: ACP_PROCESS_EXIT_TIMEOUT_MS,
    });
  } catch (error) {
    // The history agent is never reused; a survivor is a leak to surface, not
    // a reason to fail the history read that already completed.
    logger.warn(
      `[${label}] ACP history process could not be terminated: ${formatErrorMessage(error)}`
    );
  }
}

async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timeout: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`${label} timed out after ${ACP_OPERATION_TIMEOUT_MS}ms`)),
          ACP_OPERATION_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

class AcpReplayCollectorClient {
  readonly notifications: AcpSessionNotification[] = [];
  private readonly entityStore = createAcpEntityStore();
  private rootSessionId: string | null = null;
  private replayCompleted = false;
  private replayCompleteWaiters: Array<() => void> = [];

  async requestPermission(): Promise<RequestPermissionResponse> {
    return { outcome: { outcome: 'cancelled' } };
  }

  async v2RequestPermission(): Promise<V2RequestPermissionResponse> {
    return { outcome: { outcome: 'cancelled' } };
  }

  async sessionUpdate(params: SessionNotification): Promise<void> {
    this.notifications.push(parseSessionNotification(params));
  }

  async v2SessionUpdate(params: V2UpdateSessionNotification): Promise<void> {
    if (this.rootSessionId === null) {
      this.rootSessionId = params.sessionId;
    }
    const known = asKnownV2(params.update);
    if (known.sessionUpdate === 'replay_complete') {
      this.replayCompleted = true;
      for (const resolve of this.replayCompleteWaiters.splice(0)) {
        resolve();
      }
      return;
    }
    const domainEvents = mapV2SessionNotification(params, (wireSessionId) =>
      resolveEntitySessionScope(this.entityStore, asAgentWireSessionId(wireSessionId))
    );
    const transitions = domainEvents.map((ev) =>
      applyDomainEventToEntityStore(this.entityStore, ev)
    );
    const projected = projectEntityTransitionsToLegacyNotifications(
      transitions,
      this.rootSessionId
    );
    for (const notification of projected) {
      this.notifications.push(parseSessionNotification(notification));
    }
  }

  waitForV2ReplayComplete(timeoutMs = 250): Promise<void> {
    if (this.replayCompleted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.replayCompleteWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

type HistoryAcpConnection = {
  agentProcess: ChildProcess;
  handshake: NegotiatedWireHandshake;
  collector: AcpReplayCollectorClient;
};

function getProviderLabel(provider: LocalProjectHistoryProvider): string {
  return getLocalProjectHistoryProviderKey(provider);
}

type ResolvedHistoryACPProcessLaunch = Omit<ResolvedACPProcessLaunch, 'env'> & {
  env: NodeJS.ProcessEnv;
};

export type HistoryProviderLaunch = LocalProjectHistoryProvider &
  Pick<
    ResolveACPSettingInput,
    'agentConfigId' | 'customAcp' | 'runtimeOverrides' | 'magpieGatewayUrl' | 'env'
  > & {
    codexProfile?: ResolvedCodexProfile;
    agentProfile?: ResolvedAgentProfile;
  };

export async function resolveHistoryACPProcessLaunch(args: {
  provider: HistoryProviderLaunch;
  env?: NodeJS.ProcessEnv;
}): Promise<ResolvedHistoryACPProcessLaunch> {
  const launch = await resolveACPProcessLaunchAsync(args.provider);
  return {
    ...launch,
    env: mergeACPProcessEnv(launch, args.env ?? process.env),
  };
}

async function createHistoryAcpConnection(args: {
  provider: HistoryProviderLaunch;
  workdir: string;
  logger: Logger;
}): Promise<HistoryAcpConnection> {
  const launch = await resolveHistoryACPProcessLaunch({
    provider: args.provider,
    env: { ...process.env, ...args.provider.env },
  });
  // Same ENOENT trap as startLocalAcpAgent: a GUI/daemon launch inherits a
  // minimal PATH, so overlay the login-shell env (+ default fallback dirs) before
  // spawning the history-sync agent binary.
  const loginShellEnv = await getLoginShellEnvLegacy();
  const preparedEnv = await prepareAcpProcessEnvironmentLegacy(
    launch,
    withDefaultAcpPathEntries(
      mergeLoginShellEnv(launch.env, loginShellEnv),
      args.provider.agentType
    ),
    { logger: args.logger, cwd: args.workdir }
  );
  const env = withLodyNpmCacheForNpx(launch.command, preparedEnv);
  return await withAcpSessionStartSlot(
    {
      label: `${getProviderLabel(args.provider)}-history-sync`,
      logger: args.logger,
    },
    async () => {
      const profile = args.provider.codexProfile;
      const agentProfile = args.provider.agentProfile;
      const releaseProfile =
        profile?.profile.mode === 'chatgpt'
          ? await registerCodexProfileProcess(profile)
          : undefined;
      const releaseAgentProfile = agentProfile
        ? await registerAgentProfileProcess(agentProfile, { directNative: true })
        : undefined;
      let closeBroker: (() => Promise<void>) | undefined;
      const release = async () => {
        await closeBroker?.();
        await releaseProfile?.();
        await releaseAgentProfile?.();
      };
      let agentProcess: ChildProcess;
      try {
        let spawnEnv = env;
        let spawnArgs = launch.args;
        if (profile) {
          const prepared = await codexProfileSpawnEnvironment({ profile }, env);
          spawnEnv = prepared.env;
          closeBroker = prepared.close;
        } else if (agentProfile) {
          const prepared = await agentProfileSpawnEnvironment({ profile: agentProfile }, env);
          spawnEnv = prepared.env;
          spawnArgs = [...launch.args, ...prepared.extraArgs];
        }
        if (releaseProfile) spawnEnv.LODY_CODEX_PROCESS_TOKEN = releaseProfile.token;
        agentProcess = spawnAcpProcess({
          cliType: args.provider.cliType,
          agentType: args.provider.agentType,
          workdir: args.workdir,
          env: spawnEnv,
          command: launch.command,
          args: spawnArgs,
        });
        releaseAgentProfile?.recordNativePid(agentProcess.pid);
      } catch (error) {
        await releaseProfile?.abandonBeforeSpawn();
        await releaseAgentProfile?.abandonBeforeSpawn();
        await release();
        throw error;
      }
      agentProcess.once('exit', () => {
        void release().catch(() => {});
      });
      agentProcess.once('error', () => {
        if (agentProcess.pid === undefined) {
          void releaseProfile?.abandonBeforeSpawn().catch(() => {});
          void releaseAgentProfile?.abandonBeforeSpawn().catch(() => {});
        }
        void release().catch(() => {});
      });

      let stderrTail = '';
      agentProcess.stderr?.setEncoding('utf8');
      agentProcess.stderr?.on('data', (chunk: string) => {
        if (!chunk) return;
        stderrTail = appendStderrTail(stderrTail, chunk);
        args.logger.debug(
          `[${getProviderLabel(args.provider)}-history-sync] ACP stderr: ${chunk.slice(0, 1200)}`
        );
      });

      if (!agentProcess.stdout || !agentProcess.stdin) {
        await terminateHistoryAcpProcess(agentProcess, args.logger, args.provider);
        throw new Error(
          `${getProviderLabel(args.provider)} ACP process did not expose stdio streams`
        );
      }

      const output = createStdoutReadableStream(agentProcess.stdout);
      const input = createStdinWritableStream(agentProcess.stdin);
      const stream: Stream = ndJsonStream(input, output);
      const collector = new AcpReplayCollectorClient();
      const monitor = createAcpStartupMonitor(
        {
          onExit: (listener) => {
            agentProcess.on('exit', listener);
            return () => agentProcess.off('exit', listener);
          },
          onError: (listener) => {
            agentProcess.on('error', listener);
            return () => agentProcess.off('error', listener);
          },
        },
        {
          sessionId: 'history-sync',
          command: launch.command,
          args: launch.args,
          getStderrTail: () => stderrTail,
        }
      );

      try {
        const handshake = await withTimeout(
          Promise.race([
            monitor.abortPromise,
            negotiateWireDriverOnStream({
              target: stream,
              v2InitRequest: {
                protocolVersion: 2,
                info: { name: 'lody-history-sync', title: 'Lody', version: '2.0.0' },
                capabilities: {},
              },
              v1InitRequest: {
                protocolVersion: ACP_V1_PROTOCOL_VERSION,
                clientCapabilities: {
                  terminal: false,
                  fs: {
                    readTextFile: false,
                    writeTextFile: false,
                  },
                },
              },
              v2Callbacks: {
                sessionUpdate: (params) => collector.v2SessionUpdate(params),
                requestPermission: () => collector.v2RequestPermission(),
              },
              v1Callbacks: {
                sessionUpdate: (params) => collector.sessionUpdate(params),
                requestPermission: () => collector.requestPermission(),
              },
              ...(launch.capabilitySourceVersion
                ? {
                    versionCache: daemonProtocolVersionCache,
                    cacheKey: {
                      agentIdentityKey: `${args.provider.cliType}:${args.provider.agentType}`,
                      versionKey: launch.capabilitySourceVersion,
                    },
                  }
                : {}),
            }),
          ]),
          `${getProviderLabel(args.provider)} ACP initialize`
        );
        return { agentProcess, handshake, collector };
      } catch (error) {
        await terminateHistoryAcpProcess(agentProcess, args.logger, args.provider);
        throw monitor.resolveError(error);
      } finally {
        monitor.dispose();
      }
    }
  );
}

async function resolveCatalogQueryPaths(rootPath: string): Promise<string[]> {
  const resolved = path.resolve(rootPath);
  let real: string | null = null;
  try {
    real = await fs.realpath(resolved);
  } catch {
    real = null;
  }

  const paths = [resolved];
  if (real && real !== resolved) {
    paths.push(real);
  }
  return paths;
}

export type HistorySessionCatalogResult = {
  sessions: SessionInfo[];
  queryPaths: string[];
};

export type HistorySessionCatalogPage = {
  sessions: SessionInfo[];
  nextCursor?: string | null;
};

type HistoryReplayConnection = Pick<V1WireConnection, 'loadSession' | 'request'>;
type HistoryReplayV2Connection = Pick<
  V2WireConnection,
  'resumeSession' | 'closeSession' | 'request'
>;

function extractLodyHistoryMethodFromMeta(meta: unknown): string | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const caps = parseLodyExtensionCapabilities(meta as Record<string, unknown>);
  return caps.sessionHistory?.version === 1 ? LODY_EXTENSION_METHODS.sessionHistoryRead : null;
}

function getLodyReadSessionHistoryMethod(initResponse: InitializeResponse): string | null {
  return extractLodyHistoryMethodFromMeta(initResponse.agentCapabilities?._meta);
}

export async function requestHistorySessionReplayV2(args: {
  provider: LocalProjectHistoryProvider;
  acpSessionId: ACPSessionId;
  cwd: string;
  connection: HistoryReplayV2Connection;
  initResponse: V2InitializeResponse;
  waitForReplayComplete?: () => Promise<void>;
}): Promise<SessionAcpRuntimeConfigPatch | undefined> {
  const method = extractLodyHistoryMethodFromMeta(args.initResponse.capabilities?._meta);
  if (method) {
    await withTimeout(
      args.connection.request(method, {
        sessionId: args.acpSessionId,
      }),
      `${getProviderLabel(args.provider)} ACP V2 session history read (${args.acpSessionId})`
    );
    return undefined;
  }

  if (!args.initResponse.capabilities?.session) {
    throw new Error(
      `${getProviderLabel(args.provider)} ACP V2 agent does not advertise capabilities.session`
    );
  }
  const response = await withTimeout(
    args.connection.resumeSession({
      sessionId: args.acpSessionId,
      cwd: args.cwd,
      mcpServers: [],
      replayFrom: { type: 'start' },
    }),
    `${getProviderLabel(args.provider)} ACP V2 resumeSession (${args.acpSessionId})`
  );
  if (args.waitForReplayComplete) {
    await args.waitForReplayComplete();
  }
  await args.connection.closeSession({ sessionId: args.acpSessionId }).catch(() => {});
  const legacyOptions = toLegacyConfigOptions(
    response.configOptions ?? []
  ) as unknown as SessionConfigOption[];
  return getAcpRuntimeConfigPatchFromOptions(args.acpSessionId, legacyOptions);
}

export async function requestHistorySessionReplay(args: {
  provider: LocalProjectHistoryProvider;
  acpSessionId: ACPSessionId;
  cwd: string;
  connection: HistoryReplayConnection;
  initResponse: InitializeResponse;
}): Promise<SessionAcpRuntimeConfigPatch | undefined> {
  const method = getLodyReadSessionHistoryMethod(args.initResponse);
  if (
    method ||
    (args.provider.cliType === 'builtin' && ['codex', 'deepseek'].includes(args.provider.agentType))
  ) {
    if (!method) {
      throw new Error(
        `${getProviderLabel(args.provider)} ACP agent does not advertise ` +
          'agentCapabilities._meta.lody.sessionHistory version 1'
      );
    }
    await withTimeout(
      args.connection.request(method, {
        sessionId: args.acpSessionId as unknown as AcpWireSessionId,
      }),
      `${getProviderLabel(args.provider)} ACP session history read (${args.acpSessionId})`
    );
    return undefined;
  }

  if (!args.initResponse.agentCapabilities?.loadSession) {
    throw new Error(`${getProviderLabel(args.provider)} ACP agent does not advertise loadSession`);
  }
  const response = await withTimeout(
    args.connection.loadSession({
      sessionId: args.acpSessionId as unknown as AcpWireSessionId,
      cwd: args.cwd,
      mcpServers: [],
    }),
    `${getProviderLabel(args.provider)} ACP loadSession (${args.acpSessionId})`
  );
  return getAcpRuntimeConfigPatchFromOptions(args.acpSessionId, response.configOptions ?? []);
}

export async function listPaginatedHistorySessions(
  cwd: string,
  listPage: (params: { cwd: string; cursor?: string | null }) => Promise<HistorySessionCatalogPage>,
  options: {
    maxSessions?: number;
    requiredSessionIds?: ReadonlySet<string>;
  } = {}
): Promise<SessionInfo[]> {
  const sessions: SessionInfo[] = [];
  const maxSessions = options.maxSessions ?? Number.POSITIVE_INFINITY;
  const requiredSessionIds = options.requiredSessionIds ?? new Set<string>();
  const foundRequiredSessionIds = new Set<string>();
  let cursor: string | null | undefined;
  while (sessions.length < maxSessions || foundRequiredSessionIds.size < requiredSessionIds.size) {
    const response = await listPage({ cwd, cursor });
    sessions.push(...response.sessions);
    for (const session of response.sessions) {
      if (requiredSessionIds.has(session.sessionId)) {
        foundRequiredSessionIds.add(session.sessionId);
      }
    }
    cursor = response.nextCursor;
    if (!cursor) break;
  }
  if (!Number.isFinite(maxSessions)) {
    return sessions;
  }
  return sessions.filter(
    (session, index) => index < maxSessions || requiredSessionIds.has(session.sessionId)
  );
}

export function dedupeHistorySessionsById(sessions: SessionInfo[]): SessionInfo[] {
  const bySessionId = new Map<string, SessionInfo>();
  for (const session of sessions) {
    bySessionId.set(session.sessionId, session);
  }
  return [...bySessionId.values()];
}

export async function listHistorySessionsForLocalProject(args: {
  provider: HistoryProviderLaunch;
  rootPath: string;
  logger: Logger;
  requiredSessionIds?: readonly string[];
}): Promise<HistorySessionCatalogResult> {
  const queryPaths = await resolveCatalogQueryPaths(args.rootPath);
  const bySessionId = new Map<string, SessionInfo>();
  const maxSessionsPerPath =
    args.provider.cliType === 'builtin' && args.provider.agentType === 'codex'
      ? MAX_LOCAL_PROJECT_HISTORY_CATALOG_SESSIONS
      : undefined;
  const requiredSessionIds = new Set(args.requiredSessionIds);

  for (const cwd of queryPaths) {
    const { agentProcess, handshake } = await createHistoryAcpConnection({
      provider: args.provider,
      workdir: cwd,
      logger: args.logger,
    });
    try {
      if (handshake.protocolVersion === 2) {
        if (!handshake.initResponse.capabilities?.session) {
          throw new Error(
            `${getProviderLabel(args.provider)} ACP V2 agent does not advertise capabilities.session`
          );
        }
        const v2Conn = handshake.connection;
        const hasArchiveFilter = handshake.initResponse.capabilities.session.archive != null;
        const sessions = await listPaginatedHistorySessions(
          cwd,
          async ({ cursor }) => {
            const res = await withTimeout(
              v2Conn.listSessions({
                cwd,
                ...(cursor ? { cursor } : {}),
                ...(hasArchiveFilter ? { archived: 'exclude' } : {}),
              }),
              `${getProviderLabel(args.provider)} ACP V2 listSessions (${cwd})`
            );
            return {
              sessions: res.sessions.map(
                (item) =>
                  ({
                    sessionId: item.sessionId,
                    cwd: item.cwd,
                    ...(item.title != null ? { title: item.title } : {}),
                    ...(item.updatedAt != null ? { updatedAt: item.updatedAt } : {}),
                    ...(item._meta ? { _meta: item._meta } : {}),
                  }) as SessionInfo
              ),
              nextCursor: res.nextCursor ?? null,
            };
          },
          { maxSessions: maxSessionsPerPath, requiredSessionIds }
        );
        for (const session of sessions) {
          bySessionId.set(session.sessionId, session);
        }
      } else {
        if (!handshake.initResponse.agentCapabilities?.sessionCapabilities?.list) {
          throw new Error(
            `${getProviderLabel(args.provider)} ACP agent does not advertise sessionCapabilities.list`
          );
        }
        const v1Conn = handshake.connection;
        const sessions = await listPaginatedHistorySessions(
          cwd,
          async ({ cursor }) =>
            withTimeout(
              v1Conn.listSessions({ cwd, cursor }),
              `${getProviderLabel(args.provider)} ACP listSessions (${cwd})`
            ),
          { maxSessions: maxSessionsPerPath, requiredSessionIds }
        );
        for (const session of sessions) {
          bySessionId.set(session.sessionId, session);
        }
      }
    } finally {
      handshake.connection.close();
      await terminateHistoryAcpProcess(agentProcess, args.logger, args.provider);
    }
  }

  return {
    sessions: [...bySessionId.values()],
    queryPaths,
  };
}

export async function loadHistorySessionReplay(args: {
  provider: HistoryProviderLaunch;
  rootPath: string;
  acpSessionId: ACPSessionId;
  logger: Logger;
}): Promise<{
  notifications: AcpSessionNotification[];
  runtimeConfig?: SessionAcpRuntimeConfigPatch;
}> {
  const cwd = path.resolve(args.rootPath);
  const { agentProcess, handshake, collector } = await createHistoryAcpConnection({
    provider: args.provider,
    workdir: cwd,
    logger: args.logger,
  });

  try {
    const runtimeConfig =
      handshake.protocolVersion === 2
        ? await requestHistorySessionReplayV2({
            provider: args.provider,
            acpSessionId: args.acpSessionId,
            cwd,
            connection: handshake.connection,
            initResponse: handshake.initResponse,
            waitForReplayComplete: () => collector.waitForV2ReplayComplete(),
          })
        : await requestHistorySessionReplay({
            provider: args.provider,
            acpSessionId: args.acpSessionId,
            cwd,
            connection: handshake.connection,
            initResponse: handshake.initResponse,
          });
    return { notifications: collector.notifications, runtimeConfig };
  } catch (error) {
    const message = `Failed to load ${getProviderLabel(args.provider)} session ${
      args.acpSessionId
    }: ${formatErrorMessage(error)}`;
    throw new Error(message, { cause: error });
  } finally {
    handshake.connection.close();
    await terminateHistoryAcpProcess(agentProcess, args.logger, args.provider);
  }
}
import type { ResolvedCodexProfile } from '@/agent/codex-profile-store';
import {
  registerCodexProfileProcess,
  codexProfileSpawnEnvironment,
} from '@/agent/codex-profile-runtime';
import type { ResolvedAgentProfile } from '@/agent/agent-profile-store';
import {
  registerAgentProfileProcess,
  agentProfileSpawnEnvironment,
} from '@/agent/agent-profile-runtime';
