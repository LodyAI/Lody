import { z } from 'zod';
import type { MachineId, SessionId } from './index';
import type { SessionStatus } from './schema';

/**
 * The workspace liveness channel. It is a SHARED, SERIAL delivery budget: one ephemeral
 * transport per workspace, one update in flight, and a FIFO that neither coalesces nor
 * prioritizes the machine heartbeat. A writer that outruns the network therefore delays
 * the heartbeat, whose `updatedAt` is stamped at creation rather than at send, so it can
 * arrive already past {@link LODY_PRESENCE_TTL_MS} and read as offline while the room
 * still reports `joined`.
 *
 * Publish only small, low-frequency liveness state here. Drive writes from a timer, a
 * lifecycle transition, or a user navigation — never from a stream/progress/chunk
 * callback — and keep every field size-bounded below.
 * Bounds and rationale: `specs/loro-ephemeral-presence-channel.md`.
 */
export const LODY_PRESENCE_CHANNEL = 'presence';
export const LODY_PRESENCE_TTL_MS = 90_000;
export const LODY_PRESENCE_HEARTBEAT_MS = 30_000;
/** Upper bound for any free-text presence detail; presence is not a transcript store. */
export const LODY_PRESENCE_DETAIL_MAX_LENGTH = 280;

export type LodyPresenceInstanceId = string & { __brand: 'LodyPresenceInstanceId' };

export type LodyMachinePresenceResources = {
  cp: number;
  cc: number;
  mu: number;
  mt: number;
  df?: number;
  dt?: number;
};

export type LodyMachinePresenceState = {
  kind: 'machine';
  machineId: MachineId;
  instanceId: LodyPresenceInstanceId;
  updatedAt: number;
  r?: LodyMachinePresenceResources;
};

export type LodySessionPresenceState = {
  kind: 'session';
  sessionId: SessionId;
  machineId: MachineId;
  instanceId: LodyPresenceInstanceId;
  status: Exclude<SessionStatus, { type: 'idle' }>;
  updatedAt: number;
  /** Whole non-negative seconds since the daemon's last visible output, relative to `updatedAt`. */
  o?: number;
};

/**
 * "User U is currently viewing session S" — published by the UI while a
 * session view is mounted and the page is visible, actively deleted on
 * switch/hide/unload (TTL is only the crash fallback). Consumed by the owning
 * machine's PR poller for activity-aware scheduling, and later by other
 * members' UIs ("colleague is viewing this session"). One entry per app
 * instance; unique key = (userId, instanceId), `sessionId` replaced in place.
 */
export type LodySessionViewingPresenceState = {
  kind: 'session-viewing';
  /** Auth user id of the viewer (shared has no branded UserId type). */
  userId: string;
  instanceId: LodyPresenceInstanceId;
  sessionId: SessionId;
  /** When viewing of this session started (epoch ms, server clock). */
  since: number;
  updatedAt: number;
};

/**
 * "User U has a focused Lody desktop window" — published only by the Electron
 * renderer while its window is visible and focused, and only when that desktop's
 * own setting allows it. A Host that finishes a turn for U skips the mobile push
 * while a fresh entry exists. Written on focus transitions (debounced) and the
 * shared 30s heartbeat, actively deleted on blur/hide/teardown; the TTL is only
 * the crash fallback. One entry per app instance.
 */
export type LodyDesktopForegroundPresenceState = {
  kind: 'desktop-foreground';
  /** Auth user id of the desktop's signed-in account. */
  userId: string;
  instanceId: LodyPresenceInstanceId;
  updatedAt: number;
};

export type LodyPresenceState =
  | LodyMachinePresenceState
  | LodySessionPresenceState
  | LodySessionViewingPresenceState
  | LodyDesktopForegroundPresenceState;
export type LodyPresenceStateMap = Record<string, LodyPresenceState>;

// Loro values (docs and the ephemeral store) cannot represent `undefined`:
// optional fields written as undefined come back as null after the wasm
// roundtrip. Strip null/undefined-valued keys before validation, otherwise a
// status like `{type:'initializing', stage:null}` fails the schema and the
// whole presence entry is silently dropped by every consumer.
const omitNullValues = (value: unknown): unknown => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || entry === undefined) continue;
    out[key] = entry;
  }
  return out;
};

const ActiveSessionStatusSchema = z.preprocess(
  omitNullValues,
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('running'),
      activity: z.enum(['image_generation']).optional(),
      // Optional so an older running parser strips it and keeps `{ type: 'running' }`.
      // Do not encode this as `activity`: an unknown activity enum drops the entry.
      phase: z.literal('finalizing').optional(),
    }),
    z.object({
      type: z.literal('requestPermission'),
    }),
    z.object({
      type: z.literal('initializing'),
      stage: z.enum(['git-clone', 'managed-runtime', 'acp', 'resuming']).optional(),
      // Presence is a liveness channel, not a data path: every field is size-bounded so
      // no producer can inflate the presence document. See
      // specs/loro-ephemeral-presence-channel.md.
      detail: z.string().max(LODY_PRESENCE_DETAIL_MAX_LENGTH).optional(),
    }),
  ])
);

const PresenceInstanceIdSchema = z
  .string()
  .min(1)
  .transform((value) => {
    return value as LodyPresenceInstanceId;
  });

const PresenceMachineResourcesSchema = z.preprocess(
  omitNullValues,
  z
    .object({
      cp: z.number().int().min(0),
      cc: z.number().int().min(1),
      mu: z.number().int().min(0),
      mt: z.number().int().min(1),
      df: z.number().int().min(0).optional(),
      dt: z.number().int().min(1).optional(),
    })
    .refine((value) => (value.df === undefined) === (value.dt === undefined), {
      message: 'Disk free and total must be paired',
    })
);

const sanitizeMachinePresenceInput = (value: unknown): unknown => {
  const cleaned = omitNullValues(value);
  if (typeof cleaned !== 'object' || cleaned === null || Array.isArray(cleaned)) return cleaned;
  const record = cleaned as Record<string, unknown>;
  if (!('r' in record)) return record;
  const parsed = PresenceMachineResourcesSchema.safeParse(record.r);
  if (!parsed.success) {
    const { r: _dropped, ...rest } = record;
    return rest;
  }
  return { ...record, r: parsed.data };
};

const PresenceMachineStateSchema = z.object({
  kind: z.literal('machine'),
  machineId: z
    .string()
    .min(1)
    .transform((value) => value as MachineId),
  instanceId: PresenceInstanceIdSchema,
  updatedAt: z.number().finite(),
  r: PresenceMachineResourcesSchema.optional(),
});

const PresenceSessionStateSchema = z.object({
  kind: z.literal('session'),
  sessionId: z
    .string()
    .min(1)
    .transform((value) => value as SessionId),
  machineId: z
    .string()
    .min(1)
    .transform((value) => value as MachineId),
  instanceId: PresenceInstanceIdSchema,
  status: ActiveSessionStatusSchema,
  updatedAt: z.number().finite(),
  o: z.number().int().nonnegative().optional(),
});

const PresenceSessionViewingStateSchema = z.object({
  kind: z.literal('session-viewing'),
  userId: z.string().min(1),
  instanceId: PresenceInstanceIdSchema,
  sessionId: z
    .string()
    .min(1)
    .transform((value) => value as SessionId),
  since: z.number().finite(),
  updatedAt: z.number().finite(),
});

const PresenceDesktopForegroundStateSchema = z.object({
  kind: z.literal('desktop-foreground'),
  userId: z.string().min(1),
  instanceId: PresenceInstanceIdSchema,
  updatedAt: z.number().finite(),
});

const sanitizePresenceInput = (value: unknown): unknown => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const kind = (value as Record<string, unknown>).kind;
  if (kind === 'machine') {
    return sanitizeMachinePresenceInput(value);
  }
  if (kind === 'session') {
    return omitNullValues(value);
  }
  return value;
};

export const LodyPresenceStateSchema = z.preprocess(
  sanitizePresenceInput,
  z.discriminatedUnion('kind', [
    PresenceMachineStateSchema,
    PresenceSessionStateSchema,
    PresenceSessionViewingStateSchema,
    PresenceDesktopForegroundStateSchema,
  ])
);

// Minimal metadata must not accept arbitrary strings disguised as branded IDs.
// Route-supplied session IDs require UUIDs; timestamp-shaped text proves no provenance.
// Only internally generated instance IDs retain the legacy browser fallback.
const MinimalUuidIdSchema = z.string().length(36).uuid();
const MinimalBrowserInstanceIdSchema = z
  .string()
  .max(30)
  .regex(/^\d{13}-[0-9a-z]{1,16}$(?![\s\S])/);
const MinimalSessionIdSchema = MinimalUuidIdSchema.transform((value) => value as SessionId);
const MinimalInstanceIdSchema = z
  .union([MinimalUuidIdSchema, MinimalBrowserInstanceIdSchema])
  .transform((value) => value as LodyPresenceInstanceId);
// New installations use UUIDs; retained legacy machine identities may be SHA-256 hex.
const MinimalMachineIdSchema = z
  .union([
    MinimalUuidIdSchema,
    z
      .string()
      .length(64)
      .regex(/^[0-9a-f]{64}$/),
  ])
  .transform((value) => value as MachineId);
// Auth IDs use 32 alphanumerics (or UUID); local identities use local:<32 hex>.
const MinimalUserIdSchema = z.union([
  z
    .string()
    .length(32)
    .regex(/^[0-9A-Za-z]{32}$/),
  MinimalUuidIdSchema,
  z
    .string()
    .length(38)
    .regex(/^local:[0-9a-f]{32}$/),
]);

/** Independent allowlist: adding an ordinary detail never widens encrypted-workspace metadata. */
const MinimalActiveSessionStatusSchema = z.preprocess(
  omitNullValues,
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('running'),
      activity: z.enum(['image_generation']).optional(),
      phase: z.literal('finalizing').optional(),
    }),
    z.object({ type: z.literal('requestPermission') }),
    z.object({
      type: z.literal('initializing'),
      stage: z.enum(['git-clone', 'managed-runtime', 'acp', 'resuming']).optional(),
    }),
  ])
);

/** Only IDs, fixed discriminators/enums and timestamps; z.object strips extra fields. */
export const MinimalLodyPresenceStateSchema = z.preprocess(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).kind === 'session'
      ? omitNullValues(value)
      : value,
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('machine'),
      machineId: MinimalMachineIdSchema,
      instanceId: MinimalInstanceIdSchema,
      updatedAt: z.number().finite(),
    }),
    z.object({
      kind: z.literal('session'),
      sessionId: MinimalSessionIdSchema,
      machineId: MinimalMachineIdSchema,
      instanceId: MinimalInstanceIdSchema,
      status: MinimalActiveSessionStatusSchema,
      updatedAt: z.number().finite(),
      o: z.number().int().nonnegative().optional(),
    }),
    z.object({
      kind: z.literal('session-viewing'),
      userId: MinimalUserIdSchema,
      instanceId: MinimalInstanceIdSchema,
      sessionId: MinimalSessionIdSchema,
      since: z.number().finite(),
      updatedAt: z.number().finite(),
    }),
    z.object({
      kind: z.literal('desktop-foreground'),
      userId: MinimalUserIdSchema,
      instanceId: MinimalInstanceIdSchema,
      updatedAt: z.number().finite(),
    }),
  ])
);

export const getLodyMachinePresenceKey = (
  machineId: MachineId,
  instanceId: LodyPresenceInstanceId
): string => `machine:${encodeURIComponent(machineId)}:${encodeURIComponent(instanceId)}`;

export const getLodySessionPresenceKey = (
  sessionId: SessionId,
  instanceId: LodyPresenceInstanceId
): string => `session:${encodeURIComponent(sessionId)}:${encodeURIComponent(instanceId)}`;

export const getLodySessionViewingPresenceKey = (
  userId: string,
  instanceId: LodyPresenceInstanceId
): string => `viewing:${encodeURIComponent(userId)}:${encodeURIComponent(instanceId)}`;

export const getLodyDesktopForegroundPresenceKey = (
  userId: string,
  instanceId: LodyPresenceInstanceId
): string => `desktop:${encodeURIComponent(userId)}:${encodeURIComponent(instanceId)}`;

export const toLodyPresenceStreamUrl = (durableStreamUrl: string): string => {
  const url = new URL(durableStreamUrl);
  url.searchParams.set('ephemeral', LODY_PRESENCE_CHANNEL);
  return url.toString();
};

export const parseLodyPresenceStates = (
  states: Record<string, unknown>,
  options: { minimal?: boolean } = {}
): LodyPresenceStateMap => {
  const schema = options.minimal ? MinimalLodyPresenceStateSchema : LodyPresenceStateSchema;
  const parsed: LodyPresenceStateMap = {};
  for (const [key, value] of Object.entries(states)) {
    const result = schema.safeParse(value);
    if (!result.success) continue;
    parsed[key] = result.data;
  }
  return parsed;
};

export const isFreshLodyPresenceState = (
  state: Pick<LodyPresenceState, 'updatedAt'>,
  nowMs: number,
  ttlMs: number = LODY_PRESENCE_TTL_MS
): boolean => {
  return Number.isFinite(state.updatedAt) && nowMs - state.updatedAt < ttlMs;
};

export const findFreshMachinePresenceState = (
  states: LodyPresenceStateMap,
  machineId: MachineId,
  nowMs: number,
  ttlMs: number = LODY_PRESENCE_TTL_MS
): LodyMachinePresenceState | undefined => {
  let latest: LodyMachinePresenceState | undefined;
  for (const state of Object.values(states)) {
    if (state.kind !== 'machine' || state.machineId !== machineId) continue;
    if (!isFreshLodyPresenceState(state, nowMs, ttlMs)) continue;
    if (!latest || state.updatedAt > latest.updatedAt) {
      latest = state;
    }
  }
  return latest;
};

export const findFreshSessionPresenceState = (
  states: LodyPresenceStateMap,
  sessionId: SessionId,
  nowMs: number,
  ttlMs: number = LODY_PRESENCE_TTL_MS
): LodySessionPresenceState | undefined => {
  let latest: LodySessionPresenceState | undefined;
  for (const state of Object.values(states)) {
    if (state.kind !== 'session' || state.sessionId !== sessionId) continue;
    if (!isFreshLodyPresenceState(state, nowMs, ttlMs)) continue;
    if (!latest || state.updatedAt > latest.updatedAt) {
      latest = state;
    }
  }
  return latest;
};

/**
 * Sessions with at least one fresh viewer. Any viewer counts — the owning
 * machine keeps a viewed session fresh on behalf of the whole workspace.
 */
export const collectViewedSessionIdsFromPresence = (
  states: LodyPresenceStateMap,
  nowMs: number,
  ttlMs: number = LODY_PRESENCE_TTL_MS
): Set<SessionId> => {
  const viewed = new Set<SessionId>();
  for (const state of Object.values(states)) {
    if (state.kind !== 'session-viewing') continue;
    if (!isFreshLodyPresenceState(state, nowMs, ttlMs)) continue;
    viewed.add(state.sessionId);
  }
  return viewed;
};

/**
 * Machine liveness is judged from the ephemeral presence channel only: a
 * machine is online iff it has a fresh presence heartbeat. Durable
 * `MachineMeta.lastSeen` is legacy registration-time data and must not be
 * used for online checks.
 */
export const collectOnlineMachineIdsFromPresence = (
  states: LodyPresenceStateMap,
  nowMs: number,
  ttlMs: number = LODY_PRESENCE_TTL_MS
): Set<MachineId> => {
  const online = new Set<MachineId>();
  for (const state of Object.values(states)) {
    if (state.kind !== 'machine') continue;
    if (!isFreshLodyPresenceState(state, nowMs, ttlMs)) continue;
    online.add(state.machineId);
  }
  return online;
};

export const collectMachinePresenceResourcesFromPresence = (
  states: LodyPresenceStateMap,
  nowMs: number,
  ttlMs: number = LODY_PRESENCE_TTL_MS
): Map<MachineId, LodyMachinePresenceResources> => {
  const latestByMachine = new Map<MachineId, LodyMachinePresenceState>();
  for (const state of Object.values(states)) {
    if (state.kind !== 'machine' || !state.r) continue;
    if (!isFreshLodyPresenceState(state, nowMs, ttlMs)) continue;
    const prev = latestByMachine.get(state.machineId);
    if (!prev || state.updatedAt > prev.updatedAt) {
      latestByMachine.set(state.machineId, state);
    }
  }
  const result = new Map<MachineId, LodyMachinePresenceResources>();
  for (const [machineId, state] of latestByMachine) {
    if (state.r) result.set(machineId, state.r);
  }
  return result;
};

/**
 * Whether any of the given snapshots holds a fresh focused-desktop entry for
 * `userId`. Absence, staleness and unreadable snapshots all answer false, so a
 * caller deciding whether to suppress a mobile push falls back to sending it.
 */
export const hasFreshDesktopForegroundPresence = (
  snapshots: Iterable<LodyPresenceStateMap>,
  userId: string,
  nowMs: number,
  ttlMs: number = LODY_PRESENCE_TTL_MS
): boolean => {
  for (const states of snapshots) {
    for (const state of Object.values(states)) {
      if (state.kind !== 'desktop-foreground' || state.userId !== userId) continue;
      if (isFreshLodyPresenceState(state, nowMs, ttlMs)) return true;
    }
  }
  return false;
};

/**
 * Encodes a session's last visible output instant as whole non-negative seconds
 * before `updatedAtMs` so the presence entry carries a compact varint (`o`).
 */
export const encodeSessionPresenceOutputAgeSec = (
  updatedAtMs: number,
  lastOutputAtMs: number
): number => Math.max(0, Math.floor((updatedAtMs - lastOutputAtMs) / 1000));

/**
 * Resolves a session presence entry's last visible output instant in server-clock
 * epoch milliseconds (1-second resolution), or `null` when absent.
 */
export const resolveSessionPresenceLastOutputAtMs = (
  state: Pick<LodySessionPresenceState, 'updatedAt' | 'o'> | null | undefined
): number | null => {
  if (!state || typeof state.o !== 'number' || !Number.isFinite(state.o) || state.o < 0) {
    return null;
  }
  return state.updatedAt - state.o * 1000;
};
