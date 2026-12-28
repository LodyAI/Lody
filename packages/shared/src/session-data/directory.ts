import { MemoryBindingSchema } from '../memory-provider';
import { normalizeSessionTurnInputConfig } from '../message-schemas';
import { SESSION_DIRECTORY_INPUT_CONFIG_KEYS, type SessionDirectoryScalars } from './domain';

// # Shallow directory projection
//
// A directory row carries enough to render the turn's index entry and to send
// with the correct sticky Role, without materializing the turn body. The scalar
// list and the send-config key list live in `domain.ts`; this module turns a
// shallow record (a Loro map's `getShallowValue()`, or a stored domain turn)
// into those fields so every adapter projects the same shape.

export const SESSION_DIRECTORY_SCALAR_KEYS = [
  'id',
  'role',
  'timestamp',
  'status',
  'read',
  'cancellationReason',
  'finished',
  'endedAt',
  'sendStatus',
  'userTurnId',
  'acpTurnId',
  'startedAt',
  'permissionWaitMs',
  'threadRoots',
] as const;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const VALID_DIRECTORY_ROLES = new Set(['user', 'assistant', 'system']);
const VALID_DIRECTORY_STATUSES = new Set([
  'prepared',
  'pending',
  'pending_apply',
  'delivery_unknown',
  'seen',
  'processing',
  'handled',
  'failed',
  'canceled',
]);

/** Shallow scalars from a record-shaped turn, or `undefined` when it has no id/role. */
export function pickDirectoryScalars(source: unknown): SessionDirectoryScalars | undefined {
  if (!record(source)) return undefined;
  const { id, role } = source;
  if (typeof id !== 'string' || typeof role !== 'string' || !VALID_DIRECTORY_ROLES.has(role))
    return undefined;
  const scalars: Record<string, unknown> = {
    id,
    role,
    timestamp: typeof source.timestamp === 'string' ? source.timestamp : '',
  };
  if (typeof source.status === 'string' && VALID_DIRECTORY_STATUSES.has(source.status))
    scalars.status = source.status;
  if (typeof source.read === 'boolean') scalars.read = source.read;
  if (source.cancellationReason === 'user_stop' || source.cancellationReason === 'machine_update')
    scalars.cancellationReason = source.cancellationReason;
  if (typeof source.finished === 'boolean') scalars.finished = source.finished;
  if (typeof source.endedAt === 'number' && Number.isFinite(source.endedAt))
    scalars.endedAt = source.endedAt;
  if (source.sendStatus === 'timeout') scalars.sendStatus = 'timeout';
  if (typeof source.userTurnId === 'string') scalars.userTurnId = source.userTurnId;
  if (typeof source.acpTurnId === 'string') scalars.acpTurnId = source.acpTurnId;
  if (typeof source.startedAt === 'number' && Number.isFinite(source.startedAt))
    scalars.startedAt = source.startedAt;
  if (typeof source.permissionWaitMs === 'number' && Number.isFinite(source.permissionWaitMs))
    scalars.permissionWaitMs = source.permissionWaitMs;
  if (typeof source.threadRoots === 'string' && source.threadRoots.length > 0)
    scalars.threadRoots = source.threadRoots;
  return scalars as SessionDirectoryScalars;
}

/**
 * The body-independent send configuration: the declared subset only, with the
 * selection/option collections normalized. Never the prompt or input blocks.
 */
export function pickDirectoryInputConfig(source: unknown): unknown {
  if (!record(source)) return undefined;
  const picked: Record<string, unknown> = {};
  for (const key of SESSION_DIRECTORY_INPUT_CONFIG_KEYS) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  if (picked.memory !== undefined && !MemoryBindingSchema.safeParse(picked.memory).success) {
    delete picked.memory;
  }
  let normalized: unknown;
  try {
    normalized = normalizeSessionTurnInputConfig({
      agentConfigId: picked.agentConfigId,
      memory: picked.memory,
      mcpServerIds: picked.mcpServerIds,
      configOptionValues: picked.configOptionValues,
      cliType: picked.cliType,
      agentType: picked.agentType,
    });
  } catch {
    normalized = undefined;
  }
  return record(normalized) ? { ...picked, ...normalized } : picked;
}
