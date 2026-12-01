/**
 * Protocol-neutral wire driver contract (`drivers/protocol-driver.ts`).
 *
 * Bridges the Effect-native `AgentSessionRuntime` (`runtime/`) with concrete
 * protocol drivers (`drivers/v1/` and `drivers/v2/`) without exposing SDK types
 * above the `drivers/` boundary.
 */

import type {
  AgentDomainEvent,
  AgentProtocolVersion,
  AgentSessionPorts,
  ElicitationInteraction,
  ElicitationResolution,
  NegotiatedAgentCapabilities,
  PermissionInteraction,
  PermissionResolution,
} from '@lody/shared/agent-domain';

export {
  ndJsonStream,
  PROTOCOL_VERSION as ACP_V1_PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk/unstable';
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

/** Inbound callbacks emitted from a wire protocol driver into `AgentSessionRuntime`. */
export interface WireDriverInboundHandlers {
  onDomainEvent(event: AgentDomainEvent): void | Promise<void>;
  onPermissionInteraction?(
    interaction: PermissionInteraction,
    signal: AbortSignal
  ): Promise<PermissionResolution>;
  onElicitationInteraction?(
    interaction: ElicitationInteraction,
    signal: AbortSignal
  ): Promise<ElicitationResolution>;
}

/** Connected driver session bundle combining transport handle, negotiated capabilities, and ports. */
export interface NegotiatedWireDriverSession {
  readonly connection: WireConnectionHandle;
  readonly capabilities: NegotiatedAgentCapabilities;
  readonly ports: AgentSessionPorts;
}
