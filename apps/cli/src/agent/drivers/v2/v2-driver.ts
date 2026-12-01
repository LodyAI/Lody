/**
 * Pure ACP v2 wire protocol driver (`drivers/v2/v2-driver.ts`).
 *
 * Wraps `@agentclientprotocol/sdk/experimental/v2/unstable` `v2.client()`,
 * serializes inbound `session/update` notifications in arrival order per ACP v2 spec,
 * forwards `$/cancel_request` `AbortSignal`s into `request_permission` and
 * `elicitation/create` handlers, and exposes typed V2 RPC operations.
 *
 * Strictly provider-neutral: zero `agentType` checks or V1 imports live here.
 */

import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { SendRequestOptions } from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { WireConnectionHandle } from '../protocol-driver';

export type V2ConnectTarget = v2.Stream | v2.AgentApp;

/** Client-side callbacks implemented by the V2 host adapter. */
export interface V2ClientHostCallbacks {
  sessionUpdate(params: v2.UpdateSessionNotification): Promise<void>;
  requestPermission(
    params: v2.RequestPermissionRequest,
    signal: AbortSignal
  ): Promise<v2.RequestPermissionResponse>;
  createElicitation?(
    params: v2.CreateElicitationRequest,
    signal: AbortSignal
  ): Promise<v2.CreateElicitationResponse>;
  completeElicitation?(params: v2.CompleteElicitationNotification): Promise<void>;
  authStatusUpdate?(params: v2.AuthStatusUpdateNotification): Promise<void>;
  mcpMessageRequest?(
    params: v2.MessageMcpRequest,
    signal: AbortSignal
  ): Promise<v2.MessageMcpResponse>;
  mcpMessageNotification?(params: v2.MessageMcpNotification): Promise<void>;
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
  getSessionStatus(
    params: v2.SessionStatusRequest,
    options?: SendRequestOptions
  ): Promise<v2.SessionStatusResponse>;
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
  getAuthStatus(
    params?: v2.AuthStatusRequest,
    options?: SendRequestOptions
  ): Promise<v2.AuthStatusResponse>;
  loginAuth(
    params: v2.LoginAuthRequest,
    options?: SendRequestOptions
  ): Promise<v2.LoginAuthResponse>;
  logoutAuth(
    params?: v2.LogoutAuthRequest,
    options?: SendRequestOptions
  ): Promise<v2.LogoutAuthResponse>;
  listProviders(
    params?: v2.ListProvidersRequest,
    options?: SendRequestOptions
  ): Promise<v2.ListProvidersResponse>;
  setProvider(
    params: v2.SetProviderRequest,
    options?: SendRequestOptions
  ): Promise<v2.SetProviderResponse>;
  disableProvider(
    params: v2.DisableProviderRequest,
    options?: SendRequestOptions
  ): Promise<v2.DisableProviderResponse>;
  registerMcpServer(options: v2.McpServerOptions): v2.McpServerRegistration;
}

export type V2WireConnector = (
  target: V2ConnectTarget,
  callbacks: V2ClientHostCallbacks
) => V2WireConnection;

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * Connect an ACP v2 client over `target` (`Stream` or in-process `AgentApp`) using
 * `@agentclientprotocol/sdk/experimental/v2/unstable`.
 */
export const connectV2WireDriver: V2WireConnector = (
  target: V2ConnectTarget,
  callbacks: V2ClientHostCallbacks
): V2WireConnection => {
  /**
   * Per ACP v2 `ClientApp.onNotification` contract, async `session/update` handlers
   * are dispatched concurrently by the connection; chain onto `updateChain` so updates
   * apply strictly in receive order.
   */
  let updateChain: Promise<void> = Promise.resolve();
  const mcpOverAcpProvider = new v2.McpOverAcpProvider();
  const mcpRegistrations: v2.McpServerRegistration[] = [];

  let app = v2
    .client({ name: 'lody-cli' })
    .onNotification(v2.methods.client.session.update, async ({ params }) => {
      const next = updateChain.then(() => callbacks.sessionUpdate(params));
      updateChain = next.catch(() => {});
      await next;
    })
    .onRequest(v2.methods.client.session.requestPermission, async ({ params, signal }) => {
      if (signal.aborted) {
        return { outcome: { outcome: 'cancelled' } };
      }
      return await callbacks.requestPermission(params, signal);
    })
    .onRequest(v2.methods.client.mcp.message, async (ctx) => {
      if (callbacks.mcpMessageRequest) {
        return await callbacks.mcpMessageRequest(ctx.params, ctx.signal);
      }
      return await mcpOverAcpProvider.handleRequest(ctx);
    });

  if (callbacks.createElicitation) {
    const handler = callbacks.createElicitation;
    app = app.onRequest(v2.methods.client.elicitation.create, async ({ params, signal }) => {
      if (signal.aborted) {
        return { action: 'cancel' };
      }
      return await handler(params, signal);
    });
  }

  if (callbacks.completeElicitation) {
    const handler = callbacks.completeElicitation;
    app = app.onNotification(v2.methods.client.elicitation.complete, async ({ params }) => {
      await handler(params);
    });
  }

  if (callbacks.authStatusUpdate) {
    const handler = callbacks.authStatusUpdate;
    app = app.onNotification(v2.methods.client.auth.statusUpdate, async ({ params }) => {
      await handler(params);
    });
  }

  if (callbacks.onExtensionRequest) {
    const handler = callbacks.onExtensionRequest;
    app = app.onRequest('*', async ({ method, params }) => {
      return await handler(method, asRecord(params));
    });
  }

  if (callbacks.onExtensionNotification || callbacks.mcpMessageNotification) {
    const extHandler = callbacks.onExtensionNotification;
    const mcpHandler = callbacks.mcpMessageNotification;
    app = app.onNotification('*', async ({ method, params }) => {
      if (method === v2.methods.client.mcp.message && mcpHandler) {
        await mcpHandler(params as v2.MessageMcpNotification);
        return;
      }
      if (extHandler) {
        await extHandler(method, asRecord(params));
      }
    });
  }

  const conn: v2.ClientConnection =
    'readable' in target && 'writable' in target ? app.connect(target) : app.connect(target);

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
      conn.close(error);
      if ('writable' in target && target.writable && !target.writable.locked) {
        void target.writable.close().catch(() => {});
      }
    },
    rawRequest: <Response = unknown, Params = unknown>(
      method: string,
      params?: Params,
      options?: { readonly signal?: AbortSignal }
    ) =>
      sendCustomRequest<Response, Params>(
        method,
        params,
        options?.signal
          ? { cancellationSignal: options.signal, stopWaitingOnCancel: true }
          : undefined
      ),
    request: <Response = unknown, Params = unknown>(
      method: string,
      params?: Params,
      options?: SendRequestOptions
    ) => sendCustomRequest<Response, Params>(method, params, options),
    rawNotify: <Params = unknown>(method: string, params?: Params) =>
      sendCustomNotify<Params>(method, params),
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
    getSessionStatus: (params, options) =>
      conn.agent.request(v2.methods.agent.session.status, params, options),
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
    getAuthStatus: (params = {}, options) =>
      conn.agent.request(v2.methods.agent.auth.status, params, options),
    loginAuth: (params, options) =>
      conn.agent.request(v2.methods.agent.auth.login, params, options),
    logoutAuth: (params = {}, options) =>
      conn.agent.request(v2.methods.agent.auth.logout, params, options),
    listProviders: (params = {}, options) =>
      conn.agent.request(v2.methods.agent.providers.list, params, options),
    setProvider: (params, options) =>
      conn.agent.request(v2.methods.agent.providers.set, params, options),
    disableProvider: (params, options) =>
      conn.agent.request(v2.methods.agent.providers.disable, params, options),
    registerMcpServer: (options) => {
      const registration = mcpOverAcpProvider.registerServer(conn.agent, options);
      mcpRegistrations.push(registration);
      return registration;
    },
  };
};

export { v2 as v2Sdk };
