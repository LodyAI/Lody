/**
 * `@lody/shared/agent-domain` — Protocol-neutral V2-native Agent Domain layer.
 *
 * Exposes canonical domain types, events, interactions, capability ports, the pure
 * `AcpEntityStore` state machine, and the Loro CRDT `HistoryProjector` with zero
 * dependencies on `@agentclientprotocol/sdk` or `acp-extension-core`.
 */

export * from './types';
export * from './events';
export * from './interactions';
export * from './ports';
export * from './entity-store';
export * from './history-projector';
