/**
 * Isolated ACP V1 wire protocol driver (`drivers/v1/v1-driver.ts`).
 *
 * Replaces `@agentclientprotocol/sdk@1.x` `ClientSideConnection` with the
 * `@agentclientprotocol/sdk/unstable` `client()...connect(...)` App API, binding
 * V1 client-side filesystem, terminal, permission, elicitation, and `_lody/*`
 * extension handlers in one boundary module.
 */

import * as acp from '@agentclientprotocol/sdk/unstable';
import type { SendRequestOptions } from '@agentclientprotocol/sdk/unstable';
import type { WireConnectionHandle } from '../protocol-driver';

export type V1ConnectTarget = acp.Stream | acp.AgentApp;

/** Client-side callbacks implemented by the V1 host adapter. */
export interface V1ClientHostCallbacks {
  sessionUpdate(params: acp.SessionNotification): Promise<void>;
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

export type V1WireConnector = (
  target: V1ConnectTarget,
  callbacks: V1ClientHostCallbacks
) => V1WireConnection;

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * Connect an ACP v1 client over `target` (`Stream` or in-memory `AgentApp`) using
 * `@agentclientprotocol/sdk/unstable` `acp.client()`.
 */
export const connectV1WireDriver: V1WireConnector = (
  target: V1ConnectTarget,
  callbacks: V1ClientHostCallbacks
): V1WireConnection => {
  let app = acp
    .client({ name: 'lody-cli' })
    .onNotification(acp.methods.client.session.update, async ({ params }) => {
      await callbacks.sessionUpdate(params);
    })
    .onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
      return await callbacks.requestPermission(params, signal);
    });

  if (callbacks.createElicitation) {
    const handler = callbacks.createElicitation;
    app = app.onRequest(acp.methods.client.elicitation.create, async ({ params, signal }) => {
      return await handler(params, signal);
    });
  }

  if (callbacks.readTextFile) {
    const handler = callbacks.readTextFile;
    app = app.onRequest(acp.methods.client.fs.readTextFile, async ({ params }) => {
      return await handler(params);
    });
  }

  if (callbacks.writeTextFile) {
    const handler = callbacks.writeTextFile;
    app = app.onRequest(acp.methods.client.fs.writeTextFile, async ({ params }) => {
      return await handler(params);
    });
  }

  if (callbacks.createTerminal) {
    const handler = callbacks.createTerminal;
    app = app.onRequest(acp.methods.client.terminal.create, async ({ params }) => {
      return await handler(params);
    });
  }

  if (callbacks.terminalOutput) {
    const handler = callbacks.terminalOutput;
    app = app.onRequest(acp.methods.client.terminal.output, async ({ params }) => {
      return await handler(params);
    });
  }

  if (callbacks.releaseTerminal) {
    const handler = callbacks.releaseTerminal;
    app = app.onRequest(acp.methods.client.terminal.release, async ({ params }) => {
      return (await handler(params)) ?? {};
    });
  }

  if (callbacks.waitForTerminalExit) {
    const handler = callbacks.waitForTerminalExit;
    app = app.onRequest(acp.methods.client.terminal.waitForExit, async ({ params }) => {
      return await handler(params);
    });
  }

  if (callbacks.killTerminal) {
    const handler = callbacks.killTerminal;
    app = app.onRequest(acp.methods.client.terminal.kill, async ({ params }) => {
      return (await handler(params)) ?? {};
    });
  }

  if (callbacks.onExtensionRequest) {
    const handler = callbacks.onExtensionRequest;
    app = app.onRequest('*', async ({ method, params }) => {
      return await handler(method, asRecord(params));
    });
  }

  if (callbacks.onExtensionNotification) {
    const handler = callbacks.onExtensionNotification;
    app = app.onNotification('*', async ({ method, params }) => {
      await handler(method, asRecord(params));
    });
  }

  const conn: acp.ClientConnection =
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

  return {
    protocolVersion: 1,
    signal: conn.signal,
    closed: conn.closed,
    close: (error?: unknown) => {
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

export { acp as v1Sdk };
