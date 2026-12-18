import { remoteRepoKey } from './git-host';
import type { SessionId, WorkspaceId } from './ids';
import { sha256Hex } from './incremental-sha256';
import {
  ScheduleDefinitionSchema,
  ScheduledMessageSchema,
  scheduledMessagePrompt,
  ScheduleRegistryRowSchema,
  ScheduleTombstoneSchema,
  scheduleAgentHasRole,
  scheduleUsesElevatedPermissions,
  validateSchedulePrompt,
  type ScheduleDestination,
  type ScheduleDocument,
  type ScheduleRegistryRow,
} from './schedule-types';
import { validateScheduleTrigger } from './schedule-time';

export const SCHEDULE_DOC_PREFIX = 'schedule-';
export const getScheduleRoomId = (id: string): string => `${SCHEDULE_DOC_PREFIX}${id}`;
export const getScheduleIdFromRoomId = (id: string): string | undefined =>
  id.startsWith(SCHEDULE_DOC_PREFIX) && id.length > SCHEDULE_DOC_PREFIX.length
    ? id.slice(SCHEDULE_DOC_PREFIX.length)
    : undefined;
export const getLoroScheduleStreamId = (workspaceId: WorkspaceId, id: string): string =>
  `${workspaceId}:schedule:${id}`;
export const getScheduleRegistryFlockDocId = (workspaceId: WorkspaceId): string =>
  `${workspaceId}:sr`;
export const isScheduleRegistryFlockDocId = (id: string): boolean => /^[^:]+:sr$/.test(id);
export const scheduleRegistryKeys = {
  schedule: (id: string): string[] => ['schedule', id],
  runtime: (id: string, machineId: string): string[] => ['runtime', id, machineId],
  tombstone: (id: string): string[] => ['tombstone', id],
  manual: (id: string, requestId: string): string[] => ['manual', id, requestId],
};

/** Stable across object insertion order, on Node and every UI runtime. */
export function canonicalScheduleJson(value: unknown): string {
  const normalize = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(normalize);
    if (entry !== null && typeof entry === 'object')
      return Object.fromEntries(
        Object.entries(entry)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, normalize(v)])
      );
    return entry;
  };
  return JSON.stringify(normalize(value));
}
const digest = (value: unknown): string =>
  sha256Hex(new TextEncoder().encode(canonicalScheduleJson(value)));

export function scheduleDefinitionFingerprint(
  document: Pick<ScheduleDocument, 'definition' | 'prompt' | 'message'>
): string {
  const definition = ScheduleDefinitionSchema.parse(document.definition);
  validateScheduleTrigger(definition.trigger);
  if (definition.messageVersion === 1 && !document.message)
    throw new Error('Scheduled message payload is missing');
  if (document.message) {
    if (definition.mcpServerIds !== undefined)
      throw new Error('Scheduled messages store MCP selection in the message payload');
    if (scheduleAgentHasRole(definition.agent))
      throw new Error('Scheduled messages store Agent Role selection in the message payload');
    ScheduledMessageSchema.parse(document.message);
    const text = scheduledMessagePrompt(document.message);
    if (text !== document.prompt)
      throw new Error('Scheduled message text does not match its payload');
    if (text.trim()) validateSchedulePrompt(text);
    if (definition.trigger.kind !== 'once' || definition.destination.kind !== 'existing_session')
      throw new Error('Scheduled messages require a one-time trigger and an existing chat');
  } else validateSchedulePrompt(document.prompt);
  // Include identity and activation gates. Cosmetic title/timestamps don't
  // affect execution, and timeline appends must never invalidate a definition.
  const {
    title: _title,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    createdBy: _createdBy,
    ...execution
  } = definition;
  return digest({
    definition: execution,
    prompt: document.prompt,
    ...(document.message ? { message: document.message } : {}),
  });
}

export function buildScheduleRegistryRow(document: ScheduleDocument): ScheduleRegistryRow {
  const d = document.definition;
  const agentRoleId = document.message
    ? (document.message.agentRoleId ?? undefined)
    : d.agent.agentRoleId;
  const agentRoleSnapshot = document.message
    ? document.message.agentRoleSnapshot
    : d.agent.agentRoleSnapshot;
  return ScheduleRegistryRowSchema.parse({
    scheduleId: d.scheduleId,
    title: d.title,
    ownerId: d.ownerId,
    machineId: d.machineId,
    enabled: d.enabled,
    activationId: d.activationId,
    activeFrom: d.activeFrom,
    trigger: d.trigger,
    destination: d.destination,
    agentConfigId: d.agent.agentConfigId,
    ...(agentRoleId ? { agentRoleId } : {}),
    ...(agentRoleSnapshot ? { agentRoleSnapshot } : {}),
    projectKind: d.project?.kind,
    projectKey: d.project
      ? d.project.kind === 'local'
        ? d.project.localProjectId
        : d.project.kind === 'gitlab'
          ? remoteRepoKey(d.project.remoteRepo)
          : d.project.repoFullName
      : undefined,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    ...(document.message ? { scheduledMessage: true as const } : {}),
    elevatedPermissions: scheduleUsesElevatedPermissions(d.agent),
    definitionFingerprint: scheduleDefinitionFingerprint(document),
  });
}

export function scheduleRunKey(
  scheduleId: string,
  activationId: string,
  scheduledFor: number
): string {
  return digest([scheduleId, activationId, scheduledFor]);
}
export function manualScheduleRunKey(scheduleId: string, manualRunId: string): string {
  return digest([scheduleId, 'manual', manualRunId]);
}
/**
 * The chat this schedule owns for `own_session`. Derived, never stored: the
 * same schedule and epoch always name the same chat, so a retry, a restart or
 * a second device cannot create a duplicate, and "start a new chat" is only a
 * new epoch.
 */
export function scheduleOwnSessionId(scheduleId: string, epoch: number): SessionId {
  return uuidV8(['lody.schedule.v1', 'own-session', scheduleId, epoch]) as SessionId;
}

/** Activity id of the save that applies one edit proposal card: fixed per card, unique across cards. */
export function scheduleEditProposalActivityId(sessionId: string, proposalId: string): string {
  return uuidV8(['lody.schedule.v1', 'edit-proposal', sessionId, proposalId]);
}

function uuidV8(payload: unknown): string {
  // RFC 9562 UUIDv8 with a domain-separated SHA-256 payload.
  const bytes = digest(payload).slice(0, 32).split('');
  bytes[12] = '8';
  bytes[16] = ((parseInt(bytes[16]!, 16) & 3) | 8).toString(16);
  const hex = bytes.join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** One manual quota continuation for the exact failed Turn and quota window. */
export function quotaReservationIdentity(
  workspaceId: string,
  sessionId: string,
  resetAt: number,
  turnId: string
) {
  const identity = uuidV8([
    'lody.schedule.v1',
    'quota-continuation',
    workspaceId,
    sessionId,
    resetAt,
    turnId,
  ]);
  return {
    scheduleId: `qc3_${identity}`,
    activationId: uuidV8(['lody.schedule.v1', 'quota-activation', identity]),
    activityId: uuidV8(['lody.schedule.v1', 'quota-create', identity]),
  };
}

/**
 * Identifiers for one run. The turn and source entry are unique per run; the
 * Session is unique per run only for `new_session` — the other destinations
 * send every run into one chat.
 */
export function scheduleRunIds(
  runKey: string,
  target: { scheduleId: string; destination: ScheduleDestination }
): {
  sessionId: SessionId;
  userTurnId: string;
  sourceEntryId: string;
} {
  const id = (purpose: string): string => uuidV8(['lody.schedule.v1', purpose, runKey]);
  const sessionId =
    target.destination.kind === 'own_session'
      ? scheduleOwnSessionId(target.scheduleId, target.destination.epoch)
      : target.destination.kind === 'existing_session'
        ? (target.destination.sessionId as SessionId)
        : (id('session') as SessionId);
  return { sessionId, userTurnId: id('turn'), sourceEntryId: id('source') };
}

export type ScheduleRegistryScanRow = { key: readonly unknown[]; value?: unknown };
export function readScheduleRegistryRows(
  scanned: Iterable<ScheduleRegistryScanRow>
): ScheduleRegistryRow[] {
  const rows = new Map<string, ScheduleRegistryRow>();
  const deleted = new Set<string>();
  for (const entry of scanned) {
    if (entry.key.length !== 2 || typeof entry.key[1] !== 'string') continue;
    if (entry.key[0] === 'tombstone' && ScheduleTombstoneSchema.safeParse(entry.value).success)
      deleted.add(entry.key[1]);
    if (entry.key[0] !== 'schedule') continue;
    const result = ScheduleRegistryRowSchema.safeParse(entry.value);
    if (result.success && result.data.scheduleId === entry.key[1])
      rows.set(entry.key[1], result.data);
  }
  return [...rows.values()].filter((row) => !deleted.has(row.scheduleId));
}

/** Purge/export discovery includes tombstones, but never grants execution. */
export function collectScheduleIds(
  roomIds: Iterable<string>,
  rows: Iterable<ScheduleRegistryScanRow>
): string[] {
  const ids = new Set<string>();
  for (const room of roomIds) {
    const id = getScheduleIdFromRoomId(room);
    if (id) ids.add(id);
  }
  for (const row of rows) {
    if (
      (row.key[0] === 'schedule' || row.key[0] === 'tombstone') &&
      typeof row.key[1] === 'string' &&
      row.key[1]
    )
      ids.add(row.key[1]);
  }
  return [...ids].sort();
}
