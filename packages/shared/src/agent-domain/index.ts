/**
 * `@lody/shared/agent-domain` — Protocol-neutral V2-native Agent Domain layer.
 *
 * Exposes curated canonical domain types, events, interactions, capability ports,
 * and the pure `AcpEntityStore` state machine with zero dependencies on
 * `@agentclientprotocol/sdk` or `acp-extension-core`.
 */

export {
  applyMetaKeyPatch,
  asAgentWireSessionId,
  childSessionScope,
  clearPatch,
  patchFromWire,
  readLodyExtensionMeta,
  rootSessionScope,
  setPatch,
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
  type DomainModelUsageBreakdown,
  type DomainPlanDocument,
  type DomainPlanEntry,
  type DomainTerminalExitStatus,
  type DomainToolCallContentBlock,
  type DomainToolCallLocation,
  type DomainToolCallStatus,
  type DomainToolKind,
  type DomainUsageBreakdown,
  type Patch,
  type SessionScope,
} from './types';

export {
  INITIAL_SESSION_ACTIVITY_SNAPSHOT,
  areActivitySnapshotsEqual,
  type AgentDomainEvent,
  type BackgroundEntityRef,
  type DomainMessagePhase,
  type DomainMessageRole,
  type DomainRpcErrorInfo,
  type DomainStopReason,
  type SessionActivitySnapshot,
  type SessionActivityState,
  type SubmissionOutcome,
  type TerminalOutputChunkPayload,
} from './events';

export type {
  ElicitationFieldSchema,
  ElicitationInteraction,
  ElicitationResolution,
  PermissionInteraction,
  PermissionOptionChoice,
  PermissionResolution,
  PermissionSubject,
} from './interactions';

export type {
  AgentPromptSubmission,
  AgentSessionPorts,
  CancellationPort,
  ConfigOptionsDiscoveryPort,
  CreateAgentSessionParams,
  DomainMcpServerConfig,
  DomainSystemPromptInput,
  EstablishedAgentSession,
  GoalControlPort,
  NegotiatedAgentCapabilities,
  PromptSubmissionPort,
  RateLimitsPort,
  ResumeAgentSessionParams,
  SessionArchivePort,
  SessionConfigPort,
  SessionForkPort,
  SessionLifecyclePort,
  SessionTitleSyncPort,
} from './ports';

export {
  acknowledgePromptMessageId,
  applyDomainEvent,
  createAcpEntityStore,
  getForkCursorId,
  resetSessionForReplay,
  resolveForkCursorId,
  type AcpEntityStore,
  type SessionEntityPartition,
  type StoredCompactionEntity,
  type StoredCursorRecord,
  type StoredMessageEntity,
  type StoredSessionInfo,
  type StoredSubagentEntity,
  type StoredTerminalEntity,
  type StoredToolCallEntity,
} from './entity-store';
