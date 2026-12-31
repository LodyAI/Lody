/**
 * Host-independent client garbage collection for permanently deleted
 * conversation streams in Loro Streams.
 *
 * Design & safety invariants:
 * - Never writes to a deleted conversation's own metadata rows (`['e', ...]` or
 *   `['m', ...]`), which could resurrect it. Shared GC state lives under the
 *   dedicated `['gc', ...]` prefix in FlockMeta (`{workspaceId}:meta`), which
 *   older released clients ignore safely.
 * - Builds and validates stream names in one place from a validated session ID
 *   and an explicit allowlist of per-conversation stream kinds (`s`, `sh`, `fi`,
 *   `fis`, `pc`). Every non-conversation stream (`meta`, `wf:*`, `mf:*`, `sch:*`,
 *   `ti`, `tk:*`, `td:*`, `shortcut-*`, `dn`, `ledger:*`, other workspaces, or
 *   malformed IDs) is rejected before any HTTP request is constructed.
 * - Acts only on an explicit boolean `false` in `['e', 'session-<id>']` when
 *   FlockMeta is freshly synced to the cloud stream end, the workspace is
 *   plaintext (not encrypted), the user is an owner/admin, the per-workspace
 *   feature gate is explicitly enabled, and 7-day retention holds under the
 *   earlier of local time and the short-lived GC token's server `iat`.
 */
import { z } from 'zod';
import {
  LORO_CODE_COLLAB_FILE_INDEX_SIGNAL_STREAM_SEGMENT,
  LORO_CODE_COLLAB_FILE_INDEX_STREAM_SEGMENT,
} from './code-collab-rooms';
import {
  createLoroStreamUrl,
  getLoroStreamsShardUrls,
  getSessionIdFromRoomId,
  isValidLoroStreamsSpaceId,
  LORO_SESSION_HISTORY_STREAM_SEGMENT,
  LORO_SESSION_STREAM_SEGMENT,
  LORO_STREAMS_BUCKET_ID,
  SESSION_DOC_PREFIX,
} from './loro-streams-routing';
import { LORO_PREVIEW_COMMENT_STREAM_SEGMENT } from './preview-comment-types';
import type { FetchLike } from './loro-streams-auth';

export const SESSION_GC_STREAM_KINDS = [
  LORO_SESSION_STREAM_SEGMENT,
  LORO_SESSION_HISTORY_STREAM_SEGMENT,
  LORO_CODE_COLLAB_FILE_INDEX_STREAM_SEGMENT,
  LORO_CODE_COLLAB_FILE_INDEX_SIGNAL_STREAM_SEGMENT,
  LORO_PREVIEW_COMMENT_STREAM_SEGMENT,
] as const;

export type SessionGcStreamKind = (typeof SESSION_GC_STREAM_KINDS)[number];

const SESSION_GC_STREAM_KIND_SET: ReadonlySet<string> = new Set(SESSION_GC_STREAM_KINDS);

export const SESSION_GC_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_GC_MAX_DELETE_BATCH_ITEMS = 500;
export const SESSION_GC_DEFAULT_MAX_SESSIONS_PER_RUN = 50;
export const SESSION_GC_DEFAULT_SCAN_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const SESSION_GC_DEFAULT_JITTER_MIN_MS = 2 * 60 * 1000;
export const SESSION_GC_DEFAULT_JITTER_MAX_MS = 8 * 60 * 1000;
export const SESSION_GC_NOT_ENABLED_BACKOFF_MS = 12 * 60 * 60 * 1000;
export const SESSION_GC_TEMPORARY_SKIP_BACKOFF_BASE_MS = 2 * 60 * 1000;
export const SESSION_GC_TEMPORARY_SKIP_BACKOFF_MAX_MS = 30 * 60 * 1000;
export const SESSION_GC_ERROR_BACKOFF_BASE_MS = 15 * 60 * 1000;
export const SESSION_GC_ERROR_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
export const SESSION_GC_TOKEN_REFRESH_SKEW_MS = 30_000;
export const SESSION_GC_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export const SESSION_GC_FLOCK_PREFIX = 'gc';
export const SESSION_GC_ENABLED_AT_KEY = [SESSION_GC_FLOCK_PREFIX, 'enabledAt'] as const;
export const getSessionGcCleanedKey = (sessionId: string): readonly [string, string, string] => [
  SESSION_GC_FLOCK_PREFIX,
  'cleaned',
  sessionId,
];

export const SESSION_STREAM_GC_WORKSPACES_STORAGE_KEY = 'lody-session-stream-gc-workspaces';

export class SessionStreamGcSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionStreamGcSafetyError';
  }
}

const PRINTABLE_ASCII_NO_SPACE = /^[\x21-\x7e]+$/;
const MAX_STREAM_ID_UTF8_BYTES = 512;
const SCAN_YIELD_BUDGET_MS = 8;
const utf8Encoder = new TextEncoder();

export function isValidSessionGcSessionId(sessionId: string): boolean {
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    PRINTABLE_ASCII_NO_SPACE.test(sessionId) &&
    !sessionId.includes(':') &&
    !sessionId.includes('/') &&
    !sessionId.includes('..') &&
    !sessionId.includes('\0')
  );
}

function isValidResourceSegment(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    utf8Encoder.encode(value).byteLength <= MAX_STREAM_ID_UTF8_BYTES &&
    !value.includes('/') &&
    !value.includes('\0') &&
    !value.includes('..')
  );
}

/**
 * Single authority for building per-conversation `localStreamId` values from a
 * validated `(workspaceId, sessionId)` pair using the explicit allowlist
 * (`s`, `sh`, `fi`, `fis`, `pc`).
 */
export function buildSessionGcLocalStreamIds(
  workspaceId: string,
  sessionId: string
): readonly string[] {
  if (!isValidLoroStreamsSpaceId(workspaceId)) {
    throw new SessionStreamGcSafetyError(`Invalid workspaceId for stream GC`);
  }
  if (!isValidSessionGcSessionId(sessionId)) {
    throw new SessionStreamGcSafetyError(`Invalid sessionId for stream GC`);
  }
  return SESSION_GC_STREAM_KINDS.map((kind) => {
    const localStreamId = `${kind}:${sessionId}`;
    const fullStreamId = `${workspaceId}:${localStreamId}`;
    if (!isValidResourceSegment(fullStreamId)) {
      throw new SessionStreamGcSafetyError(`Stream ID exceeds safety bounds for stream GC`);
    }
    return localStreamId;
  });
}

/**
 * Validates that a `localStreamId` (without `<workspaceId>:`) belongs strictly
 * to one of the allowlisted per-conversation stream kinds for `workspaceId`.
 * Rejects `meta`, `wf:*`, `mf:*`, `sch:*`, `ti`, `tk:*`, `td:*`, `shortcut-*`,
 * `dn`, `ledger:*`, other workspaces, and any malformed/oversized ID.
 */
export function validateSessionGcLocalStreamId(
  workspaceId: string,
  localStreamId: string
): { kind: SessionGcStreamKind; sessionId: string; fullStreamId: string } {
  if (!isValidLoroStreamsSpaceId(workspaceId)) {
    throw new SessionStreamGcSafetyError(`Invalid workspaceId for stream GC`);
  }
  if (typeof localStreamId !== 'string' || localStreamId.length === 0) {
    throw new SessionStreamGcSafetyError(`Empty localStreamId rejected by stream GC`);
  }
  const parts = localStreamId.split(':');
  if (parts.length !== 2) {
    throw new SessionStreamGcSafetyError(`Malformed localStreamId rejected by stream GC`);
  }
  const [kind, sessionId] = parts;
  if (!kind || !SESSION_GC_STREAM_KIND_SET.has(kind)) {
    throw new SessionStreamGcSafetyError(`Non-conversation stream kind rejected by stream GC`);
  }
  if (!sessionId || !isValidSessionGcSessionId(sessionId)) {
    throw new SessionStreamGcSafetyError(`Invalid sessionId in localStreamId rejected by stream GC`);
  }
  const fullStreamId = `${workspaceId}:${kind}:${sessionId}`;
  if (!isValidResourceSegment(fullStreamId)) {
    throw new SessionStreamGcSafetyError(`Oversized or unsafe streamId rejected by stream GC`);
  }
  return {
    kind: kind as SessionGcStreamKind,
    sessionId,
    fullStreamId,
  };
}

function normalizeHttpBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/g, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SessionStreamGcSafetyError('Invalid gatewayBaseUrl for stream GC');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SessionStreamGcSafetyError('Unsupported gatewayBaseUrl protocol for stream GC');
  }
  return trimmed;
}

export function buildLoroStreamsGcTokenEndpoint(convexSiteUrl: string): string {
  return `${normalizeHttpBaseUrl(convexSiteUrl)}/api/loro-streams/stream-gc-token`;
}

export function buildSessionGcHeadUrl(input: {
  workspaceId: string;
  bucketId: string;
  gatewayBaseUrl: string;
  localStreamId: string;
}): string {
  const { fullStreamId } = validateSessionGcLocalStreamId(input.workspaceId, input.localStreamId);
  const baseUrl = normalizeHttpBaseUrl(input.gatewayBaseUrl);
  if (!isValidResourceSegment(input.bucketId)) {
    throw new SessionStreamGcSafetyError('Invalid bucketId for stream GC');
  }
  return createLoroStreamUrl({
    bucketId: input.bucketId,
    streamId: fullStreamId,
    baseUrl,
  });
}

export type SessionGcDeleteItem = {
  readonly localStreamId: string;
  readonly expectedNextOffset: string;
};

export function buildSessionGcDeleteRequest(input: {
  workspaceId: string;
  bucketId: string;
  gatewayBaseUrl: string;
  items: readonly SessionGcDeleteItem[];
}): {
  url: string;
  body: { items: Array<{ localStreamId: string; expectedNextOffset: string }> };
} {
  if (!isValidLoroStreamsSpaceId(input.workspaceId)) {
    throw new SessionStreamGcSafetyError('Invalid workspaceId for stream GC delete');
  }
  if (!isValidResourceSegment(input.bucketId)) {
    throw new SessionStreamGcSafetyError('Invalid bucketId for stream GC delete');
  }
  const baseUrl = normalizeHttpBaseUrl(input.gatewayBaseUrl);
  if (input.items.length === 0 || input.items.length > SESSION_GC_MAX_DELETE_BATCH_ITEMS) {
    throw new SessionStreamGcSafetyError(
      `Invalid batch size for stream GC delete: ${input.items.length}`
    );
  }

  const validatedItems = input.items.map((item) => {
    validateSessionGcLocalStreamId(input.workspaceId, item.localStreamId);
    if (
      typeof item.expectedNextOffset !== 'string' ||
      item.expectedNextOffset.length === 0 ||
      !PRINTABLE_ASCII_NO_SPACE.test(item.expectedNextOffset)
    ) {
      throw new SessionStreamGcSafetyError('Invalid expectedNextOffset for stream GC delete');
    }
    return {
      localStreamId: item.localStreamId,
      expectedNextOffset: item.expectedNextOffset,
    };
  });

  return {
    url: `${baseUrl}/ds/${encodeURIComponent(input.bucketId)}/spaces/${encodeURIComponent(input.workspaceId)}/streams/delete`,
    body: { items: validatedItems },
  };
}

/**
 * Parse a per-workspace allowlist from a JSON array string (e.g. `["ws_1"]`) or
 * a comma-separated string (`ws_1,ws_2`). Wildcards (`*`) and invalid workspace
 * IDs are always rejected so GC can only be enabled for explicit workspaces.
 */
export function parseSessionStreamGcWorkspaceAllowlist(
  raw: string | null | undefined
): ReadonlySet<string> {
  if (!raw || typeof raw !== 'string') return new Set();
  const trimmed = raw.trim();
  if (!trimmed) return new Set();

  let candidates: unknown[];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) return new Set();
      candidates = parsed;
    } catch {
      return new Set();
    }
  } else {
    candidates = trimmed.split(',').map((part) => part.trim());
  }

  const result = new Set<string>();
  for (const item of candidates) {
    if (typeof item === 'string' && isValidLoroStreamsSpaceId(item)) {
      result.add(item);
    }
  }
  return result;
}

export function isSessionStreamGcEnabledForWorkspace(input: {
  workspaceId: string;
  developerModeEnabled: boolean;
  allowlistRaw?: string | null;
  envAllowlistRaw?: string | null;
}): boolean {
  if (!isValidLoroStreamsSpaceId(input.workspaceId)) return false;
  if (parseSessionStreamGcWorkspaceAllowlist(input.envAllowlistRaw).has(input.workspaceId)) {
    return true;
  }
  if (!input.developerModeEnabled) return false;
  return parseSessionStreamGcWorkspaceAllowlist(input.allowlistRaw).has(input.workspaceId);
}

export function isEligibleSessionStreamGcRole(role: string | null | undefined): boolean {
  if (!role || typeof role !== 'string') return false;
  return role
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .some((part) => part === 'owner' || part === 'admin');
}

/**
 * Read the `iat` (issued-at, Unix seconds) claim from a JWT payload without
 * verifying signatures. Used only as a server-time sanity check against fast
 * client clocks so a misconfigured local clock cannot bypass the 7-day wait.
 */
export function extractJwtIssuedAtMs(token: string): number | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const decoded = atob(padded);
    const parsed = JSON.parse(decoded) as { iat?: unknown };
    if (typeof parsed?.iat !== 'number' || !Number.isFinite(parsed.iat) || parsed.iat <= 0) {
      return null;
    }
    return parsed.iat * 1000;
  } catch {
    return null;
  }
}

export type SessionGcClock = {
  readonly physicalTime: number;
  readonly logicalCounter: number;
  readonly peerId: string;
};

export type SessionGcEntryInfo = {
  readonly data: unknown;
  readonly clock: SessionGcClock;
};

export type SessionGcScanRow = {
  readonly key: readonly unknown[];
  readonly value?: unknown;
};

export type SessionGcScanOptions = {
  readonly prefix: string[];
  readonly start?: { readonly kind: 'inclusive'; readonly key: string[] };
  readonly end?: { readonly kind: 'exclusive'; readonly key: string[] };
};

export type SessionStreamGcMetaStore = {
  /** Synchronous readiness check (cheap local pre-gate). */
  isCloudMetaSynced(): boolean;
  /**
   * Fresh cloud catch-up proof: confirms local FlockMeta has caught up with the
   * current end of the cloud stream. Required; called before initializing
   * `enabledAt`, after the random jitter wait, and again right before each
   * delete request.
   */
  syncCloudMeta(signal?: AbortSignal): Promise<boolean>;
  scan(options: SessionGcScanOptions): Iterable<SessionGcScanRow> | Promise<Iterable<SessionGcScanRow>>;
  scanValues?(options: SessionGcScanOptions): Iterable<SessionGcScanRow>;
  getEntry(key: readonly string[]): SessionGcEntryInfo | undefined;
  set(key: readonly string[], value: unknown, nowMs?: number): void | Promise<void>;
  commit?(): void | Promise<void>;
};

export type FlockLikeForGc = {
  scan(options?: SessionGcScanOptions): Iterable<{ key: readonly unknown[]; value?: unknown }>;
  scanValues?(options?: SessionGcScanOptions): Iterable<{ key: readonly unknown[]; value?: unknown }>;
  getEntry(key: string[]):
    | {
        data?: unknown;
        clock: { physicalTime: number; logicalCounter: number; peerId: string };
      }
    | undefined;
  set(key: string[], value: unknown, now?: number): void;
  commit(): void;
};

export function createFlockMetaGcStore(
  flock: FlockLikeForGc,
  isCloudMetaSynced: () => boolean,
  persistMetaNow: (() => Promise<void>) | undefined,
  syncCloudMeta: (signal?: AbortSignal) => Promise<boolean>
): SessionStreamGcMetaStore {
  return {
    isCloudMetaSynced,
    syncCloudMeta,
    scan: (options) => flock.scan(options),
    ...(typeof flock.scanValues === 'function'
      ? { scanValues: (options: SessionGcScanOptions) => flock.scanValues!(options) }
      : {}),
    getEntry: (key) => {
      const entry = flock.getEntry([...key]);
      if (!entry) return undefined;
      return {
        data: entry.data,
        clock: {
          physicalTime: entry.clock.physicalTime,
          logicalCounter: entry.clock.logicalCounter,
          peerId: entry.clock.peerId,
        },
      };
    },
    set: (key, value, nowMs) => {
      flock.set([...key], value, nowMs);
    },
    commit: async () => {
      flock.commit();
      if (persistMetaNow) {
        await persistMetaNow();
      }
    },
  };
}

type EnabledAtRecord = {
  readonly v: 1;
  readonly at: number;
};

type CleanedRecord = {
  readonly v: 1;
  readonly markClock: SessionGcClock;
  readonly cleanedAt: number;
};

function isValidClock(value: unknown): value is SessionGcClock {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.physicalTime === 'number' &&
    Number.isFinite(candidate.physicalTime) &&
    candidate.physicalTime >= 0 &&
    typeof candidate.logicalCounter === 'number' &&
    Number.isFinite(candidate.logicalCounter) &&
    candidate.logicalCounter >= 0 &&
    typeof candidate.peerId === 'string' &&
    candidate.peerId.length > 0
  );
}

function clocksEqual(a: SessionGcClock, b: SessionGcClock): boolean {
  return (
    a.physicalTime === b.physicalTime &&
    a.logicalCounter === b.logicalCounter &&
    a.peerId === b.peerId
  );
}

function parseEnabledAtRecord(data: unknown): EnabledAtRecord | null {
  if (!data || typeof data !== 'object') return null;
  const candidate = data as Record<string, unknown>;
  if (
    candidate.v !== 1 ||
    typeof candidate.at !== 'number' ||
    !Number.isFinite(candidate.at) ||
    candidate.at <= 0
  ) {
    return null;
  }
  return { v: 1, at: candidate.at };
}

function parseCleanedRecord(data: unknown): CleanedRecord | null {
  if (!data || typeof data !== 'object') return null;
  const candidate = data as Record<string, unknown>;
  if (
    candidate.v !== 1 ||
    !isValidClock(candidate.markClock) ||
    typeof candidate.cleanedAt !== 'number' ||
    !Number.isFinite(candidate.cleanedAt)
  ) {
    return null;
  }
  return {
    v: 1,
    markClock: candidate.markClock,
    cleanedAt: candidate.cleanedAt,
  };
}

let existenceScanBoundaries: readonly string[] | undefined;

function getExistenceScanBoundaries(): readonly string[] {
  existenceScanBoundaries ??= Array.from('0123456789abcdef').flatMap((digit) => [
    SESSION_DOC_PREFIX + digit,
    SESSION_DOC_PREFIX + digit + '8',
  ]);
  return existenceScanBoundaries;
}

function yieldMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

const GcTokenResponseSchema = z.object({
  token: z.string().min(1),
  expiresIn: z.number().int().positive(),
  gatewayBaseUrl: z.string().url(),
  shardHostSuffix: z.string().optional(),
  routeCandidates: z.array(z.string()).optional(),
});

const DeleteConflictItemSchema = z.union([
  z.string().min(1),
  z.object({
    localStreamId: z.string().min(1),
    currentNextOffset: z.string().optional(),
  }),
]);

const GcDeleteResponseSchema = z.object({
  deleted: z.array(z.string()),
  conflicts: z.array(DeleteConflictItemSchema),
  notFound: z.array(z.string()),
  freedBytes: z.number().nonnegative().optional(),
});

export type SessionStreamGcLogEntry = {
  readonly event: string;
  readonly status: SessionStreamGcRunResult['status'];
  readonly reason?: string;
  readonly candidates: number;
  readonly cleanedSessions: number;
  readonly deletedStreams: number;
  readonly notFoundStreams: number;
  readonly conflictStreams: number;
  readonly failedSessions: number;
  readonly freedBytes: number;
};

export type SessionStreamGcRunResult = {
  readonly status:
    | 'skipped'
    | 'noop'
    | 'completed'
    | 'partial'
    | 'not_enabled'
    | 'forbidden'
    | 'error'
    | 'aborted';
  readonly reason?: string;
  readonly backoffMs?: number;
  readonly cleanedSessions: number;
  readonly deletedStreams: number;
  readonly notFoundStreams: number;
  readonly conflictStreams: number;
  readonly failedSessions: number;
  readonly freedBytes: number;
};

export type SessionGcEncryptedTokenResult =
  | {
      readonly ok: true;
      readonly token: string;
      readonly bucketId: string;
      readonly gatewayBaseUrl: string;
      readonly shardHostSuffix?: string;
      readonly expiresIn: number;
      readonly expiresAt?: number;
    }
  | {
      readonly ok: false;
      readonly kind: 'not_enabled' | 'forbidden' | 'error';
      readonly reason: string;
    };

export type SessionStreamGcRunnerOptions = {
  readonly workspaceId: string;
  readonly convexSiteUrl: string;
  readonly bucketId?: string;
  readonly meta: SessionStreamGcMetaStore;
  readonly isEnabled: () => boolean;
  readonly isEncryptedWorkspace: () => boolean;
  readonly getWorkspaceRole: () => string | null | undefined;
  readonly getBearerCredential: () => string | null | undefined | Promise<string | null | undefined>;
  /**
   * Encrypted-workspace-only hooks. When `isEncryptedWorkspace()` is true:
   * - `getEncryptedRole` (verified ledger role) is used exclusively; `getWorkspaceRole` is never read.
   * - `fetchEncryptedGcToken` (device-authenticated host action) is used exclusively; `getBearerCredential`
   *   and the ordinary HTTP token endpoint are never called.
   * - `getExpectedEncryptedBucketId` must return a non-empty bucket !== `'lody'` matching the token reply.
   * - `isEncryptedReady` must return true (complete key/epoch/decryption readiness).
   */
  readonly fetchEncryptedGcToken?: (input: {
    readonly rejectedToken?: string;
    readonly signal?: AbortSignal;
  }) => Promise<SessionGcEncryptedTokenResult>;
  readonly getExpectedEncryptedBucketId?: () => string | null | undefined;
  readonly getEncryptedRole?: () => 'owner' | 'admin' | 'member' | 'guest' | null | undefined;
  readonly isEncryptedReady?: () => boolean;
  /**
   * True only when every other encrypted precondition (open, not lost, current key
   * installed, no epoch transition in progress) holds and the ONLY obstacle is an
   * earlier metadata open failure that one fresh `syncCloudMeta` can clear.
   */
  readonly canAttemptEncryptedMetaRecovery?: () => boolean;
  readonly hasActiveLocalSession?: (sessionId: string) => boolean;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly retentionMs?: number;
  readonly maxSessionsPerRun?: number;
  readonly jitterMinMs?: number;
  readonly jitterMaxMs?: number;
  readonly notEnabledBackoffMs?: number;
  readonly temporarySkipBackoffBaseMs?: number;
  readonly errorBackoffBaseMs?: number;
  readonly tokenRefreshSkewMs?: number;
  readonly requestTimeoutMs?: number;
  readonly onLog?: (entry: SessionStreamGcLogEntry) => void;
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type CandidateSession = {
  readonly roomId: string;
  readonly sessionId: string;
  readonly markClock: SessionGcClock;
};

type GcTokenState = {
  token: string;
  bucketId: string;
  expiresAtMs: number;
  serverIssuedAtMs: number;
  gatewayBaseUrl: string;
  dataBaseUrl: string;
};

function emptyCounts() {
  return {
    cleanedSessions: 0,
    deletedStreams: 0,
    notFoundStreams: 0,
    conflictStreams: 0,
    failedSessions: 0,
    freedBytes: 0,
  };
}

function selectRandomContiguousSlice<T>(
  items: readonly T[],
  limit: number,
  random: () => number
): T[] {
  if (items.length <= limit) return [...items];
  const clamped = Math.min(0.999999999, Math.max(0, random()));
  const start = Math.floor(clamped * items.length);
  const out: T[] = [];
  for (let i = 0; i < limit; i += 1) {
    out.push(items[(start + i) % items.length]!);
  }
  return out;
}

export function createSessionStreamGcRunner(options: SessionStreamGcRunnerOptions) {
  const bucketId = options.bucketId ?? LORO_STREAMS_BUCKET_ID;
  const fetchImpl: FetchLike =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const random = options.random ?? (() => Math.random());
  const sleep = options.sleep ?? defaultSleep;
  const retentionMs = options.retentionMs ?? SESSION_GC_RETENTION_MS;
  const maxSessionsPerRun = Math.max(
    1,
    options.maxSessionsPerRun ?? SESSION_GC_DEFAULT_MAX_SESSIONS_PER_RUN
  );
  const jitterMinMs = Math.max(0, options.jitterMinMs ?? SESSION_GC_DEFAULT_JITTER_MIN_MS);
  const jitterMaxMs = Math.max(jitterMinMs, options.jitterMaxMs ?? SESSION_GC_DEFAULT_JITTER_MAX_MS);
  const notEnabledBackoffMs = options.notEnabledBackoffMs ?? SESSION_GC_NOT_ENABLED_BACKOFF_MS;
  const temporarySkipBackoffBaseMs =
    options.temporarySkipBackoffBaseMs ?? SESSION_GC_TEMPORARY_SKIP_BACKOFF_BASE_MS;
  const errorBackoffBaseMs = options.errorBackoffBaseMs ?? SESSION_GC_ERROR_BACKOFF_BASE_MS;
  const tokenRefreshSkewMs = options.tokenRefreshSkewMs ?? SESSION_GC_TOKEN_REFRESH_SKEW_MS;
  const requestTimeoutMs = Math.max(
    1,
    options.requestTimeoutMs ?? SESSION_GC_DEFAULT_REQUEST_TIMEOUT_MS
  );

  const readJsonWithSignal = async (response: Response, signal: AbortSignal): Promise<unknown> => {
    if (signal.aborted) {
      void response.body?.cancel?.().catch(() => {});
      throw signal.reason ?? new Error('aborted');
    }
    return await new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        void response.body?.cancel?.().catch(() => {});
        reject(signal.reason ?? new Error('aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      response.json().then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  };

  const runWithRequestTimeout = async <T>(
    parentSignal: AbortSignal | undefined,
    task: (requestSignal: AbortSignal) => Promise<T>
  ): Promise<T> => {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(parentSignal?.reason ?? new Error('aborted'));
    if (parentSignal?.aborted) {
      controller.abort(parentSignal.reason ?? new Error('aborted'));
    } else {
      parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => {
      controller.abort(new Error('stream_gc_request_timeout'));
    }, requestTimeoutMs);
    try {
      return await task(controller.signal);
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  };

  const log = (
    event: string,
    result: SessionStreamGcRunResult,
    candidates: number
  ): SessionStreamGcRunResult => {
    options.onLog?.({
      event,
      status: result.status,
      reason: result.reason,
      candidates,
      cleanedSessions: result.cleanedSessions,
      deletedStreams: result.deletedStreams,
      notFoundStreams: result.notFoundStreams,
      conflictStreams: result.conflictStreams,
      failedSessions: result.failedSessions,
      freedBytes: result.freedBytes,
    });
    return result;
  };

  const isValidEncryptedBucketId = (value: string | null | undefined): value is string =>
    typeof value === 'string' &&
    value.length > 0 &&
    value !== LORO_STREAMS_BUCKET_ID &&
    value !== 'default' &&
    isValidResourceSegment(value);

  const hasEncryptedGuards = (): boolean =>
    typeof options.fetchEncryptedGcToken === 'function' &&
    typeof options.getEncryptedRole === 'function' &&
    typeof options.getExpectedEncryptedBucketId === 'function' &&
    typeof options.isEncryptedReady === 'function';

  const checkPreconditions = ():
    | { ok: true }
    | { ok: false; reason: string; temporary: boolean } => {
    if (!options.isEnabled()) return { ok: false, reason: 'disabled', temporary: false };
    if (options.isEncryptedWorkspace()) {
      if (!hasEncryptedGuards()) {
        return { ok: false, reason: 'encrypted_unsupported', temporary: false };
      }
      const encryptedRole = options.getEncryptedRole!() ?? null;
      if (encryptedRole === null) {
        return { ok: false, reason: 'role_unknown', temporary: true };
      }
      if (encryptedRole !== 'owner' && encryptedRole !== 'admin') {
        return { ok: false, reason: 'insufficient_role', temporary: false };
      }
      if (!options.isEncryptedReady!()) {
        return { ok: false, reason: 'e2ee_not_ready', temporary: true };
      }
      const expectedBucket = options.getExpectedEncryptedBucketId!();
      if (!expectedBucket) {
        return { ok: false, reason: 'bucket_unavailable', temporary: true };
      }
      if (!isValidEncryptedBucketId(expectedBucket)) {
        return { ok: false, reason: 'invalid_encrypted_bucket', temporary: false };
      }
      if (!options.meta.isCloudMetaSynced()) {
        return { ok: false, reason: 'meta_not_synced', temporary: true };
      }
      return { ok: true };
    }
    const role = options.getWorkspaceRole();
    if (!role || typeof role !== 'string' || role.trim().length === 0) {
      return { ok: false, reason: 'role_unknown', temporary: true };
    }
    if (!isEligibleSessionStreamGcRole(role)) {
      return { ok: false, reason: 'insufficient_role', temporary: false };
    }
    if (!options.meta.isCloudMetaSynced()) {
      return { ok: false, reason: 'meta_not_synced', temporary: true };
    }
    return { ok: true };
  };

  const makeSkippedResult = (
    reason: string,
    temporary: boolean,
    counts = emptyCounts()
  ): SessionStreamGcRunResult => ({
    status: 'skipped',
    reason,
    ...(temporary ? { backoffMs: temporarySkipBackoffBaseMs } : {}),
    ...counts,
  });

  const confirmFreshCloudMetaSync = async (signal?: AbortSignal): Promise<boolean> => {
    if (typeof options.meta.syncCloudMeta !== 'function') {
      return false;
    }
    try {
      return await options.meta.syncCloudMeta(signal);
    } catch {
      return false;
    }
  };

  const isMarkOldEnough = (
    markClock: SessionGcClock,
    enabledAtMs: number,
    referenceNowMs: number
  ): boolean => {
    if (markClock.physicalTime > referenceNowMs) return false;
    const effectiveStartMs = Math.max(markClock.physicalTime, enabledAtMs);
    return referenceNowMs - effectiveStartMs >= retentionMs;
  };

  const isCandidateEligible = (
    roomId: string,
    sessionId: string,
    enabledAtMs: number,
    referenceNowMs: number
  ): CandidateSession | null => {
    const entry = options.meta.getEntry(['e', roomId]);
    if (!entry || entry.data !== false || !isValidClock(entry.clock)) {
      return null;
    }
    if (!isMarkOldEnough(entry.clock, enabledAtMs, referenceNowMs)) {
      return null;
    }
    const cleanedEntry = options.meta.getEntry(getSessionGcCleanedKey(sessionId));
    if (cleanedEntry) {
      const cleaned = parseCleanedRecord(cleanedEntry.data);
      if (cleaned && clocksEqual(cleaned.markClock, entry.clock)) {
        return null;
      }
    }
    if (options.hasActiveLocalSession?.(sessionId)) {
      return null;
    }
    return { roomId, sessionId, markClock: entry.clock };
  };

  const scanDeletedSessionRooms = async (signal?: AbortSignal): Promise<string[]> => {
    const deletedRoomIds: string[] = [];
    const collectRows = (rows: Iterable<SessionGcScanRow>) => {
      for (const row of rows) {
        if (row.value !== false) continue;
        if (!Array.isArray(row.key) || row.key.length !== 2 || row.key[0] !== 'e') continue;
        const roomId = row.key[1];
        if (typeof roomId !== 'string') continue;
        const sessionId = getSessionIdFromRoomId(roomId);
        if (!sessionId || !isValidSessionGcSessionId(sessionId)) continue;
        deletedRoomIds.push(roomId);
      }
    };

    if (options.meta.scanValues) {
      const boundaries = getExistenceScanBoundaries();
      let lastYield = Date.now();
      for (let i = 0; i <= boundaries.length; i += 1) {
        if (signal?.aborted) throw signal.reason ?? new Error('aborted');
        const startKey = boundaries[i - 1];
        const endKey = boundaries[i];
        const range: SessionGcScanOptions = {
          prefix: ['e'],
          ...(startKey !== undefined ? { start: { kind: 'inclusive', key: ['e', startKey] } } : {}),
          ...(endKey !== undefined ? { end: { kind: 'exclusive', key: ['e', endKey] } } : {}),
        };
        collectRows(options.meta.scanValues(range));
        if (Date.now() - lastYield >= SCAN_YIELD_BUDGET_MS) {
          await yieldMacrotask();
          lastYield = Date.now();
        }
      }
      return deletedRoomIds;
    }

    const rows = await options.meta.scan({ prefix: ['e'] });
    collectRows(rows);
    return deletedRoomIds;
  };

  const parse503ErrorCode = async (
    response: Response,
    requestSignal: AbortSignal
  ): Promise<{ ok: true; code: string } | { ok: false; aborted: true }> => {
    try {
      const json = (await readJsonWithSignal(response, requestSignal)) as {
        error?: unknown;
        code?: unknown;
      };
      if (typeof json?.error === 'string') return { ok: true, code: json.error };
      if (typeof json?.code === 'string') return { ok: true, code: json.code };
      return { ok: true, code: 'stream_gc_not_enabled' };
    } catch {
      if (requestSignal.aborted) {
        return { ok: false, aborted: true };
      }
      // Treat unparseable 503 body (when not timed out / aborted) as not enabled
      return { ok: true, code: 'stream_gc_not_enabled' };
    }
  };

  const buildTokenState = (input: {
    token: string;
    bucketId: string;
    expiresIn: number;
    gatewayBaseUrl: string;
    shardHostSuffix?: string;
  }):
    | { ok: true; state: GcTokenState }
    | { ok: false; kind: 'error'; reason: string } => {
    const serverIssuedAtMs = extractJwtIssuedAtMs(input.token);
    if (serverIssuedAtMs === null) {
      return { ok: false, kind: 'error', reason: 'token_missing_iat' };
    }
    let gatewayBaseUrl: string;
    try {
      gatewayBaseUrl = normalizeHttpBaseUrl(input.gatewayBaseUrl);
    } catch {
      return { ok: false, kind: 'error', reason: 'token_invalid_payload' };
    }
    const shardUrls = getLoroStreamsShardUrls(gatewayBaseUrl, input.shardHostSuffix);
    const shardPool = shardUrls?.other;
    let dataBaseUrl = gatewayBaseUrl;
    if (shardPool && shardPool.length > 0) {
      const clamped = Math.min(0.999999999, Math.max(0, random()));
      const chosen = shardPool[Math.floor(clamped * shardPool.length)];
      if (chosen) dataBaseUrl = normalizeHttpBaseUrl(chosen);
    }
    return {
      ok: true,
      state: {
        token: input.token,
        bucketId: input.bucketId,
        expiresAtMs: now() + input.expiresIn * 1000,
        serverIssuedAtMs,
        gatewayBaseUrl,
        dataBaseUrl,
      },
    };
  };

  const acquireGcToken = async (
    rejectedToken: string | undefined,
    signal?: AbortSignal
  ): Promise<
    | { ok: true; state: GcTokenState }
    | { ok: false; kind: 'not_enabled' | 'forbidden' | 'error' | 'no_credential'; reason: string }
  > => {
    if (options.isEncryptedWorkspace()) {
      if (!hasEncryptedGuards()) {
        return { ok: false, kind: 'error', reason: 'encrypted_unsupported' };
      }
      return await runWithRequestTimeout(signal, async (requestSignal) => {
        let reply: SessionGcEncryptedTokenResult;
        try {
          reply = await options.fetchEncryptedGcToken!({
            ...(rejectedToken ? { rejectedToken } : {}),
            signal: requestSignal,
          });
        } catch {
          return { ok: false, kind: 'error', reason: 'encrypted_token_error' } as const;
        }
        if (!reply.ok) {
          return reply;
        }
        if (
          !isValidEncryptedBucketId(reply.bucketId) ||
          !Number.isFinite(reply.expiresIn) ||
          reply.expiresIn <= 0
        ) {
          return { ok: false, kind: 'error', reason: 'invalid_encrypted_bucket' } as const;
        }
        const expectedBucket = options.getExpectedEncryptedBucketId!();
        if (!isValidEncryptedBucketId(expectedBucket) || expectedBucket !== reply.bucketId) {
          return { ok: false, kind: 'error', reason: 'encrypted_bucket_mismatch' } as const;
        }
        return buildTokenState({
          token: reply.token,
          bucketId: reply.bucketId,
          expiresIn: reply.expiresIn,
          gatewayBaseUrl: reply.gatewayBaseUrl,
          shardHostSuffix: reply.shardHostSuffix,
        });
      });
    }

    const bearerCredential = await options.getBearerCredential();
    if (signal?.aborted) {
      return { ok: false, kind: 'error', reason: 'aborted' };
    }
    if (!bearerCredential) {
      return { ok: false, kind: 'no_credential', reason: 'no_credential' };
    }

    const endpoint = buildLoroStreamsGcTokenEndpoint(options.convexSiteUrl);
    const body: { workspaceId: string; rejectedToken?: string } = {
      workspaceId: options.workspaceId,
      ...(rejectedToken ? { rejectedToken } : {}),
    };
    return await runWithRequestTimeout(signal, async (requestSignal) => {
      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${bearerCredential}`,
          },
          body: JSON.stringify(body),
          signal: requestSignal,
        });
      } catch {
        return { ok: false, kind: 'error', reason: 'token_network_error' } as const;
      }

      if (response.status === 503) {
        const parsed503 = await parse503ErrorCode(response, requestSignal);
        if (!parsed503.ok) {
          return { ok: false, kind: 'error', reason: 'token_body_timeout' } as const;
        }
        if (parsed503.code === 'stream_gc_not_enabled') {
          return { ok: false, kind: 'not_enabled', reason: 'stream_gc_not_enabled' } as const;
        }
        return { ok: false, kind: 'error', reason: 'token_service_unavailable' } as const;
      }

      if (response.status === 403) {
        return { ok: false, kind: 'forbidden', reason: 'token_forbidden' } as const;
      }

      if (!response.ok) {
        return { ok: false, kind: 'error', reason: `token_http_${response.status}` } as const;
      }

      try {
        const rawJson = await readJsonWithSignal(response, requestSignal);
        const parsed = GcTokenResponseSchema.safeParse(rawJson);
        if (!parsed.success) {
          return { ok: false, kind: 'error', reason: 'token_invalid_payload' } as const;
        }
        return buildTokenState({
          token: parsed.data.token,
          bucketId,
          expiresIn: parsed.data.expiresIn,
          gatewayBaseUrl: parsed.data.gatewayBaseUrl,
          shardHostSuffix: parsed.data.shardHostSuffix,
        });
      } catch {
        return { ok: false, kind: 'error', reason: 'token_parse_error' } as const;
      }
    });
  };

  const runOnce = async (signal?: AbortSignal): Promise<SessionStreamGcRunResult> => {
    if (signal?.aborted) {
      return { status: 'aborted', ...emptyCounts() };
    }

    let pre = checkPreconditions();
    if (
      !pre.ok &&
      pre.reason === 'e2ee_not_ready' &&
      options.isEncryptedWorkspace() &&
      options.canAttemptEncryptedMetaRecovery?.()
    ) {
      const expectedBucket = options.getExpectedEncryptedBucketId?.();
      if (!isValidEncryptedBucketId(expectedBucket)) {
        return makeSkippedResult(
          expectedBucket ? 'invalid_encrypted_bucket' : 'bucket_unavailable',
          !expectedBucket
        );
      }
      if (!(await confirmFreshCloudMetaSync(signal))) {
        if (signal?.aborted) {
          return { status: 'aborted', ...emptyCounts() };
        }
        return makeSkippedResult('meta_sync_unconfirmed', true);
      }
      if (signal?.aborted) {
        return { status: 'aborted', ...emptyCounts() };
      }
      pre = checkPreconditions();
    }
    if (!pre.ok) {
      return makeSkippedResult(pre.reason, pre.temporary);
    }

    // Step 1: Read or initialize shared enabledAt in local FlockMeta, then scan local `e` index.
    let enabledAtMs: number;
    let initialCandidates: CandidateSession[];
    try {
      let enabledAtEntry = options.meta.getEntry(SESSION_GC_ENABLED_AT_KEY);
      if (!enabledAtEntry) {
        // Before writing enabledAt for the first time, confirm fresh cloud catch-up so
        // we never overwrite an existing workspace enabledAt from another device, and
        // store the server time (`iat`) from a GC token rather than the device clock.
        if (!(await confirmFreshCloudMetaSync(signal))) {
          return makeSkippedResult('meta_sync_unconfirmed', true);
        }
        if (signal?.aborted) {
          return { status: 'aborted', ...emptyCounts() };
        }
        const postInitSyncPre = checkPreconditions();
        if (!postInitSyncPre.ok) {
          return makeSkippedResult(postInitSyncPre.reason, postInitSyncPre.temporary);
        }
        enabledAtEntry = options.meta.getEntry(SESSION_GC_ENABLED_AT_KEY);
      }

      if (!enabledAtEntry) {
        const initTokenRes = await acquireGcToken(undefined, signal);
        if (signal?.aborted) {
          return { status: 'aborted', ...emptyCounts() };
        }
        if (!initTokenRes.ok) {
          if (initTokenRes.kind === 'no_credential') {
            return makeSkippedResult('no_credential', true);
          }
          if (initTokenRes.kind === 'not_enabled') {
            return log(
              'stream_gc_not_enabled',
              {
                status: 'not_enabled',
                reason: initTokenRes.reason,
                backoffMs: notEnabledBackoffMs,
                ...emptyCounts(),
              },
              0
            );
          }
          if (initTokenRes.kind === 'forbidden') {
            return log(
              'stream_gc_forbidden',
              { status: 'forbidden', reason: initTokenRes.reason, ...emptyCounts() },
              0
            );
          }
          return log(
            'stream_gc_error',
            {
              status: 'error',
              reason: initTokenRes.reason,
              backoffMs: errorBackoffBaseMs,
              ...emptyCounts(),
            },
            0
          );
        }

        const preInitWrite = checkPreconditions();
        if (!preInitWrite.ok) {
          return makeSkippedResult(preInitWrite.reason, preInitWrite.temporary);
        }
        const latestEnabledAt = options.meta.getEntry(SESSION_GC_ENABLED_AT_KEY);
        if (!latestEnabledAt) {
          const serverTimeMs = initTokenRes.state.serverIssuedAtMs;
          await options.meta.set(
            SESSION_GC_ENABLED_AT_KEY,
            { v: 1, at: serverTimeMs },
            serverTimeMs
          );
          await options.meta.commit?.();
          return log(
            'stream_gc_initialized',
            { status: 'skipped', reason: 'initialized_enabled_at', ...emptyCounts() },
            0
          );
        }
        enabledAtEntry = latestEnabledAt;
      }

      const parsedEnabledAt = parseEnabledAtRecord(enabledAtEntry.data);
      if (!parsedEnabledAt) {
        return { status: 'skipped', reason: 'unreadable_meta', ...emptyCounts() };
      }
      enabledAtMs = parsedEnabledAt.at;

      const scanNow = now();
      const deletedRoomIds = await scanDeletedSessionRooms(signal);
      const allEligible: CandidateSession[] = [];
      let lastYield = Date.now();
      for (const roomId of deletedRoomIds) {
        if (signal?.aborted) {
          return { status: 'aborted', ...emptyCounts() };
        }
        const sessionId = getSessionIdFromRoomId(roomId);
        if (!sessionId) continue;
        const candidate = isCandidateEligible(roomId, sessionId, enabledAtMs, scanNow);
        if (candidate) {
          allEligible.push(candidate);
        }
        if (Date.now() - lastYield >= SCAN_YIELD_BUDGET_MS) {
          await yieldMacrotask();
          lastYield = Date.now();
        }
      }
      initialCandidates = selectRandomContiguousSlice(allEligible, maxSessionsPerRun, random);
    } catch {
      if (signal?.aborted) {
        return { status: 'aborted', ...emptyCounts() };
      }
      return {
        status: 'skipped',
        reason: 'unreadable_meta',
        ...emptyCounts(),
      };
    }

    if (initialCandidates.length === 0) {
      return { status: 'noop', reason: 'no_candidates', ...emptyCounts() };
    }

    // Step 2: Wait a random few minutes, confirm fresh cloud Meta catch-up, then re-read local FlockMeta.
    const clampedRandom = Math.min(1, Math.max(0, random()));
    const jitterMs = jitterMinMs + Math.floor(clampedRandom * (jitterMaxMs - jitterMinMs));
    try {
      await sleep(jitterMs, signal);
    } catch {
      return { status: 'aborted', ...emptyCounts() };
    }
    if (signal?.aborted) {
      return { status: 'aborted', ...emptyCounts() };
    }

    const postWaitPre = checkPreconditions();
    if (!postWaitPre.ok) {
      return makeSkippedResult(postWaitPre.reason, postWaitPre.temporary);
    }

    if (!(await confirmFreshCloudMetaSync(signal))) {
      return makeSkippedResult('meta_sync_unconfirmed', true);
    }
    if (signal?.aborted) {
      return { status: 'aborted', ...emptyCounts() };
    }

    let verifiedCandidates: CandidateSession[];
    try {
      const enabledAtEntry = options.meta.getEntry(SESSION_GC_ENABLED_AT_KEY);
      const parsedEnabledAt = enabledAtEntry ? parseEnabledAtRecord(enabledAtEntry.data) : null;
      if (!parsedEnabledAt) {
        return { status: 'skipped', reason: 'unreadable_meta', ...emptyCounts() };
      }
      enabledAtMs = parsedEnabledAt.at;
      const recheckNow = now();
      verifiedCandidates = [];
      for (const candidate of initialCandidates) {
        const stillEligible = isCandidateEligible(
          candidate.roomId,
          candidate.sessionId,
          enabledAtMs,
          recheckNow
        );
        if (stillEligible) {
          verifiedCandidates.push(stillEligible);
        }
      }
    } catch {
      return { status: 'skipped', reason: 'unreadable_meta', ...emptyCounts() };
    }

    if (verifiedCandidates.length === 0) {
      return { status: 'noop', reason: 'no_candidates_after_wait', ...emptyCounts() };
    }

    // Step 3: Fetch short-lived GC token, check server time (`iat`), HEAD streams,
    // freshly confirm cloud Meta + synchronous guard right before every delete, write cleaned records.
    const initialTokenRes = await acquireGcToken(undefined, signal);
    if (signal?.aborted) {
      return { status: 'aborted', ...emptyCounts() };
    }
    if (!initialTokenRes.ok) {
      if (initialTokenRes.kind === 'no_credential') {
        return makeSkippedResult('no_credential', true);
      }
      if (initialTokenRes.kind === 'not_enabled') {
        return log(
          'stream_gc_not_enabled',
          {
            status: 'not_enabled',
            reason: initialTokenRes.reason,
            backoffMs: notEnabledBackoffMs,
            ...emptyCounts(),
          },
          verifiedCandidates.length
        );
      }
      if (initialTokenRes.kind === 'forbidden') {
        return log(
          'stream_gc_forbidden',
          { status: 'forbidden', reason: initialTokenRes.reason, ...emptyCounts() },
          verifiedCandidates.length
        );
      }
      return log(
        'stream_gc_error',
        {
          status: 'error',
          reason: initialTokenRes.reason,
          backoffMs: errorBackoffBaseMs,
          ...emptyCounts(),
        },
        verifiedCandidates.length
      );
    }

    let tokenState = initialTokenRes.state;

    // Enforce retention against the earlier of local clock and server token `iat`.
    const effectiveNowMs = Math.min(now(), tokenState.serverIssuedAtMs);
    verifiedCandidates = verifiedCandidates.filter((candidate) =>
      isMarkOldEnough(candidate.markClock, enabledAtMs, effectiveNowMs)
    );
    if (verifiedCandidates.length === 0) {
      return { status: 'noop', reason: 'no_candidates_after_server_time', ...emptyCounts() };
    }

    const ensureFreshToken = async (
      forceRejectedToken?: string
    ): Promise<
      | { ok: true }
      | { ok: false; kind: 'not_enabled' | 'forbidden' | 'error'; reason: string }
    > => {
      if (!forceRejectedToken && now() < tokenState.expiresAtMs - tokenRefreshSkewMs) {
        return { ok: true };
      }
      const refreshed = await acquireGcToken(forceRejectedToken ?? tokenState.token, signal);
      if (!refreshed.ok) {
        return {
          ok: false,
          kind: refreshed.kind === 'no_credential' ? 'error' : refreshed.kind,
          reason: refreshed.reason,
        };
      }
      tokenState = refreshed.state;
      return { ok: true };
    };

    const isTokenBucketSafeForWorkspace = (): boolean => {
      if (!options.isEncryptedWorkspace()) return true;
      if (!hasEncryptedGuards()) return false;
      if (!isValidEncryptedBucketId(tokenState.bucketId)) return false;
      const expected = options.getExpectedEncryptedBucketId!();
      if (!isValidEncryptedBucketId(expected) || expected !== tokenState.bucketId) {
        return false;
      }
      return true;
    };

    const headStream = async (
      localStreamId: string
    ): Promise<
      | { outcome: 'exists'; expectedNextOffset: string }
      | { outcome: 'not_found' }
      | { outcome: 'error'; terminal?: 'not_enabled' | 'forbidden'; reason: string }
    > => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const fresh = await ensureFreshToken();
        if (!fresh.ok) {
          return {
            outcome: 'error',
            terminal: fresh.kind === 'error' ? undefined : fresh.kind,
            reason: fresh.reason,
          };
        }
        if (!isTokenBucketSafeForWorkspace()) {
          return { outcome: 'error', reason: 'encrypted_bucket_mismatch' };
        }
        const url = buildSessionGcHeadUrl({
          workspaceId: options.workspaceId,
          bucketId: tokenState.bucketId,
          gatewayBaseUrl: tokenState.dataBaseUrl,
          localStreamId,
        });
        const headAttempt = await runWithRequestTimeout(signal, async (requestSignal) => {
          let res: Response;
          try {
            res = await fetchImpl(url, {
              method: 'HEAD',
              headers: { authorization: `Bearer ${tokenState.token}` },
              signal: requestSignal,
            });
          } catch {
            return { outcome: 'error', reason: 'head_network_error' } as const;
          }

          if (res.status === 401 && attempt === 0) {
            return { outcome: 'retry_401' } as const;
          }
          if (res.status === 404) {
            return { outcome: 'not_found' } as const;
          }
          if (res.status === 503) {
            const parsed503 = await parse503ErrorCode(res, requestSignal);
            if (!parsed503.ok) {
              return { outcome: 'error', reason: 'head_body_timeout' } as const;
            }
            if (parsed503.code === 'stream_gc_not_enabled') {
              return {
                outcome: 'error',
                terminal: 'not_enabled',
                reason: 'stream_gc_not_enabled',
              } as const;
            }
            return { outcome: 'error', reason: 'head_http_503' } as const;
          }
          if (res.status === 403) {
            return { outcome: 'error', terminal: 'forbidden', reason: 'head_forbidden' } as const;
          }
          if (!res.ok) {
            return { outcome: 'error', reason: `head_http_${res.status}` } as const;
          }
          const offset = res.headers.get('Stream-Next-Offset')?.trim();
          if (!offset) {
            return { outcome: 'error', reason: 'head_missing_offset' } as const;
          }
          return { outcome: 'exists', expectedNextOffset: offset } as const;
        });

        if (headAttempt.outcome === 'retry_401') {
          const refreshed = await ensureFreshToken(tokenState.token);
          if (!refreshed.ok) {
            return {
              outcome: 'error',
              terminal: refreshed.kind === 'error' ? undefined : refreshed.kind,
              reason: refreshed.reason,
            };
          }
          continue;
        }
        return headAttempt;
      }
      return { outcome: 'error', reason: 'head_unauthorized' };
    };

    type SessionPlan = {
      readonly candidate: CandidateSession;
      readonly allStreams: readonly string[];
      readonly existingItems: SessionGcDeleteItem[];
      readonly headNotFound: Set<string>;
      headFailed: boolean;
    };

    const plans: SessionPlan[] = [];
    let notFoundStreams = 0;
    let deletedStreams = 0;
    let conflictStreams = 0;
    let failedSessions = 0;
    let freedBytes = 0;
    let cleanedSessions = 0;

    for (const candidate of verifiedCandidates) {
      if (signal?.aborted) {
        return { status: 'aborted', ...emptyCounts() };
      }
      if (options.hasActiveLocalSession?.(candidate.sessionId)) {
        continue;
      }
      const allStreams = buildSessionGcLocalStreamIds(options.workspaceId, candidate.sessionId);
      const plan: SessionPlan = {
        candidate,
        allStreams,
        existingItems: [],
        headNotFound: new Set(),
        headFailed: false,
      };

      for (const localStreamId of allStreams) {
        const headRes = await headStream(localStreamId);
        if (headRes.outcome === 'not_found') {
          plan.headNotFound.add(localStreamId);
          notFoundStreams += 1;
        } else if (headRes.outcome === 'exists') {
          plan.existingItems.push({
            localStreamId,
            expectedNextOffset: headRes.expectedNextOffset,
          });
        } else {
          plan.headFailed = true;
          if (headRes.terminal === 'not_enabled') {
            return log(
              'stream_gc_not_enabled',
              {
                status: 'not_enabled',
                reason: headRes.reason,
                backoffMs: notEnabledBackoffMs,
                cleanedSessions,
                deletedStreams,
                notFoundStreams,
                conflictStreams,
                failedSessions: failedSessions + 1,
                freedBytes,
              },
              verifiedCandidates.length
            );
          }
          if (headRes.terminal === 'forbidden') {
            return log(
              'stream_gc_forbidden',
              {
                status: 'forbidden',
                reason: headRes.reason,
                cleanedSessions,
                deletedStreams,
                notFoundStreams,
                conflictStreams,
                failedSessions: failedSessions + 1,
                freedBytes,
              },
              verifiedCandidates.length
            );
          }
          break;
        }
      }

      if (plan.headFailed) {
        failedSessions += 1;
      } else {
        plans.push(plan);
      }
    }

    // Batch-delete all existing streams (chunks of <= 500).
    // Before EVERY delete send (including retries after token refresh / 401):
    // 1. Ensure token is fresh,
    // 2. Confirm fresh cloud Meta catch-up,
    // 3. Run the synchronous final check (preconditions, mark clock, server-time
    //    retention, not-already-cleaned, not-active-locally), rebuild the
    //    request from surviving items, and invoke fetch with NO await in between.
    const settledFromDelete = new Set<string>();
    const droppedPlans = new Set<SessionPlan>();
    const allDeleteEntries: Array<{ item: SessionGcDeleteItem; plan: SessionPlan }> = plans.flatMap(
      (plan) => plan.existingItems.map((item) => ({ item, plan }))
    );
    let deleteBatchHadError = false;

    const isPlanStillSafeSync = (plan: SessionPlan, freshEnabledAtMs: number): boolean => {
      const checkTime = Math.min(now(), tokenState.serverIssuedAtMs);
      if (!isMarkOldEnough(plan.candidate.markClock, freshEnabledAtMs, checkTime)) {
        return false;
      }
      try {
        const latest = options.meta.getEntry(['e', plan.candidate.roomId]);
        if (
          !latest ||
          latest.data !== false ||
          !isValidClock(latest.clock) ||
          !clocksEqual(latest.clock, plan.candidate.markClock)
        ) {
          return false;
        }
        const cleanedEntry = options.meta.getEntry(getSessionGcCleanedKey(plan.candidate.sessionId));
        if (cleanedEntry) {
          const cleaned = parseCleanedRecord(cleanedEntry.data);
          if (cleaned && clocksEqual(cleaned.markClock, plan.candidate.markClock)) {
            return false;
          }
        }
        return !options.hasActiveLocalSession?.(plan.candidate.sessionId);
      } catch {
        return false;
      }
    };

    for (let i = 0; i < allDeleteEntries.length; i += SESSION_GC_MAX_DELETE_BATCH_ITEMS) {
      if (signal?.aborted) {
        return {
          status: 'aborted',
          cleanedSessions,
          deletedStreams,
          notFoundStreams,
          conflictStreams,
          failedSessions,
          freedBytes,
        };
      }

      const rawChunk = allDeleteEntries.slice(i, i + SESSION_GC_MAX_DELETE_BATCH_ITEMS);
      const uniqueChunkPlans = new Set(rawChunk.map((entry) => entry.plan));

      let chunkSucceeded = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const fresh = await ensureFreshToken();
        if (!fresh.ok) {
          if (fresh.kind === 'not_enabled') {
            return log(
              'stream_gc_not_enabled',
              {
                status: 'not_enabled',
                reason: fresh.reason,
                backoffMs: notEnabledBackoffMs,
                cleanedSessions,
                deletedStreams,
                notFoundStreams,
                conflictStreams,
                failedSessions,
                freedBytes,
              },
              verifiedCandidates.length
            );
          }
          if (fresh.kind === 'forbidden') {
            return log(
              'stream_gc_forbidden',
              {
                status: 'forbidden',
                reason: fresh.reason,
                cleanedSessions,
                deletedStreams,
                notFoundStreams,
                conflictStreams,
                failedSessions,
                freedBytes,
              },
              verifiedCandidates.length
            );
          }
          deleteBatchHadError = true;
          break;
        }

        const preSyncCheck = checkPreconditions();
        if (!preSyncCheck.ok) {
          return makeSkippedResult(preSyncCheck.reason, preSyncCheck.temporary, {
            cleanedSessions,
            deletedStreams,
            notFoundStreams,
            conflictStreams,
            failedSessions,
            freedBytes,
          });
        }

        if (!(await confirmFreshCloudMetaSync(signal))) {
          return makeSkippedResult('meta_sync_unconfirmed', true, {
            cleanedSessions,
            deletedStreams,
            notFoundStreams,
            conflictStreams,
            failedSessions,
            freedBytes,
          });
        }

        // Synchronous final guard right before fetch: NO await between these checks and fetch!
        const preDelete = checkPreconditions();
        if (!preDelete.ok) {
          return makeSkippedResult(preDelete.reason, preDelete.temporary, {
            cleanedSessions,
            deletedStreams,
            notFoundStreams,
            conflictStreams,
            failedSessions,
            freedBytes,
          });
        }

        let freshEnabledAtMs: number;
        try {
          const latestEnabledAtEntry = options.meta.getEntry(SESSION_GC_ENABLED_AT_KEY);
          const parsedLatestEnabledAt = latestEnabledAtEntry
            ? parseEnabledAtRecord(latestEnabledAtEntry.data)
            : null;
          if (!parsedLatestEnabledAt) {
            return {
              status: 'skipped',
              reason: 'unreadable_meta',
              cleanedSessions,
              deletedStreams,
              notFoundStreams,
              conflictStreams,
              failedSessions,
              freedBytes,
            };
          }
          freshEnabledAtMs = parsedLatestEnabledAt.at;
        } catch {
          return {
            status: 'skipped',
            reason: 'unreadable_meta',
            cleanedSessions,
            deletedStreams,
            notFoundStreams,
            conflictStreams,
            failedSessions,
            freedBytes,
          };
        }

        for (const plan of uniqueChunkPlans) {
          if (droppedPlans.has(plan)) continue;
          if (!isPlanStillSafeSync(plan, freshEnabledAtMs)) {
            droppedPlans.add(plan);
          }
        }

        const chunk = rawChunk
          .filter((entry) => !droppedPlans.has(entry.plan))
          .map((entry) => entry.item);
        if (chunk.length === 0) {
          chunkSucceeded = true;
          break;
        }

        if (!isTokenBucketSafeForWorkspace()) {
          return makeSkippedResult('encrypted_bucket_mismatch', false, {
            cleanedSessions,
            deletedStreams,
            notFoundStreams,
            conflictStreams,
            failedSessions,
            freedBytes,
          });
        }

        const req = buildSessionGcDeleteRequest({
          workspaceId: options.workspaceId,
          bucketId: tokenState.bucketId,
          gatewayBaseUrl: tokenState.dataBaseUrl,
          items: chunk,
        });

        const deleteAttempt = await runWithRequestTimeout(signal, async (requestSignal) => {
          let res: Response;
          try {
            res = await fetchImpl(req.url, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${tokenState.token}`,
              },
              body: JSON.stringify(req.body),
              signal: requestSignal,
            });
          } catch {
            return { outcome: 'error' } as const;
          }

          if (res.status === 401 && attempt === 0) {
            return { outcome: 'retry_401' } as const;
          }

          if (res.status === 503) {
            const parsed503 = await parse503ErrorCode(res, requestSignal);
            if (!parsed503.ok) {
              return { outcome: 'error' } as const;
            }
            if (parsed503.code === 'stream_gc_not_enabled') {
              return { outcome: 'not_enabled' } as const;
            }
            return { outcome: 'error' } as const;
          }

          if (res.status === 403) {
            return { outcome: 'forbidden' } as const;
          }

          if (!res.ok) {
            return { outcome: 'error' } as const;
          }

          try {
            const rawJson = await readJsonWithSignal(res, requestSignal);
            const parsed = GcDeleteResponseSchema.safeParse(rawJson);
            if (!parsed.success) {
              return { outcome: 'error' } as const;
            }
            return { outcome: 'ok', data: parsed.data } as const;
          } catch {
            return { outcome: 'error' } as const;
          }
        });

        if (signal?.aborted) {
          return {
            status: 'aborted',
            cleanedSessions,
            deletedStreams,
            notFoundStreams,
            conflictStreams,
            failedSessions,
            freedBytes,
          };
        }

        if (deleteAttempt.outcome === 'retry_401') {
          const refreshed = await ensureFreshToken(tokenState.token);
          if (!refreshed.ok) {
            if (refreshed.kind === 'not_enabled') {
              return log(
                'stream_gc_not_enabled',
                {
                  status: 'not_enabled',
                  reason: refreshed.reason,
                  backoffMs: notEnabledBackoffMs,
                  cleanedSessions,
                  deletedStreams,
                  notFoundStreams,
                  conflictStreams,
                  failedSessions,
                  freedBytes,
                },
                verifiedCandidates.length
              );
            }
            if (refreshed.kind === 'forbidden') {
              return log(
                'stream_gc_forbidden',
                {
                  status: 'forbidden',
                  reason: refreshed.reason,
                  cleanedSessions,
                  deletedStreams,
                  notFoundStreams,
                  conflictStreams,
                  failedSessions,
                  freedBytes,
                },
                verifiedCandidates.length
              );
            }
            deleteBatchHadError = true;
            break;
          }
          continue;
        }

        if (deleteAttempt.outcome === 'not_enabled') {
          return log(
            'stream_gc_not_enabled',
            {
              status: 'not_enabled',
              reason: 'stream_gc_not_enabled',
              backoffMs: notEnabledBackoffMs,
              cleanedSessions,
              deletedStreams,
              notFoundStreams,
              conflictStreams,
              failedSessions,
              freedBytes,
            },
            verifiedCandidates.length
          );
        }

        if (deleteAttempt.outcome === 'forbidden') {
          return log(
            'stream_gc_forbidden',
            {
              status: 'forbidden',
              reason: 'delete_forbidden',
              cleanedSessions,
              deletedStreams,
              notFoundStreams,
              conflictStreams,
              failedSessions,
              freedBytes,
            },
            verifiedCandidates.length
          );
        }

        if (deleteAttempt.outcome === 'error') {
          deleteBatchHadError = true;
          break;
        }

        for (const id of deleteAttempt.data.deleted) {
          settledFromDelete.add(id);
        }
        for (const id of deleteAttempt.data.notFound) {
          settledFromDelete.add(id);
        }
        deletedStreams += deleteAttempt.data.deleted.length;
        notFoundStreams += deleteAttempt.data.notFound.length;
        conflictStreams += deleteAttempt.data.conflicts.length;
        freedBytes += deleteAttempt.data.freedBytes ?? 0;
        chunkSucceeded = true;
        break;
      }
      if (!chunkSucceeded) {
        break;
      }
    }

    // Write shared cleaned record ONLY for sessions where EVERY stream is
    // settled (deleted or notFound), preconditions still hold, and the deletion
    // mark is still intact.
    if (signal?.aborted) {
      return {
        status: 'aborted',
        cleanedSessions,
        deletedStreams,
        notFoundStreams,
        conflictStreams,
        failedSessions,
        freedBytes,
      };
    }
    let writeFailed = false;
    for (const plan of plans) {
      if (signal?.aborted) {
        return {
          status: 'aborted',
          cleanedSessions,
          deletedStreams,
          notFoundStreams,
          conflictStreams,
          failedSessions,
          freedBytes,
        };
      }
      if (droppedPlans.has(plan)) {
        continue;
      }
      const allSettled = plan.allStreams.every(
        (id) => plan.headNotFound.has(id) || settledFromDelete.has(id)
      );
      if (!allSettled) {
        failedSessions += 1;
        continue;
      }
      try {
        const preWrite = checkPreconditions();
        if (!preWrite.ok) {
          failedSessions += 1;
          continue;
        }
        const latest = options.meta.getEntry(['e', plan.candidate.roomId]);
        if (
          !latest ||
          latest.data !== false ||
          !isValidClock(latest.clock) ||
          !clocksEqual(latest.clock, plan.candidate.markClock)
        ) {
          continue;
        }
        const cleanedNow = now();
        await options.meta.set(
          getSessionGcCleanedKey(plan.candidate.sessionId),
          {
            v: 1,
            markClock: plan.candidate.markClock,
            cleanedAt: cleanedNow,
          } satisfies CleanedRecord,
          cleanedNow
        );
        await options.meta.commit?.();
        cleanedSessions += 1;
      } catch {
        writeFailed = true;
        failedSessions += 1;
      }
    }

    if (writeFailed || (deleteBatchHadError && cleanedSessions === 0)) {
      return log(
        'stream_gc_error',
        {
          status: 'error',
          reason: writeFailed ? 'meta_write_failed' : 'delete_failed',
          backoffMs: errorBackoffBaseMs,
          cleanedSessions,
          deletedStreams,
          notFoundStreams,
          conflictStreams,
          failedSessions,
          freedBytes,
        },
        verifiedCandidates.length
      );
    }

    if (failedSessions > 0 || conflictStreams > 0 || deleteBatchHadError) {
      return log(
        'stream_gc_partial',
        {
          status: 'partial',
          reason: conflictStreams > 0 ? 'conflicts' : 'partial_result',
          backoffMs: errorBackoffBaseMs,
          cleanedSessions,
          deletedStreams,
          notFoundStreams,
          conflictStreams,
          failedSessions,
          freedBytes,
        },
        verifiedCandidates.length
      );
    }

    return log(
      'stream_gc_completed',
      {
        status: 'completed',
        cleanedSessions,
        deletedStreams,
        notFoundStreams,
        conflictStreams,
        failedSessions,
        freedBytes,
      },
      verifiedCandidates.length
    );
  };

  return { runOnce };
}

export type SessionStreamGcSchedulerOptions = {
  readonly runOnce: (signal: AbortSignal) => Promise<SessionStreamGcRunResult>;
  readonly scanIntervalMs?: number;
  readonly temporarySkipBackoffMaxMs?: number;
  readonly errorBackoffBaseMs?: number;
  readonly errorBackoffMaxMs?: number;
};

export type SessionStreamGcScheduler = {
  notifyMetaSynced(): void;
  dispose(): void;
};

export function createSessionStreamGcScheduler(
  options: SessionStreamGcSchedulerOptions
): SessionStreamGcScheduler {
  const scanIntervalMs = options.scanIntervalMs ?? SESSION_GC_DEFAULT_SCAN_INTERVAL_MS;
  const temporarySkipBackoffMaxMs =
    options.temporarySkipBackoffMaxMs ?? SESSION_GC_TEMPORARY_SKIP_BACKOFF_MAX_MS;
  const errorBackoffBaseMs = options.errorBackoffBaseMs ?? SESSION_GC_ERROR_BACKOFF_BASE_MS;
  const errorBackoffMaxMs = options.errorBackoffMaxMs ?? SESSION_GC_ERROR_BACKOFF_MAX_MS;

  let disposed = false;
  let started = false;
  let inFlight = false;
  let consecutiveFailures = 0;
  let consecutiveTemporarySkips = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const abortController = new AbortController();

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleNext = (delayMs: number) => {
    if (disposed) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void execute();
    }, Math.max(0, delayMs));
  };

  const execute = async () => {
    if (disposed || inFlight) return;
    inFlight = true;
    try {
      const result = await options.runOnce(abortController.signal);
      if (disposed) return;

      if (result.status === 'not_enabled') {
        consecutiveFailures = 0;
        consecutiveTemporarySkips = 0;
        scheduleNext(result.backoffMs ?? SESSION_GC_NOT_ENABLED_BACKOFF_MS);
        return;
      }

      if (result.status === 'skipped' && result.backoffMs !== undefined) {
        consecutiveFailures = 0;
        consecutiveTemporarySkips += 1;
        const nextDelay = Math.min(
          temporarySkipBackoffMaxMs,
          result.backoffMs * 2 ** (consecutiveTemporarySkips - 1)
        );
        scheduleNext(nextDelay);
        return;
      }

      if (result.status === 'error' || result.status === 'partial') {
        consecutiveTemporarySkips = 0;
        consecutiveFailures += 1;
        const base = result.backoffMs ?? errorBackoffBaseMs;
        const nextDelay = Math.min(errorBackoffMaxMs, base * 2 ** (consecutiveFailures - 1));
        scheduleNext(nextDelay);
        return;
      }

      consecutiveFailures = 0;
      consecutiveTemporarySkips = 0;
      scheduleNext(scanIntervalMs);
    } catch {
      if (disposed) return;
      consecutiveTemporarySkips = 0;
      consecutiveFailures += 1;
      const nextDelay = Math.min(
        errorBackoffMaxMs,
        errorBackoffBaseMs * 2 ** (consecutiveFailures - 1)
      );
      scheduleNext(nextDelay);
    } finally {
      inFlight = false;
    }
  };

  return {
    notifyMetaSynced() {
      if (disposed || started) return;
      started = true;
      scheduleNext(0);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimer();
      abortController.abort();
    },
  };
}
