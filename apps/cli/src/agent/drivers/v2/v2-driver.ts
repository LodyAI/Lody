/**
 * Pure ACP v2 wire protocol driver and capability ports (`drivers/v2/v2-driver.ts`).
 *
 * Wraps `@agentclientprotocol/sdk/experimental/v2/unstable` `v2.client()`,
 * serializes inbound `session/update` notifications in arrival order, forwards
 * `$/cancel_request` `AbortSignal`s into `request_permission` / `elicitation/create`,
 * and assembles flat `AgentSessionPorts` (P1 > P2 > P3).
 *
 * Strictly provider-neutral: zero `agentType` checks or V1 imports live here.
 */

import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { SendRequestOptions } from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {
  asAgentWireSessionId,
  type AgentSessionPorts,
  type DomainMcpServerConfig,
  type DomainSystemPromptInput,
  type EstablishedAgentSession,
  type NegotiatedAgentCapabilities,
} from '@lody/shared/agent-domain';
import { resolveWindowsCommand } from '@lody/shared/node/process';
import { LODY_EXTENSION_METHODS, type LodyExtensionCapabilities } from 'acp-extension-core';
import {
  assembleLodyExtensionPorts,
  encodeSessionSetupExtensionMeta,
} from '../extensions/lody-extensions';
import type { WireConnectionHandle } from '../protocol-driver';
import {
  asRecord,
  classifyPromptSubmissionError,
  closeWireTarget,
  createSerialQueue,
  isPlainRecord,
  toSendOptions,
} from '../shared/wire-codecs';
import {
  encodeDomainContentBlockToV2,
  mapV2AvailableCommands,
  mapV2ConfigOptions,
} from './v2-event-mapper';

export type V2ConnectTarget = v2.Stream | v2.AgentApp;

/** Client-side callbacks implemented by the V2 host adapter. */
export interface V2ClientHostCallbacks {
  recordInboundUpdate?(kind: string, sessionId?: string): number;
  sessionUpdate(params: v2.UpdateSessionNotification, receivedSeq?: number): Promise<void>;
  requestPermission(
    params: v2.RequestPermissionRequest,
    signal: AbortSignal
  ): Promise<v2.RequestPermissionResponse>;
  createElicitation?(
    params: v2.CreateElicitationRequest,
    signal: AbortSignal
  ): Promise<v2.CreateElicitationResponse>;
  completeElicitation?(params: v2.CompleteElicitationNotification): Promise<void>;
  onExtensionRequest?(
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  onExtensionNotification?(method: string, params: Record<string, unknown>): Promise<void>;
}

/** Typed ACP v2 client connection handle. */
export interface V2WireConnection extends WireConnectionHandle {
  readonly protocolVersion: 2;
  request<Response = unknown, Params = unknown>(
    method: string,
    params?: Params,
    options?: SendRequestOptions
  ): Promise<Response>;
  initialize(
    params: v2.InitializeRequest,
    options?: SendRequestOptions
  ): Promise<v2.InitializeResponse>;
  newSession(
    params: v2.NewSessionRequest,
    options?: SendRequestOptions
  ): Promise<v2.NewSessionResponse>;
  resumeSession(
    params: v2.ResumeSessionRequest,
    options?: SendRequestOptions
  ): Promise<v2.ResumeSessionResponse>;
  forkSession(
    params: v2.ForkSessionRequest,
    options?: SendRequestOptions
  ): Promise<v2.ForkSessionResponse>;
  listSessions(
    params: v2.ListSessionsRequest,
    options?: SendRequestOptions
  ): Promise<v2.ListSessionsResponse>;
  closeSession(
    params: v2.CloseSessionRequest,
    options?: SendRequestOptions
  ): Promise<v2.CloseSessionResponse>;
  deleteSession(
    params: v2.DeleteSessionRequest,
    options?: SendRequestOptions
  ): Promise<v2.DeleteSessionResponse>;
  archiveSession(
    params: v2.ArchiveSessionRequest,
    options?: SendRequestOptions
  ): Promise<v2.ArchiveSessionResponse>;
  unarchiveSession(
    params: v2.UnarchiveSessionRequest,
    options?: SendRequestOptions
  ): Promise<v2.UnarchiveSessionResponse>;
  getSessionOptions(
    params: v2.SessionOptionsRequest,
    options?: SendRequestOptions
  ): Promise<v2.SessionOptionsResponse>;
  setSessionTitle(
    params: v2.SetSessionTitleRequest,
    options?: SendRequestOptions
  ): Promise<v2.SetSessionTitleResponse>;
  setSessionConfigOption(
    params: v2.SetSessionConfigOptionRequest,
    options?: SendRequestOptions
  ): Promise<v2.SetSessionConfigOptionResponse>;
  prompt(params: v2.PromptRequest, options?: SendRequestOptions): Promise<v2.PromptResponse>;
  cancel(params: v2.CancelSessionNotification): Promise<void>;
  cancelToolCall(
    params: v2.CancelToolCallRequest,
    options?: SendRequestOptions
  ): Promise<v2.CancelToolCallResponse>;
  cancelTerminal(
    params: v2.CancelTerminalRequest,
    options?: SendRequestOptions
  ): Promise<v2.CancelTerminalResponse>;
  loginAuth(
    params: v2.LoginAuthRequest,
    options?: SendRequestOptions
  ): Promise<v2.LoginAuthResponse>;
  logoutAuth(
    params?: v2.LogoutAuthRequest,
    options?: SendRequestOptions
  ): Promise<v2.LogoutAuthResponse>;
  registerMcpServer(options: v2.McpServerOptions): v2.McpServerRegistration;
}

/**
 * Connect an ACP v2 client over `target` (`Stream` or in-process `AgentApp`) using
 * `@agentclientprotocol/sdk/experimental/v2/unstable`.
 */
export const connectV2WireDriver = (
  target: V2ConnectTarget,
  callbacks: V2ClientHostCallbacks
): V2WireConnection => {
  const updates = createSerialQueue();
  let mcpOverAcpProvider: v2.McpOverAcpProvider | null = null;
  const getMcpProvider = (): v2.McpOverAcpProvider => {
    mcpOverAcpProvider ??= new v2.McpOverAcpProvider();
    return mcpOverAcpProvider;
  };
  const mcpRegistrations: v2.McpServerRegistration[] = [];

  let app = v2
    .client({ name: 'lody-cli' })
    .onNotification(v2.methods.client.session.update, ({ params }) => {
      const receivedSeq = callbacks.recordInboundUpdate?.(
        params.update.sessionUpdate,
        params.sessionId
      );
      return updates.enqueue(() => callbacks.sessionUpdate(params, receivedSeq));
    })
    .onRequest(v2.methods.client.session.requestPermission, async ({ params, signal }) => {
      if (signal.aborted) return { outcome: { outcome: 'cancelled' } };
      return await callbacks.requestPermission(params, signal);
    })
    .onRequest(v2.methods.client.mcp.message, (ctx) => getMcpProvider().handleRequest(ctx));

  if (callbacks.createElicitation) {
    const handler = callbacks.createElicitation;
    app = app.onRequest(v2.methods.client.elicitation.create, async ({ params, signal }) => {
      if (signal.aborted) return { action: 'cancel' };
      return await handler(params, signal);
    });
  }
  if (callbacks.completeElicitation) {
    const handler = callbacks.completeElicitation;
    app = app.onNotification(v2.methods.client.elicitation.complete, ({ params }) =>
      handler(params)
    );
  }
  if (callbacks.onExtensionRequest) {
    const handler = callbacks.onExtensionRequest;
    app = app.onRequest('*', ({ method, params }) => handler(method, asRecord(params)));
  }
  if (callbacks.onExtensionNotification) {
    const handler = callbacks.onExtensionNotification;
    app = app.onNotification('*', ({ method, params }) => handler(method, asRecord(params)));
  }

  const conn: v2.ClientConnection = app.connect(target as v2.Stream);

  const sendCustomRequest = <Response = unknown, Params = unknown>(
    method: string,
    params?: Params,
    options?: SendRequestOptions
  ): Promise<Response> =>
    (conn.agent.request as <R, P>(m: string, p?: P, o?: SendRequestOptions) => Promise<R>)(
      method,
      params,
      options
    );

  const sendCustomNotify = <Params = unknown>(method: string, params?: Params): Promise<void> =>
    (conn.agent.notify as <P>(m: string, p?: P) => Promise<void>)(method, params);

  return {
    protocolVersion: 2,
    signal: conn.signal,
    closed: conn.closed,
    close: (error?: unknown) => {
      for (const reg of mcpRegistrations.splice(0)) {
        void reg.dispose().catch(() => {});
      }
      closeWireTarget(conn, target, error);
    },
    rawRequest: <Response = unknown, Params = unknown>(
      method: string,
      params?: Params,
      options?: { readonly signal?: AbortSignal }
    ) => sendCustomRequest<Response, Params>(method, params, toSendOptions(options?.signal)),
    request: sendCustomRequest,
    rawNotify: sendCustomNotify,
    initialize: (params, options) =>
      conn.agent.request(v2.methods.agent.initialize, params, options),
    newSession: (params, options) =>
      conn.agent.request(v2.methods.agent.session.new, params, options),
    resumeSession: (params, options) =>
      conn.agent.request(v2.methods.agent.session.resume, params, options),
    forkSession: (params, options) =>
      conn.agent.request(v2.methods.agent.session.fork, params, options),
    listSessions: (params, options) =>
      conn.agent.request(v2.methods.agent.session.list, params, options),
    closeSession: (params, options) =>
      conn.agent.request(v2.methods.agent.session.close, params, options),
    deleteSession: (params, options) =>
      conn.agent.request(v2.methods.agent.session.delete, params, options),
    archiveSession: (params, options) =>
      conn.agent.request(v2.methods.agent.session.archive, params, options),
    unarchiveSession: (params, options) =>
      conn.agent.request(v2.methods.agent.session.unarchive, params, options),
    getSessionOptions: (params, options) =>
      conn.agent.request(v2.methods.agent.session.options, params, options),
    setSessionTitle: (params, options) =>
      conn.agent.request(v2.methods.agent.session.setTitle, params, options),
    setSessionConfigOption: (params, options) =>
      conn.agent.request(v2.methods.agent.session.setConfigOption, params, options),
    prompt: (params, options) =>
      conn.agent.request(v2.methods.agent.session.prompt, params, options),
    cancel: (params) => conn.agent.notify(v2.methods.agent.session.cancel, params),
    cancelToolCall: (params, options) =>
      conn.agent.request(v2.methods.agent.toolCall.cancel, params, options),
    cancelTerminal: (params, options) =>
      conn.agent.request(v2.methods.agent.terminal.cancel, params, options),
    loginAuth: (params, options) =>
      conn.agent.request(v2.methods.agent.auth.login, params, options),
    logoutAuth: (params = {}, options) =>
      conn.agent.request(v2.methods.agent.auth.logout, params, options),
    registerMcpServer: (options) => {
      const registration = getMcpProvider().registerServer(conn.agent, options);
      mcpRegistrations.push(registration);
      return registration;
    },
  };
};

const isAbsoluteWirePath = (candidate: string): boolean =>
  !candidate.includes('\0') &&
  (candidate.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(candidate) ||
    /^\\\\[^\\/]+[\\/][^\\/]+/.test(candidate));

const hasPathSeparator = (candidate: string): boolean => /[\\/]/u.test(candidate);

const isRegularFile = (filePath: string): boolean => {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
};

const isPosixExecutableFile = (filePath: string): boolean => {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const resolveBareStdioCommandFromPath = (
  command: string,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
    readonly isExecutable?: (filePath: string) => boolean;
  }
): string | null => {
  if (options.platform === 'win32') {
    return resolveWindowsCommand(
      command,
      { env: options.env },
      options.isExecutable ?? isRegularFile
    );
  }
  const checkExecutable = options.isExecutable ?? isPosixExecutableFile;
  for (const entry of (options.env.PATH ?? '').split(':')) {
    const directory = entry.trim();
    if (!directory || !path.posix.isAbsolute(directory)) continue;
    const candidate = path.posix.join(directory, command);
    if (checkExecutable(candidate)) return candidate;
  }
  return null;
};

export interface EncodeMcpServersForV2Options {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Optional executable check override for deterministic tests. */
  readonly isExecutable?: (filePath: string) => boolean;
  readonly onWarning?: (message: string) => void;
}

/**
 * Filter and encode `DomainMcpServerConfig[]` strictly against negotiated V2
 * `capabilities.mcpTransports` and absolute-path `stdio` constraints.
 *
 * Bare `stdio` commands (no path separators) are resolved through absolute
 * `PATH` entries so ACP v2 agents receive an absolute executable path; unresolvable
 * or non-absolute `stdio` commands are omitted with a warning instead of being
 * silently dropped.
 */
export const encodeMcpServersForV2 = (
  servers: readonly DomainMcpServerConfig[],
  capabilities: NegotiatedAgentCapabilities,
  options?: EncodeMcpServersForV2Options
): v2.McpServer[] => {
  const seenNames = new Set<string>();
  const out: v2.McpServer[] = [];

  for (const server of servers) {
    if (seenNames.has(server.name)) continue;

    if (server.type === 'acp') {
      if (!capabilities.mcpTransports.acpChannel) continue;
      seenNames.add(server.name);
      out.push({ type: 'acp', name: server.name, serverId: server.serverId });
    } else if (server.type === 'http') {
      if (!capabilities.mcpTransports.http) continue;
      seenNames.add(server.name);
      out.push({
        type: 'http',
        name: server.name,
        url: server.url,
        ...(server.headers.length > 0
          ? { headers: server.headers.map((h) => ({ name: h.name, value: h.value })) }
          : {}),
      });
    } else if (server.type === 'stdio') {
      if (!capabilities.mcpTransports.stdio) continue;
      const trimmed = server.command.trim();
      const isBareCommand =
        trimmed.length > 0 && !trimmed.includes('\0') && !hasPathSeparator(trimmed);
      let resolvedCommand: string | null = null;
      if (isAbsoluteWirePath(trimmed)) {
        resolvedCommand = trimmed;
      } else if (isBareCommand) {
        resolvedCommand = resolveBareStdioCommandFromPath(trimmed, {
          env: options?.env ?? process.env,
          platform: options?.platform ?? process.platform,
          isExecutable: options?.isExecutable,
        });
      }
      if (!resolvedCommand) {
        const reason = isBareCommand
          ? `“${server.command}” could not be found in PATH`
          : `“${server.command}” is not an absolute executable path`;
        options?.onWarning?.(
          `MCP server “${server.name}” was not started because ${reason}. Install it or set an absolute executable path in Settings → MCP.`
        );
        continue;
      }
      seenNames.add(server.name);
      out.push({
        type: 'stdio',
        name: server.name,
        command: resolvedCommand,
        ...(server.args.length > 0 ? { args: [...server.args] } : {}),
        ...(server.env.length > 0
          ? { env: server.env.map((e) => ({ name: e.name, value: e.value })) }
          : {}),
      });
    }
  }

  return out;
};

/** Encode initial config option values for V2 `session/new`, `session/resume`, or `session/fork`. */
export const encodeInitialConfigOptionsForV2 = (
  values: Readonly<Record<string, string | boolean>> | undefined,
  supportsOptions: boolean
): v2.InitialSessionConfigOption[] | undefined => {
  if (!supportsOptions || !values) return undefined;
  const entries = Object.entries(values);
  if (entries.length === 0) return undefined;
  return entries.map(([configId, value]) =>
    typeof value === 'boolean'
      ? { configId, type: 'boolean' as const, value }
      : { configId, type: 'id' as const, value }
  );
};

const encodeSystemPromptForV2 = (
  systemPrompt: DomainSystemPromptInput | undefined,
  capabilities: NegotiatedAgentCapabilities,
  supportsSystemPromptAppend: boolean
): v2.SystemPrompt | undefined => {
  if (!systemPrompt || systemPrompt.content.trim().length === 0 || !supportsSystemPromptAppend) {
    return undefined;
  }
  const mode = systemPrompt.mode === 'replace' ? 'override' : 'append';
  if (mode === 'override' && !capabilities.session.systemPromptReplace) {
    return undefined;
  }
  return { mode, content: [{ type: 'text', text: systemPrompt.content }] };
};

const projectV2SessionResult = (
  sessionId: string,
  res: {
    readonly configOptions?: readonly v2.SessionConfigOption[] | null;
    readonly availableCommands?: readonly v2.AvailableCommand[] | null;
    readonly _meta?: Record<string, unknown> | null;
  }
): EstablishedAgentSession => ({
  sessionId: asAgentWireSessionId(sessionId),
  ...(res.configOptions !== undefined && res.configOptions !== null
    ? { configOptions: mapV2ConfigOptions(res.configOptions) }
    : {}),
  ...(res.availableCommands !== undefined && res.availableCommands !== null
    ? { availableCommands: mapV2AvailableCommands(res.availableCommands) }
    : {}),
  ...(isPlainRecord(res._meta) ? { rawMeta: res._meta } : {}),
});

/** Assemble flat `AgentSessionPorts` for an initialized `V2WireConnection` (P1 > P2 > P3). */
export const assembleV2SessionPorts = (args: {
  readonly connection: V2WireConnection;
  readonly capabilities: NegotiatedAgentCapabilities;
  readonly lodyCapabilities: LodyExtensionCapabilities;
  readonly supportsSystemPrompt?: boolean;
  readonly resolveStdioMcpEnv?: () => NodeJS.ProcessEnv;
  readonly onMcpWarning?: (message: string) => void;
}): AgentSessionPorts => {
  const { connection, capabilities, lodyCapabilities } = args;
  const supportsSystemPrompt = Boolean(args.supportsSystemPrompt);
  const lodyExtPorts = assembleLodyExtensionPorts(connection, lodyCapabilities);
  const encodeMcpServers = (servers: readonly DomainMcpServerConfig[]) =>
    encodeMcpServersForV2(servers, capabilities, {
      ...(args.resolveStdioMcpEnv ? { env: args.resolveStdioMcpEnv() } : {}),
      ...(args.onMcpWarning ? { onWarning: args.onMcpWarning } : {}),
    });

  const v2Archive: AgentSessionPorts['archive'] = capabilities.session.archive
    ? {
        strategy: 'v2-native',
        async setArchived({ sessionId, archived }) {
          if (archived) {
            await connection.archiveSession({ sessionId });
          } else {
            await connection.unarchiveSession({ sessionId });
          }
        },
      }
    : undefined;

  return Object.freeze<AgentSessionPorts>({
    capabilities,
    supportsMidTurnSteer: true,

    async createSession(params): Promise<EstablishedAgentSession> {
      const meta = encodeSessionSetupExtensionMeta({
        protocolVersion: 2,
        worktreeProject: params.worktreeProject,
        modelId: params.modelId,
        configOptionValues: params.initialConfigValues,
        includeSessionConfigInMeta: true,
      });
      const initialConfigOptions = encodeInitialConfigOptionsForV2(
        params.initialConfigValues,
        capabilities.session.optionsProbe
      );
      const systemPrompt = encodeSystemPromptForV2(
        params.systemPrompt,
        capabilities,
        supportsSystemPrompt
      );
      const res = await connection.newSession(
        {
          cwd: params.cwd,
          mcpServers: encodeMcpServers(params.mcpServers),
          ...(params.additionalDirectories?.length
            ? { additionalDirectories: [...params.additionalDirectories] }
            : {}),
          ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
          ...(systemPrompt ? { systemPrompt } : {}),
          ...(meta ? { _meta: meta } : {}),
        },
        toSendOptions(params.signal)
      );
      return projectV2SessionResult(res.sessionId, res);
    },

    ...(capabilities.session.resume
      ? {
          async resumeSession(params): Promise<EstablishedAgentSession> {
            const meta = encodeSessionSetupExtensionMeta({
              protocolVersion: 2,
              worktreeProject: params.worktreeProject,
              modelId: params.modelId,
              configOptionValues: params.initialConfigValues,
              includeSessionConfigInMeta: true,
            });
            const initialConfigOptions = encodeInitialConfigOptionsForV2(
              params.initialConfigValues,
              capabilities.session.optionsProbe
            );
            const systemPrompt = encodeSystemPromptForV2(
              params.systemPrompt,
              capabilities,
              supportsSystemPrompt
            );
            const res = await connection.resumeSession(
              {
                sessionId: params.sessionId,
                cwd: params.cwd,
                mcpServers: encodeMcpServers(params.mcpServers),
                ...(params.additionalDirectories?.length
                  ? { additionalDirectories: [...params.additionalDirectories] }
                  : {}),
                ...(params.mode === 'replay_from_start'
                  ? { replayFrom: { type: 'start' as const } }
                  : {}),
                ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
                ...(systemPrompt ? { systemPrompt } : {}),
                ...(meta ? { _meta: meta } : {}),
              },
              toSendOptions(params.signal)
            );
            return projectV2SessionResult(params.sessionId, res);
          },
        }
      : {}),

    ...(capabilities.session.close
      ? {
          async closeSession(sessionId, signal): Promise<void> {
            await connection.closeSession({ sessionId }, toSendOptions(signal));
          },
        }
      : {}),

    ...(capabilities.session.delete
      ? {
          async deleteSession(sessionId, signal): Promise<void> {
            await connection.deleteSession({ sessionId }, toSendOptions(signal));
          },
        }
      : {}),

    ...(capabilities.session.fork
      ? {
          async forkSession(params): Promise<EstablishedAgentSession> {
            const initialConfigOptions = encodeInitialConfigOptionsForV2(
              params.initialConfigValues,
              capabilities.session.optionsProbe
            );
            const meta = encodeSessionSetupExtensionMeta({
              protocolVersion: 2,
              worktreeProject: params.worktreeProject,
              forkAtTurnId: params.cursorId ? undefined : params.forkAtTurnId,
              modelId: params.modelId,
              configOptionValues: params.initialConfigValues,
              includeSessionConfigInMeta: true,
            });
            const res = await connection.forkSession(
              {
                sessionId: params.sourceSessionId,
                cwd: params.cwd,
                mcpServers: encodeMcpServers(params.mcpServers),
                ...(params.additionalDirectories?.length
                  ? { additionalDirectories: [...params.additionalDirectories] }
                  : {}),
                ...(params.cursorId ? { cursorId: params.cursorId } : {}),
                ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
                ...(meta ? { _meta: meta } : {}),
              },
              toSendOptions(params.signal)
            );
            return projectV2SessionResult(res.sessionId, res);
          },
        }
      : {}),

    async submitPrompt(submission) {
      const encodedPrompt = submission.content.flatMap((block, index) => {
        const canUseSkill =
          capabilities.promptContent.skillBlock &&
          (index === 0 || capabilities.promptContent.inlineSkillBlock);
        return encodeDomainContentBlockToV2(block, canUseSkill);
      });
      const nonEmptyPrompt: v2.ContentBlock[] =
        encodedPrompt.length > 0 ? encodedPrompt : [{ type: 'text', text: ' ' }];

      const meta = submission.goalControl
        ? {
            ...(submission.meta ?? {}),
            'ai.lody/goal_control': submission.goalControl,
            lody: {
              ...(isPlainRecord(submission.meta?.lody) ? submission.meta.lody : {}),
              goalControl: submission.goalControl,
            },
          }
        : submission.meta;

      const request = {
        sessionId: submission.sessionId,
        prompt: nonEmptyPrompt,
        ...(meta ? { _meta: meta } : {}),
      };
      const options = toSendOptions(submission.signal);
      try {
        const res = await connection
          .prompt({ ...request, idempotencyKey: submission.idempotencyKey }, options)
          .catch((error: unknown) => {
            // This exact rejection means the agent refused the key before inserting the prompt.
            if (
              !(error instanceof v2.RequestError) ||
              error.code !== -32602 ||
              error.data !== 'Keyed prompts are not supported' ||
              submission.signal?.aborted
            ) {
              throw error;
            }
            return connection.prompt(request, options);
          });
        return { status: 'inserted' as const, messageId: res.messageId };
      } catch (error) {
        return classifyPromptSubmissionError(error, { includeCancelledCode: true });
      }
    },

    async setConfigOption(sessionId, configId, value, signal) {
      const req: v2.SetSessionConfigOptionRequest =
        typeof value === 'boolean'
          ? { sessionId, configId, type: 'boolean', value }
          : { sessionId, configId, type: 'id', value };
      const res = await connection.setSessionConfigOption(req, toSendOptions(signal));
      return res.configOptions ? mapV2ConfigOptions(res.configOptions) : undefined;
    },

    async cancelSession(sessionId) {
      await connection.cancel({ sessionId });
    },

    async cancelSubagent(parentSessionId, target) {
      if (target.childSessionId) {
        await connection.cancel({ sessionId: target.childSessionId });
        return;
      }
      if (lodyCapabilities.subagents?.cancel === true) {
        await connection.rawRequest(LODY_EXTENSION_METHODS.subagentsCancel, {
          sessionId: parentSessionId,
          taskId: target.subagentId,
          ...(target.reason !== undefined ? { reason: target.reason } : {}),
        });
      }
    },

    ...(capabilities.session.optionsProbe
      ? {
          async queryOptions(params) {
            const res = await connection.getSessionOptions(
              { cwd: params.cwd },
              toSendOptions(params.signal)
            );
            return {
              configOptions: mapV2ConfigOptions(res.configOptions),
              availableCommands: mapV2AvailableCommands(res.availableCommands),
              ...(isPlainRecord(res._meta) ? { rawMeta: res._meta } : {}),
            };
          },
        }
      : {}),

    // Strict P2 > P3 priority: V2 native archive always overrides `_lody/session/archive`.
    ...((v2Archive ?? lodyExtPorts.archive) ? { archive: v2Archive ?? lodyExtPorts.archive } : {}),

    ...(capabilities.session.setTitle
      ? {
          async setTitle(sessionId, title) {
            await connection.setSessionTitle({ sessionId, title });
          },
        }
      : {}),

    ...(lodyExtPorts.goal ? { goal: lodyExtPorts.goal } : {}),
    ...(lodyExtPorts.queryRateLimits ? { queryRateLimits: lodyExtPorts.queryRateLimits } : {}),
  });
};
