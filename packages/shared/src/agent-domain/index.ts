/**
 * `@lody/shared/agent-domain` — Protocol-neutral V2-native Agent Domain layer.
 *
 * Exposes curated canonical domain types, events, capability ports, and the
 * pure `ForkCursorStore` with zero dependencies on `@agentclientprotocol/sdk`
 * or `acp-extension-core`.
 */

export {
  applyMetaKeyPatch,
  asAgentWireSessionId,
  childSessionScope,
  readLodyExtensionMeta,
  rootSessionScope,
  type AgentProtocolVersion,
  type AgentWireSessionId,
  type CanonicalDiff,
  type CanonicalFileChange,
  type DomainAuthMethod,
  type DomainAvailableCommand,
  type DomainConfigOption,
  type DomainConfigSelectChoice,
  type DomainContentBlock,
  type DomainEmbeddedResource,
  type DomainGoalControl,
  type DomainPlanDocument,
  type DomainPlanEntry,
  type DomainTerminalExitStatus,
  type DomainToolCallContentBlock,
  type DomainToolCallLocation,
  type DomainToolCallStatus,
  type DomainToolKind,
  type DomainUsageBreakdown,
  type DomainWorktreeProject,
  type RootSessionScope,
  type SessionScope,
} from './types';

export {
  INITIAL_SESSION_ACTIVITY_SNAPSHOT,
  areActivitySnapshotsEqual,
  type AdvisorySessionActivitySnapshot,
  type AgentDomainEvent,
  type BackgroundEntityRef,
  type DomainActivityChangedEvent,
  type DomainMessagePhase,
  type DomainMessageRole,
  type DomainMessageUpsertedEvent,
  type DomainRpcErrorInfo,
  type DomainStopReason,
  type IdleSessionActivitySnapshot,
  type SessionActivitySnapshot,
  type SessionActivityState,
  type SubmissionOutcome,
  type TerminalOutputChunkPayload,
} from './events';

export type {
  AgentPromptSubmission,
  AgentSessionPorts,
  CreateAgentSessionParams,
  DomainGoalControlResponse,
  DomainMcpServerConfig,
  DomainRateLimitsRequest,
  DomainSystemPromptInput,
  EstablishedAgentSession,
  ForkAgentSessionParams,
  LegacySessionModeState,
  LegacySessionModelState,
  NegotiatedAgentCapabilities,
  ResumeAgentSessionParams,
} from './ports';

export {
  applyForkCursorEvent,
  createForkCursorStore,
  resetSessionCursorsForReplay,
  resolveForkCursorId,
  type ForkCursorStore,
  type StoredCursorRecord,
} from './fork-cursor-store';

export {
  MAX_ENTITY_TERMINAL_TAIL_BYTES,
  applyDomainEventToEntityStore,
  beginUserMessageSubmission,
  clearAcpEntityStore,
  createAcpEntityStore,
  endUserMessageSubmission,
  getStoredCompaction,
  getStoredSubagent,
  getStoredTerminal,
  getStoredToolCall,
  isChildEntitySession,
  isKnownEntitySession,
  markActiveSubagentsDisconnected,
  registerSubmittedUserMessageId,
  resetSessionEntitiesForReplay,
  resolveEntityForkCursorId,
  resolveEntitySessionScope,
  setRootWireSession,
  type AcpEntityStore,
  type EntityStoreTransition,
  type StoredCompactionEntity,
  type StoredMessageEntity,
  type StoredSubagentEntity,
  type StoredSubagentStatus,
  type StoredTerminalSnapshot,
  type StoredToolCallEntity,
} from './entity-store';
