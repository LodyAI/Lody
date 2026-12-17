/**
 * Isolated ACP V1 wire protocol driver and capability ports (`drivers/v1/v1-driver.ts`).
 *
 * Wraps `@agentclientprotocol/sdk/unstable` `acp.client()`, serializes inbound
 * `session/update` notifications in arrival order, honors `AbortSignal`s on
 * `requestPermission` / `createElicitation`, and assembles flat `AgentSessionPorts`.
 */

import * as acp from '@agentclientprotocol/sdk/unstable';
import type { SendRequestOptions } from '@agentclientprotocol/sdk/unstable';
import {
  asAgentWireSessionId,
  type AgentSessionPorts,
  type DomainAvailableCommand,
  type DomainMcpServerConfig,
  type DomainSystemPromptInput,
  type EstablishedAgentSession,
  type LegacySessionModeState,
  type LegacySessionModelState,
  type NegotiatedAgentCapabilities,
} from '@lody/shared/agent-domain';
import { readSessionAvailableCommands } from '../../acp-capability-normalization';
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
import { downcastDomainContentBlockToV1, upliftV1ConfigOptions } from './v1-uplift-mapper';

export type V1ConnectTarget = acp.Stream | acp.AgentApp;

/** Client-side callbacks implemented by the V1 host adapter. */
export interface V1ClientHostCallbacks {
  recordInboundUpdate?(kind: string, sessionId?: string): number;
  sessionUpdate(params: acp.SessionNotification, receivedSeq?: number): Promise<void>;
  requestPermission(
    params: acp.RequestPermissionRequest,
    signal: AbortSignal
  ): Promise<acp.RequestPermissionResponse>;
  createElicitation?(
    params: acp.CreateElicitationRequest,
    signal: AbortSignal
  ): Promise<acp.CreateElicitationResponse>;
  readTextFile?(params: acp.ReadTextFileRequest): Promise<acp.ReadTextFileResponse>;
  writeTextFile?(params: acp.WriteTextFileRequest): Promise<acp.WriteTextFileResponse>;
  createTerminal?(params: acp.CreateTerminalRequest): Promise<acp.CreateTerminalResponse>;
  terminalOutput?(params: acp.TerminalOutputRequest): Promise<acp.TerminalOutputResponse>;
  releaseTerminal?(params: acp.ReleaseTerminalRequest): Promise<acp.ReleaseTerminalResponse | void>;
  waitForTerminalExit?(
    params: acp.WaitForTerminalExitRequest
  ): Promise<acp.WaitForTerminalExitResponse>;
  killTerminal?(params: acp.KillTerminalRequest): Promise<acp.KillTerminalResponse | void>;
  onExtensionRequest?(
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  onExtensionNotification?(method: string, params: Record<string, unknown>): Promise<void>;
}

/** Typed V1 client connection handle wrapping SDK `ClientConnection` and `WireConnectionHandle`. */
export interface V1WireConnection extends WireConnectionHandle {
  readonly protocolVersion: 1;
  request<Response = unknown, Params = unknown>(
    method: string,
    params?: Params,
    options?: SendRequestOptions
  ): Promise<Response>;
  initialize(
    params: acp.InitializeRequest,
    options?: SendRequestOptions
  ): Promise<acp.InitializeResponse>;
  authenticate(
    params: acp.AuthenticateRequest,
    options?: SendRequestOptions
  ): Promise<acp.AuthenticateResponse>;
  logout(params?: acp.LogoutRequest, options?: SendRequestOptions): Promise<acp.LogoutResponse>;
  newSession(
    params: acp.NewSessionRequest,
    options?: SendRequestOptions
  ): Promise<acp.NewSessionResponse>;
  loadSession(
    params: acp.LoadSessionRequest,
    options?: SendRequestOptions
  ): Promise<acp.LoadSessionResponse>;
  resumeSession(
    params: acp.ResumeSessionRequest,
    options?: SendRequestOptions
  ): Promise<acp.ResumeSessionResponse>;
  forkSession(
    params: acp.ForkSessionRequest,
    options?: SendRequestOptions
  ): Promise<acp.ForkSessionResponse>;
  listSessions(
    params: acp.ListSessionsRequest,
    options?: SendRequestOptions
  ): Promise<acp.ListSessionsResponse>;
  closeSession(
    params: acp.CloseSessionRequest,
    options?: SendRequestOptions
  ): Promise<acp.CloseSessionResponse>;
  deleteSession(
    params: acp.DeleteSessionRequest,
    options?: SendRequestOptions
  ): Promise<acp.DeleteSessionResponse>;
  setSessionConfigOption(
    params: acp.SetSessionConfigOptionRequest,
    options?: SendRequestOptions
  ): Promise<acp.SetSessionConfigOptionResponse>;
  setSessionMode(
    params: acp.SetSessionModeRequest,
    options?: SendRequestOptions
  ): Promise<acp.SetSessionModeResponse>;
  prompt(params: acp.PromptRequest, options?: SendRequestOptions): Promise<acp.PromptResponse>;
  cancel(params: acp.CancelNotification): Promise<void>;
}

/**
 * Connect an ACP v1 client over `target` (`Stream` or in-memory `AgentApp`) using
 * `@agentclientprotocol/sdk/unstable` `acp.client()`.
 */
export const connectV1WireDriver = (
  target: V1ConnectTarget,
  callbacks: V1ClientHostCallbacks
): V1WireConnection => {
  const enqueueUpdate = createSerialQueue();

  let app = acp
    .client({ name: 'lody-cli' })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      const receivedSeq = callbacks.recordInboundUpdate?.(
        params.update.sessionUpdate,
        params.sessionId
      );
      return enqueueUpdate(() => callbacks.sessionUpdate(params, receivedSeq));
    })
    .onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
      if (signal.aborted) return { outcome: { outcome: 'cancelled' } };
      return await callbacks.requestPermission(params, signal);
    });

  if (callbacks.createElicitation) {
    const handler = callbacks.createElicitation;
    app = app.onRequest(acp.methods.client.elicitation.create, async ({ params, signal }) => {
      if (signal.aborted) return { action: 'cancel' };
      return await handler(params, signal);
    });
  }
  if (callbacks.readTextFile) {
    const handler = callbacks.readTextFile;
    app = app.onRequest(acp.methods.client.fs.readTextFile, ({ params }) => handler(params));
  }
  if (callbacks.writeTextFile) {
    const handler = callbacks.writeTextFile;
    app = app.onRequest(acp.methods.client.fs.writeTextFile, ({ params }) => handler(params));
  }
  if (callbacks.createTerminal) {
    const handler = callbacks.createTerminal;
    app = app.onRequest(acp.methods.client.terminal.create, ({ params }) => handler(params));
  }
  if (callbacks.terminalOutput) {
    const handler = callbacks.terminalOutput;
    app = app.onRequest(acp.methods.client.terminal.output, ({ params }) => handler(params));
  }
  if (callbacks.releaseTerminal) {
    const handler = callbacks.releaseTerminal;
    app = app.onRequest(acp.methods.client.terminal.release, async ({ params }) => {
      return (await handler(params)) ?? {};
    });
  }
  if (callbacks.waitForTerminalExit) {
    const handler = callbacks.waitForTerminalExit;
    app = app.onRequest(acp.methods.client.terminal.waitForExit, ({ params }) => handler(params));
  }
  if (callbacks.killTerminal) {
    const handler = callbacks.killTerminal;
    app = app.onRequest(acp.methods.client.terminal.kill, async ({ params }) => {
      return (await handler(params)) ?? {};
    });
  }
  if (callbacks.onExtensionRequest) {
    const handler = callbacks.onExtensionRequest;
    app = app.onRequest('*', ({ method, params }) => handler(method, asRecord(params)));
  }
  if (callbacks.onExtensionNotification) {
    const handler = callbacks.onExtensionNotification;
    app = app.onNotification('*', ({ method, params }) => handler(method, asRecord(params)));
  }

  const conn: acp.ClientConnection = app.connect(target as acp.Stream);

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

  return {
    protocolVersion: 1,
    signal: conn.signal,
    closed: conn.closed,
    close: (error?: unknown) => closeWireTarget(conn, target, error),
    rawRequest: <Response = unknown, Params = unknown>(
      method: string,
      params?: Params,
      options?: { readonly signal?: AbortSignal }
    ) => sendCustomRequest<Response, Params>(method, params, toSendOptions(options?.signal)),
    request: sendCustomRequest,
    rawNotify: <Params = unknown>(method: string, params?: Params) =>
      conn.agent.notify<Params>(method, params),
    initialize: (params, options) =>
      conn.agent.request(acp.methods.agent.initialize, params, options),
    authenticate: (params, options) =>
      conn.agent.request(acp.methods.agent.authenticate, params, options),
    logout: (params = {}, options) => conn.agent.request(acp.methods.agent.logout, params, options),
    newSession: (params, options) =>
      conn.agent.request(acp.methods.agent.session.new, params, options),
    loadSession: (params, options) =>
      conn.agent.request(acp.methods.agent.session.load, params, options),
    resumeSession: (params, options) =>
      conn.agent.request(acp.methods.agent.session.resume, params, options),
    forkSession: (params, options) =>
      conn.agent.request(acp.methods.agent.session.fork, params, options),
    listSessions: (params, options) =>
      conn.agent.request(acp.methods.agent.session.list, params, options),
    closeSession: (params, options) =>
      conn.agent.request(acp.methods.agent.session.close, params, options),
    deleteSession: (params, options) =>
      conn.agent.request(acp.methods.agent.session.delete, params, options),
    setSessionConfigOption: (params, options) =>
      conn.agent.request(acp.methods.agent.session.setConfigOption, params, options),
    setSessionMode: (params, options) =>
      conn.agent.request(acp.methods.agent.session.setMode, params, options),
    prompt: (params, options) =>
      conn.agent.request(acp.methods.agent.session.prompt, params, options),
    cancel: (params) => conn.agent.notify(acp.methods.agent.session.cancel, params),
  };
};

const downcastMcpServersToV1 = (servers: readonly DomainMcpServerConfig[]): acp.McpServer[] => {
  const out: acp.McpServer[] = [];
  for (const s of servers) {
    if (s.type === 'stdio') {
      out.push({
        name: s.name,
        command: s.command,
        args: [...s.args],
        env: s.env.map((e) => ({ name: e.name, value: e.value })),
      });
    } else if (s.type === 'http' || s.type === 'sse') {
      out.push({
        type: s.type,
        name: s.name,
        url: s.url,
        headers: s.headers.map((h) => ({ name: h.name, value: h.value })),
      });
    }
  }
  return out;
};

const projectV1SessionResult = (
  sessionId: string,
  res: {
    readonly configOptions?: acp.SessionConfigOption[] | null;
    readonly modes?: acp.SessionModeState | null;
    readonly models?: LegacySessionModelState | null;
    readonly _meta?: Record<string, unknown> | null;
  }
): EstablishedAgentSession => {
  const legacyModes: LegacySessionModeState | undefined = res.modes
    ? {
        ...(res.modes.currentModeId ? { currentModeId: res.modes.currentModeId } : {}),
        availableModes: (res.modes.availableModes ?? []).map((m) => ({
          id: m.id,
          name: m.name,
          ...(m.description !== undefined ? { description: m.description } : {}),
        })),
      }
    : undefined;
  const legacyModelState: LegacySessionModelState | undefined = res.models
    ? {
        ...(res.models.currentModelId ? { currentModelId: res.models.currentModelId } : {}),
        ...(res.models.availableModels
          ? {
              availableModels: res.models.availableModels.map((m) => ({
                modelId: m.modelId,
                ...(m.name ? { name: m.name } : {}),
                ...(m.description !== undefined ? { description: m.description } : {}),
              })),
            }
          : {}),
      }
    : undefined;
  const rawCommands = readSessionAvailableCommands(res as acp.NewSessionResponse);
  const availableCommands: readonly DomainAvailableCommand[] | undefined = rawCommands?.map(
    ({ name, description, kind, inputHint }) => ({
      kind: kind === 'skill' ? ('skill' as const) : ('command' as const),
      name,
      description: description ?? '',
      ...(inputHint ? { inputHint } : {}),
    })
  );
  return {
    sessionId: asAgentWireSessionId(sessionId),
    ...(res.configOptions !== undefined && res.configOptions !== null
      ? { configOptions: upliftV1ConfigOptions(res.configOptions) }
      : {}),
    ...(availableCommands !== undefined ? { availableCommands } : {}),
    ...(isPlainRecord(res._meta) ? { rawMeta: res._meta } : {}),
    ...(legacyModes ? { legacyModes } : {}),
    ...(legacyModelState ? { legacyModelState } : {}),
  };
};

/** Assemble flat `AgentSessionPorts` for an initialized `V1WireConnection`. */
const encodeSystemPromptForV1 = (
  systemPrompt: DomainSystemPromptInput | undefined,
  capabilities: NegotiatedAgentCapabilities,
  supportsSystemPromptAppend: boolean
):
  | {
      mode: 'append' | 'override';
      content: Array<{ type: 'text'; text: string }>;
    }
  | undefined => {
  if (!systemPrompt || systemPrompt.content.trim().length === 0 || !supportsSystemPromptAppend) {
    return undefined;
  }
  const mode = systemPrompt.mode === 'replace' ? 'override' : 'append';
  if (mode === 'override' && !capabilities.session.systemPromptReplace) {
    return undefined;
  }
  return { mode, content: [{ type: 'text', text: systemPrompt.content }] };
};

export const assembleV1SessionPorts = (args: {
  readonly connection: V1WireConnection;
  readonly capabilities: NegotiatedAgentCapabilities;
  readonly lodyCapabilities: LodyExtensionCapabilities;
  readonly clientIdentifier?: string;
  readonly supportsSystemPrompt?: boolean;
}): AgentSessionPorts => {
  const { connection, capabilities, lodyCapabilities } = args;
  const supportsSystemPrompt = Boolean(args.supportsSystemPrompt);
  const lodyExtPorts = assembleLodyExtensionPorts(connection, lodyCapabilities);

  return Object.freeze<AgentSessionPorts>({
    capabilities,
    supportsMidTurnSteer: capabilities.lodyExtensions.acknowledgedSteerLegacy,

    async createSession(params): Promise<EstablishedAgentSession> {
      const meta = encodeSessionSetupExtensionMeta({
        protocolVersion: 1,
        clientIdentifier: args.clientIdentifier,
        worktreeProject: params.worktreeProject,
        modelId: params.modelId,
        configOptionValues: params.initialConfigValues,
        includeSessionConfigInMeta: true,
      });
      const systemPrompt = encodeSystemPromptForV1(
        params.systemPrompt,
        capabilities,
        supportsSystemPrompt
      );
      const res = await connection.newSession(
        {
          cwd: params.cwd,
          mcpServers: downcastMcpServersToV1(params.mcpServers),
          ...(params.additionalDirectories?.length
            ? { additionalDirectories: [...params.additionalDirectories] }
            : {}),
          ...(systemPrompt ? { systemPrompt } : {}),
          ...(meta ? { _meta: meta } : {}),
        },
        toSendOptions(params.signal)
      );
      return projectV1SessionResult(res.sessionId, res);
    },

    ...(capabilities.session.resume || capabilities.session.loadLegacy
      ? {
          async resumeSession(params): Promise<EstablishedAgentSession> {
            const meta = encodeSessionSetupExtensionMeta({
              protocolVersion: 1,
              clientIdentifier: args.clientIdentifier,
              worktreeProject: params.worktreeProject,
              modelId: params.modelId,
              configOptionValues: params.initialConfigValues,
              includeSessionConfigInMeta: true,
            });
            const sendOpts = toSendOptions(params.signal);
            const systemPrompt = encodeSystemPromptForV1(
              params.systemPrompt,
              capabilities,
              supportsSystemPrompt
            );
            const payload = {
              sessionId: params.sessionId,
              cwd: params.cwd,
              mcpServers: downcastMcpServersToV1(params.mcpServers),
              ...(params.additionalDirectories?.length
                ? { additionalDirectories: [...params.additionalDirectories] }
                : {}),
              ...(systemPrompt ? { systemPrompt } : {}),
              ...(meta ? { _meta: meta } : {}),
            };
            const res =
              params.mode === 'replay_from_start' && capabilities.session.loadLegacy
                ? await connection.loadSession(payload, sendOpts)
                : await connection.resumeSession(payload, sendOpts);
            return projectV1SessionResult(params.sessionId, res);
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
            const meta = encodeSessionSetupExtensionMeta({
              protocolVersion: 1,
              clientIdentifier: args.clientIdentifier,
              worktreeProject: params.worktreeProject,
              forkAtTurnId: params.forkAtTurnId ?? params.cursorId,
              modelId: params.modelId,
              configOptionValues: params.initialConfigValues,
              includeSessionConfigInMeta: true,
            });
            const systemPrompt = encodeSystemPromptForV1(
              params.systemPrompt,
              capabilities,
              supportsSystemPrompt
            );
            const res = await connection.forkSession(
              {
                sessionId: params.sourceSessionId,
                cwd: params.cwd,
                mcpServers: downcastMcpServersToV1(params.mcpServers),
                ...(params.additionalDirectories?.length
                  ? { additionalDirectories: [...params.additionalDirectories] }
                  : {}),
                ...(systemPrompt ? { systemPrompt } : {}),
                ...(meta ? { _meta: meta } : {}),
              },
              toSendOptions(params.signal)
            );
            return projectV1SessionResult(res.sessionId, res);
          },
        }
      : {}),

    async submitPrompt(submission) {
      try {
        await connection.prompt(
          {
            sessionId: submission.sessionId,
            prompt: submission.content.map(downcastDomainContentBlockToV1),
            ...(submission.meta ? { _meta: submission.meta } : {}),
          },
          toSendOptions(submission.signal)
        );
        return { status: 'inserted' as const };
      } catch (error) {
        return classifyPromptSubmissionError(error);
      }
    },

    async setConfigOption(sessionId, configId, value, signal) {
      const req: acp.SetSessionConfigOptionRequest =
        typeof value === 'boolean'
          ? { sessionId, configId, type: 'boolean', value }
          : { sessionId, configId, value };
      const res = await connection.setSessionConfigOption(req, toSendOptions(signal));
      return res.configOptions ? upliftV1ConfigOptions(res.configOptions) : undefined;
    },

    async cancelSession(sessionId) {
      await connection.cancel({ sessionId });
    },

    ...(lodyCapabilities.subagents?.cancel === true
      ? {
          async cancelSubagent(parentSessionId, target) {
            await connection.rawRequest(LODY_EXTENSION_METHODS.subagentsCancel, {
              sessionId: parentSessionId,
              taskId: target.subagentId,
              ...(target.reason !== undefined ? { reason: target.reason } : {}),
            });
          },
        }
      : {}),

    ...lodyExtPorts,
  });
};
