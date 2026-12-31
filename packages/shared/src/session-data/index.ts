export * from './types';
export * from './history-patches';
export { type SessionSnapshot, type SessionSnapshotService } from './snapshot';
export * from './domain';
export {
  applyMarkTurnSeen,
  applyOpenAssistantTurn,
  applyRespondPermission,
  applyResumeAssistant,
  createAssistantTurn,
  markTurnSeenBlocked,
  resolveEditableTail,
  planEditableTailReplacement,
  EditableTailRefusedError,
  type EditableTail,
  type EditableTailTurn,
} from './planner';
export {
  pageVisibleTranscript,
  type VisibleTranscriptPage,
  type VisibleTranscriptRequest,
} from './visible-transcript';

export { createLoroSessionData, type LoroSessionData, type LoroSessionDataOptions } from './loro';
export {
  createRemoteLoroHistoryReader,
  readRemoteHistoryTranscript,
  readRemoteLatestGoal,
  type RemoteListField,
  type RemoteLoroHistoryPort,
  type RemotePathChange,
  type RemotePathEvent,
} from './remote-loro';
export {
  createRemoteControlState,
  createRemoteHistoryCommands,
  diffJson,
  RemoteWriteConflictError,
  RemoteWriteIndeterminateError,
  RemoteWriteRejectedError,
  shareObservation,
  type RemoteControlState,
  type RemotePatchOp,
  type RemotePatchPrecondition,
  type RemoteSessionDocPort,
} from './remote-document';
export { engineDocSchemaFromMirror } from './engine-doc-schema';
export {
  createRoostHistoryReader,
  createRoostSessionData,
  projectRoostSegments,
  createRoostDirectoryRow,
  ROOST_CLEAR_FIELDS_KEY,
  type RoostHistoryChange,
  type RoostHistoryObservation,
  type RoostHistoryPort,
  type RoostHistorySegment,
  type RoostSessionData,
  type RoostSessionDataOptions,
} from './roost';
export {
  ROOST_MESSAGE_STATE_FORMAT,
  RoostMessageStatePatchSchema,
  RoostMessageStateDeltaSchema,
  applyRoostMessageState,
  parseRoostPermissionResponse,
  collectPendingPermissionRequestIds,
  applyRoostPermissionResponses,
  projectRoostEntry,
  isValidEncryptedProposalOutcomeUpdate,
  preservesImmutableEncryptedUserFields,
  sanitizeInheritedInvalidRoostFields,
  isValidRoostBusinessId,
  isValidRoostPrimaryContent,
  selectAuthoritativeRoostPrimary,
  isValidRoostDispatchScalars,
  jsonStringifyRoostSafe,
  normalizeRoostSessionEntry,
  stripMutableUserTurnFields,
  type RoostMessageStatePatch,
  type RoostMessageStateDelta,
  type RoostPermissionResponseRecord,
} from './roost-message-state';

export * from './history-import';

export {
  applyHistoryAction,
  planHistoryAction,
  historyActionTarget,
  type HistoryAction,
} from './history-actions';

export {
  isActivePermissionEntry,
  canAttachPermissionToEntry,
  findFallbackPermissionTargetIndex,
  type PermissionRequestTarget,
  type PermissionTargetCandidate,
} from './permission-request';

export {
  findProgressMessageId,
  getOperationProgressTurnId,
  getOperationProgressTargetKey,
  buildOperationProgressContent,
  mergeOperationProgressContent,
  type OperationProgressStatusByTarget,
} from './operation-progress';

export {
  readLatestTurn,
  readLatestUserId,
  readSessionHistory,
  readSessionHistoryMetadata,
  assistantTurnIdCandidates,
  selectTurnOutput,
} from './read';
export {
  SESSION_DIRECTORY_SCALAR_KEYS,
  pickDirectoryScalars,
  pickDirectoryInputConfig,
} from './directory';

export {
  assistantWorkEnd,
  isAssistantTurnFinished,
  markAssistantTurnFinished,
} from './assistant-finalize';
export * from './token-usage';

export {
  summarizeHistoryQuery,
  historyQueryRow,
  selectTranscriptHistoryPositions,
  selectTranscriptTail,
  selectHistoryActionRows,
  selectAgentHistoryRows,
  type HistoryQueryRow,
} from './history-selection';
