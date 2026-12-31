import {
  METHOD_AGENT_DELETE,
  METHOD_AGENT_RENAME,
  METHOD_AGENT_SELECT_SESSION_MODEL,
  METHOD_AUTOMATION_CANCEL,
  METHOD_AUTOMATION_CONFIGURE,
  METHOD_CATALOG_CREATE,
  METHOD_CATALOG_DELETE,
  METHOD_CATALOG_UPDATE,
  METHOD_PROJECT_ADD,
  METHOD_PROJECT_ARCHIVE,
  METHOD_PROJECT_ENABLE,
  METHOD_PROJECT_REMOVE,
  METHOD_PROJECT_STOP,
  METHOD_PROVIDER_AUTHENTICATE,
  METHOD_PROVIDER_INSTALL,
  METHOD_PROVIDER_PROBE,
  METHOD_SCHEDULE_RUN,
  METHOD_SCHEDULE_SAVE,
  METHOD_SESSION_BATCH,
  METHOD_SESSION_CREATE,
  METHOD_SESSION_CREATE_TAB,
  METHOD_SESSION_DELETE,
  METHOD_SESSION_NEW_CHILD,
  METHOD_SESSION_RENAME,
  METHOD_SESSION_SET_ARCHIVED,
  METHOD_SESSION_SET_PINNED,
  METHOD_SETTINGS_CHANGE
} from '@lody/shared/app-server-wire'
import type {
  CanonicalAgentDeleteCommandResult,
  CanonicalAgentRenameCommandResult,
  CanonicalAgentSelectSessionModelCommandResult,
  CanonicalAutomationCancelCommandResult,
  CanonicalAutomationConfigureCommandResult,
  CanonicalCatalogCreateCommandResult,
  CanonicalCatalogDeleteCommandResult,
  CanonicalCatalogEntityKind,
  CanonicalCatalogUpdateCommandResult,
  CanonicalProjectAddCommandResult,
  CanonicalProjectArchiveCommandResult,
  CanonicalProjectEnableCommandResult,
  CanonicalProjectRemoveCommandResult,
  CanonicalProjectStopCommandResult,
  CanonicalProviderAuthenticateCommandResult,
  CanonicalProviderInstallCommandResult,
  CanonicalProviderProbeCommandResult,
  CanonicalScheduleRunCommandResult,
  CanonicalScheduleSaveCommandResult,
  CanonicalSessionBatchCommandResult,
  CanonicalSessionBatchItemOutcome,
  CanonicalSessionBatchOp,
  CanonicalSessionCreateCommandResult,
  CanonicalSessionCreateTabCommandResult,
  CanonicalSessionDeleteCommandResult,
  CanonicalSessionNewChildCommandResult,
  CanonicalSessionRenameCommandResult,
  CanonicalSessionSetArchivedCommandResult,
  CanonicalSessionSetPinnedCommandResult,
  CanonicalSettingsChangeCommandResult,
  CanonicalWorkspaceCommandTransport
} from '@lody/components/providers/canonical-app-server-registry'
import {
  CanonicalClientError,
  isNonEmptyString,
  isNonNegativeInt,
  isPlainRecord,
  type ExecuteCanonicalCommandFn
} from './errors-and-validation'

const SESSION_BATCH_OPS: ReadonlySet<string> = new Set<string>([
  'archive',
  'unarchive',
  'pin',
  'unpin',
  'delete',
  'markRead',
  'markUnread'
])

const CATALOG_ENTITY_KINDS: ReadonlySet<string> = new Set<string>([
  'mcp',
  'role',
  'shortcut',
  'pinSection',
  'projectGroup',
  'gitCommitIdentity'
])

function parseSessionCreateResult(raw: unknown): CanonicalSessionCreateCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.sessionId) || typeof raw.created !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/create result')
  }
  return { sessionId: raw.sessionId, created: raw.created }
}

function parseSessionRenameResult(raw: unknown): CanonicalSessionRenameCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.sessionId) ||
    typeof raw.title !== 'string' ||
    !isNonNegativeInt(raw.revision)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/rename result')
  }
  return { sessionId: raw.sessionId, title: raw.title, revision: raw.revision }
}

function parseSessionSetArchivedResult(raw: unknown): CanonicalSessionSetArchivedCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.sessionId) ||
    typeof raw.archived !== 'boolean' ||
    !isNonNegativeInt(raw.revision)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/setArchived result')
  }
  return { sessionId: raw.sessionId, archived: raw.archived, revision: raw.revision }
}

function parseSessionSetPinnedResult(raw: unknown): CanonicalSessionSetPinnedCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.sessionId) ||
    typeof raw.pinned !== 'boolean' ||
    !isNonNegativeInt(raw.revision) ||
    (raw.pinSectionId !== undefined && typeof raw.pinSectionId !== 'string')
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/setPinned result')
  }
  return {
    sessionId: raw.sessionId,
    pinned: raw.pinned,
    ...(typeof raw.pinSectionId === 'string' ? { pinSectionId: raw.pinSectionId } : {}),
    revision: raw.revision
  }
}

function parseSessionDeleteResult(raw: unknown): CanonicalSessionDeleteCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.sessionId) || typeof raw.deleted !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/delete result')
  }
  return { sessionId: raw.sessionId, deleted: raw.deleted }
}

function parseSessionBatchResult(raw: unknown): CanonicalSessionBatchCommandResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.op !== 'string' ||
    !SESSION_BATCH_OPS.has(raw.op) ||
    !Array.isArray(raw.outcomes)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/batch result')
  }
  const outcomes: CanonicalSessionBatchItemOutcome[] = []
  for (const item of raw.outcomes) {
    if (
      !isPlainRecord(item) ||
      !isNonEmptyString(item.sessionId) ||
      typeof item.applied !== 'boolean' ||
      (item.errorCode !== undefined && typeof item.errorCode !== 'string')
    ) {
      throw new CanonicalClientError('invalidRequest', 'Malformed session/batch outcome')
    }
    outcomes.push({
      sessionId: item.sessionId,
      applied: item.applied,
      ...(typeof item.errorCode === 'string' ? { errorCode: item.errorCode } : {})
    })
  }
  return { op: raw.op as CanonicalSessionBatchOp, outcomes }
}

function parseSessionCreateTabResult(raw: unknown): CanonicalSessionCreateTabCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.parentSessionId) ||
    !isNonEmptyString(raw.tabSessionId) ||
    typeof raw.created !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/createTab result')
  }
  return {
    parentSessionId: raw.parentSessionId,
    tabSessionId: raw.tabSessionId,
    created: raw.created
  }
}

function parseSessionNewChildResult(raw: unknown): CanonicalSessionNewChildCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.parentSessionId) ||
    !isNonEmptyString(raw.childSessionId) ||
    typeof raw.created !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed session/newChild result')
  }
  return {
    parentSessionId: raw.parentSessionId,
    childSessionId: raw.childSessionId,
    created: raw.created
  }
}

function parseSettingsChangeResult(raw: unknown): CanonicalSettingsChangeCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.scope) ||
    !isNonEmptyString(raw.version) ||
    typeof raw.applied !== 'boolean' ||
    (raw.targetId !== undefined && typeof raw.targetId !== 'string')
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed settings/change result')
  }
  return {
    scope: raw.scope,
    ...(typeof raw.targetId === 'string' ? { targetId: raw.targetId } : {}),
    version: raw.version,
    applied: raw.applied
  }
}

function parseScheduleSaveResult(raw: unknown): CanonicalScheduleSaveCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.scheduleId) ||
    !isNonNegativeInt(raw.contentRevision) ||
    !isNonEmptyString(raw.activationId) ||
    typeof raw.saved !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed schedule/save result')
  }
  return {
    scheduleId: raw.scheduleId,
    contentRevision: raw.contentRevision,
    activationId: raw.activationId,
    saved: raw.saved
  }
}

function parseScheduleRunResult(raw: unknown): CanonicalScheduleRunCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.scheduleId) ||
    !isNonEmptyString(raw.runId) ||
    typeof raw.accepted !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed schedule/run result')
  }
  return {
    scheduleId: raw.scheduleId,
    runId: raw.runId,
    accepted: raw.accepted
  }
}

function parseAutomationConfigureResult(raw: unknown): CanonicalAutomationConfigureCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.sessionId) ||
    !isNonEmptyString(raw.optionKey) ||
    !isNonNegativeInt(raw.revision)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed automation/configure result')
  }
  return {
    sessionId: raw.sessionId,
    optionKey: raw.optionKey,
    revision: raw.revision
  }
}

function parseAutomationCancelResult(raw: unknown): CanonicalAutomationCancelCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.waitId) || typeof raw.canceled !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed automation/cancel result')
  }
  return { waitId: raw.waitId, canceled: raw.canceled }
}

function parseProviderInstallResult(raw: unknown): CanonicalProviderInstallCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.jobId) || !isNonEmptyString(raw.stage)) {
    throw new CanonicalClientError('invalidRequest', 'Malformed provider/install result')
  }
  return { jobId: raw.jobId, stage: raw.stage }
}

function parseProviderProbeResult(raw: unknown): CanonicalProviderProbeCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.agentConfigId) ||
    !isNonEmptyString(raw.stage) ||
    (raw.version !== undefined && typeof raw.version !== 'string')
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed provider/probe result')
  }
  return {
    agentConfigId: raw.agentConfigId,
    stage: raw.stage,
    ...(typeof raw.version === 'string' ? { version: raw.version } : {})
  }
}

function parseProviderAuthenticateResult(raw: unknown): CanonicalProviderAuthenticateCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.attemptId) || !isNonEmptyString(raw.stage)) {
    throw new CanonicalClientError('invalidRequest', 'Malformed provider/authenticate result')
  }
  return { attemptId: raw.attemptId, stage: raw.stage }
}

function parseCatalogCreateResult(raw: unknown): CanonicalCatalogCreateCommandResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.kind !== 'string' ||
    !CATALOG_ENTITY_KINDS.has(raw.kind) ||
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.version)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed catalog/create result')
  }
  return { kind: raw.kind as CanonicalCatalogEntityKind, id: raw.id, version: raw.version }
}

function parseCatalogUpdateResult(raw: unknown): CanonicalCatalogUpdateCommandResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.kind !== 'string' ||
    !CATALOG_ENTITY_KINDS.has(raw.kind) ||
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.version)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed catalog/update result')
  }
  return { kind: raw.kind as CanonicalCatalogEntityKind, id: raw.id, version: raw.version }
}

function parseCatalogDeleteResult(raw: unknown): CanonicalCatalogDeleteCommandResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.kind !== 'string' ||
    !CATALOG_ENTITY_KINDS.has(raw.kind) ||
    !isNonEmptyString(raw.id) ||
    typeof raw.deleted !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed catalog/delete result')
  }
  return { kind: raw.kind as CanonicalCatalogEntityKind, id: raw.id, deleted: raw.deleted }
}

function parseProjectAddResult(raw: unknown): CanonicalProjectAddCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.projectId) || typeof raw.added !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed project/add result')
  }
  return { projectId: raw.projectId, added: raw.added }
}

function parseProjectRemoveResult(raw: unknown): CanonicalProjectRemoveCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.projectId) || typeof raw.removed !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed project/remove result')
  }
  return { projectId: raw.projectId, removed: raw.removed }
}

function parseProjectArchiveResult(raw: unknown): CanonicalProjectArchiveCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.projectId) ||
    typeof raw.archived !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed project/archive result')
  }
  return { projectId: raw.projectId, archived: raw.archived }
}

function parseProjectEnableResult(raw: unknown): CanonicalProjectEnableCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.projectId) || typeof raw.enabled !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed project/enable result')
  }
  return { projectId: raw.projectId, enabled: raw.enabled }
}

function parseProjectStopResult(raw: unknown): CanonicalProjectStopCommandResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.projectId) || typeof raw.stopped !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed project/stop result')
  }
  return { projectId: raw.projectId, stopped: raw.stopped }
}

function parseAgentRenameResult(raw: unknown): CanonicalAgentRenameCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.agentConfigId) ||
    typeof raw.name !== 'string' ||
    !isNonNegativeInt(raw.revision)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed agent/rename result')
  }
  return { agentConfigId: raw.agentConfigId, name: raw.name, revision: raw.revision }
}

function parseAgentDeleteResult(raw: unknown): CanonicalAgentDeleteCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.agentConfigId) ||
    typeof raw.deleted !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed agent/delete result')
  }
  return { agentConfigId: raw.agentConfigId, deleted: raw.deleted }
}

function parseAgentSelectSessionModelResult(
  raw: unknown
): CanonicalAgentSelectSessionModelCommandResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.sessionId) ||
    (raw.agentConfigId !== undefined && typeof raw.agentConfigId !== 'string') ||
    (raw.modelId !== undefined && typeof raw.modelId !== 'string') ||
    (raw.modeId !== undefined && typeof raw.modeId !== 'string')
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed agent/selectSessionModel result')
  }
  return {
    sessionId: raw.sessionId,
    ...(typeof raw.agentConfigId === 'string' ? { agentConfigId: raw.agentConfigId } : {}),
    ...(typeof raw.modelId === 'string' ? { modelId: raw.modelId } : {}),
    ...(typeof raw.modeId === 'string' ? { modeId: raw.modeId } : {})
  }
}

export function createCanonicalWorkspaceCommandTransport(
  workspaceId: string,
  executeCanonicalCommand: ExecuteCanonicalCommandFn
): CanonicalWorkspaceCommandTransport {
  return {
    createSession(params, signal) {
      return executeCanonicalCommand(
        METHOD_SESSION_CREATE,
        {
          workspaceId,
          machineId: params.machineId,
          sessionId: params.sessionId,
          title: params.title,
          ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
          ...(params.agentConfigId !== undefined ? { agentConfigId: params.agentConfigId } : {}),
          ...(params.baseBranch !== undefined ? { baseBranch: params.baseBranch } : {})
        },
        signal ? { signal } : undefined,
        parseSessionCreateResult
      )
    },
    renameSession(params, signal) {
      return executeCanonicalCommand(
        METHOD_SESSION_RENAME,
        {
          workspaceId,
          sessionId: params.sessionId,
          title: params.title,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseSessionRenameResult
      )
    },
    setSessionArchived(params, signal) {
      return executeCanonicalCommand(
        METHOD_SESSION_SET_ARCHIVED,
        {
          workspaceId,
          sessionId: params.sessionId,
          archived: params.archived,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseSessionSetArchivedResult
      )
    },
    setSessionPinned(params, signal) {
      return executeCanonicalCommand(
        METHOD_SESSION_SET_PINNED,
        {
          workspaceId,
          sessionId: params.sessionId,
          pinned: params.pinned,
          ...(params.pinSectionId !== undefined ? { pinSectionId: params.pinSectionId } : {}),
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseSessionSetPinnedResult
      )
    },
    deleteSession(params, signal) {
      return executeCanonicalCommand(
        METHOD_SESSION_DELETE,
        {
          workspaceId,
          sessionId: params.sessionId,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseSessionDeleteResult
      )
    },
    batchSessions(params, signal) {
      if (params.sessionIds.length === 0 || params.sessionIds.length > 128) {
        return Promise.reject(
          new CanonicalClientError(
            'invalidRequest',
            'session/batch requires between 1 and 128 sessionIds'
          )
        )
      }
      if (new Set(params.sessionIds).size !== params.sessionIds.length) {
        return Promise.reject(
          new CanonicalClientError('invalidRequest', 'session/batch requires unique sessionIds')
        )
      }
      return executeCanonicalCommand(
        METHOD_SESSION_BATCH,
        {
          workspaceId,
          op: params.op,
          sessionIds: [...params.sessionIds],
          ...(params.requestId !== undefined ? { requestId: params.requestId } : {})
        },
        signal ? { signal } : undefined,
        parseSessionBatchResult
      )
    },
    createSessionTab(params, signal) {
      if (params.parentSessionId === params.tabSessionId) {
        return Promise.reject(
          new CanonicalClientError(
            'invalidRequest',
            'session/createTab tabSessionId cannot equal parentSessionId'
          )
        )
      }
      return executeCanonicalCommand(
        METHOD_SESSION_CREATE_TAB,
        {
          workspaceId,
          parentSessionId: params.parentSessionId,
          tabSessionId: params.tabSessionId,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.agentConfigId !== undefined ? { agentConfigId: params.agentConfigId } : {})
        },
        signal ? { signal } : undefined,
        parseSessionCreateTabResult
      )
    },
    createChildSession(params, signal) {
      if (params.parentSessionId === params.childSessionId) {
        return Promise.reject(
          new CanonicalClientError(
            'invalidRequest',
            'session/newChild childSessionId cannot equal parentSessionId'
          )
        )
      }
      return executeCanonicalCommand(
        METHOD_SESSION_NEW_CHILD,
        {
          workspaceId,
          parentSessionId: params.parentSessionId,
          childSessionId: params.childSessionId,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.agentConfigId !== undefined ? { agentConfigId: params.agentConfigId } : {})
        },
        signal ? { signal } : undefined,
        parseSessionNewChildResult
      )
    },
    changeSettings(params, signal) {
      return executeCanonicalCommand(
        METHOD_SETTINGS_CHANGE,
        {
          workspaceId,
          scope: params.scope,
          ...(params.targetId !== undefined ? { targetId: params.targetId } : {}),
          ...(params.expectedVersion !== undefined
            ? { expectedVersion: params.expectedVersion }
            : {}),
          changes: params.changes
        },
        signal ? { signal } : undefined,
        parseSettingsChangeResult
      )
    },
    saveSchedule(params, signal) {
      return executeCanonicalCommand(
        METHOD_SCHEDULE_SAVE,
        {
          workspaceId,
          scheduleId: params.scheduleId,
          requestId: params.requestId,
          ...(params.expectedContentRevision !== undefined
            ? { expectedContentRevision: params.expectedContentRevision }
            : {}),
          ...(params.expectedActivationId !== undefined
            ? { expectedActivationId: params.expectedActivationId }
            : {}),
          draft: params.draft
        },
        signal ? { signal } : undefined,
        parseScheduleSaveResult
      )
    },
    runSchedule(params, signal) {
      return executeCanonicalCommand(
        METHOD_SCHEDULE_RUN,
        {
          workspaceId,
          scheduleId: params.scheduleId,
          requestId: params.requestId,
          ...(params.expectedContentRevision !== undefined
            ? { expectedContentRevision: params.expectedContentRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseScheduleRunResult
      )
    },
    configureAutomation(params, signal) {
      return executeCanonicalCommand(
        METHOD_AUTOMATION_CONFIGURE,
        {
          workspaceId,
          sessionId: params.sessionId,
          optionKey: params.optionKey,
          value: params.value,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseAutomationConfigureResult
      )
    },
    cancelAutomation(params, signal) {
      return executeCanonicalCommand(
        METHOD_AUTOMATION_CANCEL,
        {
          workspaceId,
          waitId: params.waitId,
          ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {})
        },
        signal ? { signal } : undefined,
        parseAutomationCancelResult,
        { control: true }
      )
    },
    installProvider(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROVIDER_INSTALL,
        {
          workspaceId,
          machineId: params.machineId,
          providerKind: params.providerKind,
          ...(params.targetVersion !== undefined ? { targetVersion: params.targetVersion } : {}),
          requestId: params.requestId
        },
        signal ? { signal } : undefined,
        parseProviderInstallResult
      )
    },
    probeProvider(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROVIDER_PROBE,
        {
          workspaceId,
          machineId: params.machineId,
          agentConfigId: params.agentConfigId,
          ...(params.requestId !== undefined ? { requestId: params.requestId } : {})
        },
        signal ? { signal } : undefined,
        parseProviderProbeResult
      )
    },
    authenticateProvider(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROVIDER_AUTHENTICATE,
        {
          workspaceId,
          machineId: params.machineId,
          agentConfigId: params.agentConfigId,
          flow: params.flow,
          requestId: params.requestId
        },
        signal ? { signal } : undefined,
        parseProviderAuthenticateResult
      )
    },
    createCatalogEntity(params, signal) {
      return executeCanonicalCommand(
        METHOD_CATALOG_CREATE,
        {
          workspaceId,
          kind: params.kind,
          id: params.id,
          fields: params.fields
        },
        signal ? { signal } : undefined,
        parseCatalogCreateResult
      )
    },
    updateCatalogEntity(params, signal) {
      return executeCanonicalCommand(
        METHOD_CATALOG_UPDATE,
        {
          workspaceId,
          kind: params.kind,
          id: params.id,
          expectedVersion: params.expectedVersion,
          fields: params.fields
        },
        signal ? { signal } : undefined,
        parseCatalogUpdateResult
      )
    },
    deleteCatalogEntity(params, signal) {
      return executeCanonicalCommand(
        METHOD_CATALOG_DELETE,
        {
          workspaceId,
          kind: params.kind,
          id: params.id,
          expectedVersion: params.expectedVersion
        },
        signal ? { signal } : undefined,
        parseCatalogDeleteResult
      )
    },
    addProject(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROJECT_ADD,
        {
          workspaceId,
          machineId: params.machineId,
          ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
          ...(params.displayName !== undefined ? { displayName: params.displayName } : {}),
          ...(params.selectionToken !== undefined ? { selectionToken: params.selectionToken } : {})
        },
        signal ? { signal } : undefined,
        parseProjectAddResult
      )
    },
    removeProject(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROJECT_REMOVE,
        {
          workspaceId,
          machineId: params.machineId,
          projectId: params.projectId
        },
        signal ? { signal } : undefined,
        parseProjectRemoveResult
      )
    },
    archiveProject(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROJECT_ARCHIVE,
        {
          workspaceId,
          machineId: params.machineId,
          projectId: params.projectId,
          archived: params.archived
        },
        signal ? { signal } : undefined,
        parseProjectArchiveResult
      )
    },
    enableProject(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROJECT_ENABLE,
        {
          workspaceId,
          machineId: params.machineId,
          projectId: params.projectId,
          enabled: params.enabled
        },
        signal ? { signal } : undefined,
        parseProjectEnableResult
      )
    },
    stopProject(params, signal) {
      return executeCanonicalCommand(
        METHOD_PROJECT_STOP,
        {
          workspaceId,
          machineId: params.machineId,
          projectId: params.projectId
        },
        signal ? { signal } : undefined,
        parseProjectStopResult
      )
    },
    renameAgent(params, signal) {
      return executeCanonicalCommand(
        METHOD_AGENT_RENAME,
        {
          workspaceId,
          machineId: params.machineId,
          agentConfigId: params.agentConfigId,
          name: params.name,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseAgentRenameResult
      )
    },
    deleteAgent(params, signal) {
      return executeCanonicalCommand(
        METHOD_AGENT_DELETE,
        {
          workspaceId,
          machineId: params.machineId,
          agentConfigId: params.agentConfigId,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {})
        },
        signal ? { signal } : undefined,
        parseAgentDeleteResult
      )
    },
    selectSessionModel(params, signal) {
      return executeCanonicalCommand(
        METHOD_AGENT_SELECT_SESSION_MODEL,
        {
          workspaceId,
          sessionId: params.sessionId,
          runConfig: params.runConfig
        },
        signal ? { signal } : undefined,
        parseAgentSelectSessionModelResult
      )
    }
  }
}
