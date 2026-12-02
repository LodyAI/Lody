/**
 * Wire driver connection contract (`drivers/protocol-driver.ts`).
 *
 * Defines `WireConnectionHandle` shared by `drivers/v1/` and `drivers/v2/`.
 * The temporary `@deprecated` SDK re-exports below bridge unmigrated legacy
 * callers outside `drivers/`; remove them as those modules adopt `@lody/shared/agent-domain`.
 */

import type { AgentProtocolVersion } from '@lody/shared/agent-domain';

/**
 * @deprecated Transitional SDK re-exports for unmigrated CLI helpers.
 * New code must consume `@lody/shared/agent-domain` contracts instead.
 */
export {
  ndJsonStream,
  PROTOCOL_VERSION as ACP_V1_PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk/unstable';
/** @deprecated Transitional SDK type re-exports for unmigrated CLI helpers. */
export type {
  AuthMethod,
  ContentBlock,
  InitializeResponse,
  NewSessionResponse,
  PromptRequest,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionConfigSelectGroup,
  SessionId as AcpWireSessionId,
  SessionInfo,
  SessionNotification,
  Stream,
} from '@agentclientprotocol/sdk/unstable';
/** @deprecated Transitional V2 SDK type re-exports for unmigrated CLI helpers. */
export type {
  InitializeResponse as V2InitializeResponse,
  RequestPermissionResponse as V2RequestPermissionResponse,
  UpdateSessionNotification as V2UpdateSessionNotification,
} from '@agentclientprotocol/sdk/experimental/v2/unstable';

/** Low-level connection lifecycle and raw JSON-RPC dispatch handle owned by a driver. */
export interface WireConnectionHandle {
  readonly protocolVersion: AgentProtocolVersion;
  readonly signal: AbortSignal;
  readonly closed: Promise<void>;
  close(error?: unknown): void;
  rawRequest<Response = unknown, Params = unknown>(
    method: string,
    params?: Params,
    options?: { readonly signal?: AbortSignal }
  ): Promise<Response>;
  rawNotify<Params = unknown>(method: string, params?: Params): Promise<void>;
}
