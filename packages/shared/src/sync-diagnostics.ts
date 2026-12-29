import { z } from 'zod';
import type { PlatformKind } from './platform-kind';

declare const __LODY_SELFHOST__: boolean | undefined;

export const SYNC_DIAGNOSTICS_OPT_IN_DEFAULT = false as const;
export const SYNC_LOG_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const SYNC_LOG_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const SYNC_LOG_DEDUPE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const SYNC_LOG_RATE_LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const SYNC_LOG_RATE_LIMIT_MAX_UPLOADS = 2;
export const SYNC_LOG_MAX_RETRIES = 1;
export const SYNC_LOG_DEFAULT_RETRY_BACKOFF_MS = 1_000;
export const SYNC_LOG_REQUEST_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export type SyncDiagnosticsDeploymentMode = 'cloud' | 'local' | 'selfhost';

export interface SyncDiagnosticsModeOptions {
  readonly platform?: PlatformKind;
  readonly deploymentMode?: SyncDiagnosticsDeploymentMode;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly selfhostBuild?: boolean;
}

function isTruthyFlag(raw: string | boolean | undefined | null): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

/**
 * Compile-time self-hosted build gate. Public builds leave `__LODY_SELFHOST__`
 * undefined; `lody-selfhost` builds define it as `true` so remote upload paths
 * are eliminated at compile time as well as guarded at runtime.
 */
export function isSyncDiagnosticsCompileTimeSelfhost(): boolean {
  return typeof __LODY_SELFHOST__ !== 'undefined' && Boolean(__LODY_SELFHOST__);
}

/**
 * Resolves the effective deployment mode for sync diagnostics with fail-closed
 * precedence: compile-time selfhost, explicit `local` platform, selfhost/local
 * environment markers, explicit deploymentMode, then `cloud` (default `local`).
 */
export function resolveSyncDiagnosticsDeploymentMode(
  options: SyncDiagnosticsModeOptions = {}
): SyncDiagnosticsDeploymentMode {
  if (options.selfhostBuild || isSyncDiagnosticsCompileTimeSelfhost()) {
    return 'selfhost';
  }
  if (options.platform === 'local') {
    return 'local';
  }
  const env = options.env;
  if (env) {
    const modeEnv = (env.LODY_DEPLOYMENT_MODE ?? env.VITE_LODY_DEPLOYMENT_MODE)
      ?.trim()
      .toLowerCase();
    if (modeEnv === 'selfhost' || modeEnv === 'lody-selfhost') {
      return 'selfhost';
    }
    if (modeEnv === 'local') {
      return 'local';
    }
    if (isTruthyFlag(env.LODY_SELFHOST) || isTruthyFlag(env.VITE_LODY_SELFHOST)) {
      return 'selfhost';
    }
    if (env.LODY_PLATFORM?.trim() === 'local' || env.VITE_LODY_PLATFORM?.trim() === 'local') {
      return 'local';
    }
  }
  if (options.deploymentMode === 'local' || options.deploymentMode === 'selfhost') {
    return options.deploymentMode;
  }
  if (options.platform === 'cloud' || options.deploymentMode === 'cloud') {
    return 'cloud';
  }
  return 'local';
}

/**
 * Remote on-demand sync log pulls are physically hard-disabled in both `local`
 * (OSS) and `lody-selfhost` modes.
 */
export function isSyncDiagnosticsRemoteDisabled(options: SyncDiagnosticsModeOptions = {}): boolean {
  return resolveSyncDiagnosticsDeploymentMode(options) !== 'cloud';
}

/**
 * Strictly validates `YYYY-MM-DD` calendar dates with no path separators,
 * dots, or traversal tokens.
 */
export function isValidSyncLogDate(value: string): boolean {
  if (!SYNC_LOG_DATE_PATTERN.test(value)) {
    return false;
  }
  const [yearStr, monthStr, dayStr] = value.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export function assertValidSyncLogDate(value: string): string {
  if (!isValidSyncLogDate(value)) {
    throw new Error(`Invalid sync log date ${JSON.stringify(value)}: expected YYYY-MM-DD`);
  }
  return value;
}

export const SyncLogUploadRequestStatusSchema = z.enum([
  'pending',
  'uploading',
  'completed',
  'rejected_oversize',
  'failed',
  'expired',
  'cancelled',
]);

export type SyncLogUploadRequestStatus = z.infer<typeof SyncLogUploadRequestStatusSchema>;

export const SyncLogUploadCompletionStatusSchema = z.enum([
  'completed',
  'rejected_oversize',
  'failed',
]);

export type SyncLogUploadCompletionStatus = z.infer<typeof SyncLogUploadCompletionStatusSchema>;

export const SyncLogUploadRequestSchema = z.object({
  requestId: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(128),
  date: z.string().refine(isValidSyncLogDate, 'Invalid YYYY-MM-DD sync log date'),
  status: SyncLogUploadRequestStatusSchema,
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  maxBytes: z
    .number()
    .int()
    .positive()
    .max(SYNC_LOG_MAX_UPLOAD_BYTES)
    .default(SYNC_LOG_MAX_UPLOAD_BYTES),
  targetUserId: z.string().min(1).max(128).optional(),
  targetDeviceId: z.string().min(1).max(128).optional(),
});

export type SyncLogUploadRequest = z.infer<typeof SyncLogUploadRequestSchema>;

export const CreateSyncLogUploadRequestInputSchema = z.object({
  workspaceId: z.string().min(1).max(128),
  date: z.string().refine(isValidSyncLogDate, 'Invalid YYYY-MM-DD sync log date'),
  targetUserId: z.string().min(1).max(128).optional(),
  targetDeviceId: z.string().min(1).max(128).optional(),
  expiresInMs: z
    .number()
    .int()
    .positive()
    .max(14 * 24 * 60 * 60 * 1000)
    .optional(),
});

export type CreateSyncLogUploadRequestInput = z.infer<typeof CreateSyncLogUploadRequestInputSchema>;

export const RequestSyncLogUploadUrlInputSchema = z.object({
  requestId: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(128),
  contentLengthBytes: z.number().int().positive().max(SYNC_LOG_MAX_UPLOAD_BYTES),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/i)
    .optional(),
});

export type RequestSyncLogUploadUrlInput = z.infer<typeof RequestSyncLogUploadUrlInputSchema>;

export const RequestSyncLogUploadUrlReplySchema = z.object({
  uploadUrl: z.string().url(),
  expiresAt: z.number().int().positive(),
  headers: z.record(z.string(), z.string()).optional(),
  maxBytes: z.number().int().positive().max(SYNC_LOG_MAX_UPLOAD_BYTES),
});

export type RequestSyncLogUploadUrlReply = z.infer<typeof RequestSyncLogUploadUrlReplySchema>;

export const CompleteSyncLogUploadInputSchema = z.object({
  requestId: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(128),
  status: SyncLogUploadCompletionStatusSchema,
  uploadedBytes: z.number().int().nonnegative().optional(),
  errorCode: z
    .string()
    .max(64)
    .regex(/^[a-z0-9_.:-]+$/i)
    .optional(),
});

export type CompleteSyncLogUploadInput = z.infer<typeof CompleteSyncLogUploadInputSchema>;

export const CompleteSyncLogUploadReplySchema = z.object({
  requestId: z.string().min(1).max(128),
  status: SyncLogUploadRequestStatusSchema,
});

export type CompleteSyncLogUploadReply = z.infer<typeof CompleteSyncLogUploadReplySchema>;

export interface SyncLogRequestActorContext {
  readonly userId: string;
  readonly isWorkspaceMember: boolean;
  readonly isWorkspaceAdminOrOperator: boolean;
  readonly deviceId?: string;
}

export type SyncLogRequestValidationErrorCode =
  | 'invalid_input'
  | 'unauthorized_not_member'
  | 'unauthorized_operator_required'
  | 'unauthorized_target_mismatch'
  | 'workspace_mismatch'
  | 'invalid_request_state'
  | 'request_expired'
  | 'oversize';

export type SyncLogRequestValidationResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly code: SyncLogRequestValidationErrorCode;
      readonly message: string;
    };

/**
 * Validates operator/admin creation of an on-demand sync log pull request.
 */
export function validateSyncLogUploadRequestCreation(
  rawInput: unknown,
  actor: SyncLogRequestActorContext,
  now = Date.now()
): SyncLogRequestValidationResult<{
  workspaceId: string;
  date: string;
  targetUserId?: string;
  targetDeviceId?: string;
  createdAt: number;
  expiresAt: number;
  maxBytes: number;
}> {
  if (!actor.userId || !actor.isWorkspaceMember) {
    return {
      ok: false,
      code: 'unauthorized_not_member',
      message: 'Requester must be an active member of the workspace.',
    };
  }
  if (!actor.isWorkspaceAdminOrOperator) {
    return {
      ok: false,
      code: 'unauthorized_operator_required',
      message: 'Only workspace admins or operators can request sync log uploads.',
    };
  }
  const parsed = CreateSyncLogUploadRequestInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_input',
      message: parsed.error.issues[0]?.message ?? 'Invalid sync log upload request input.',
    };
  }
  const ttl = parsed.data.expiresInMs ?? SYNC_LOG_REQUEST_DEFAULT_TTL_MS;
  return {
    ok: true,
    data: {
      workspaceId: parsed.data.workspaceId,
      date: parsed.data.date,
      targetUserId: parsed.data.targetUserId,
      targetDeviceId: parsed.data.targetDeviceId,
      createdAt: now,
      expiresAt: now + ttl,
      maxBytes: SYNC_LOG_MAX_UPLOAD_BYTES,
    },
  };
}

function checkActorMatchesRequest(
  request: SyncLogUploadRequest,
  workspaceId: string,
  actor: SyncLogRequestActorContext
): SyncLogRequestValidationResult<true> {
  if (!actor.userId || !actor.isWorkspaceMember) {
    return {
      ok: false,
      code: 'unauthorized_not_member',
      message: 'Client must be an active member of the workspace.',
    };
  }
  if (request.workspaceId !== workspaceId) {
    return {
      ok: false,
      code: 'workspace_mismatch',
      message: 'Request does not belong to the specified workspace.',
    };
  }
  if (request.targetUserId && request.targetUserId !== actor.userId) {
    return {
      ok: false,
      code: 'unauthorized_target_mismatch',
      message: 'Request is scoped to a different workspace member.',
    };
  }
  if (request.targetDeviceId && request.targetDeviceId !== actor.deviceId) {
    return {
      ok: false,
      code: 'unauthorized_target_mismatch',
      message: 'Request is scoped to a different device.',
    };
  }
  return { ok: true, data: true };
}

/**
 * Validates member authorization, active request status, expiry, and `<= 10 MiB`
 * size limit before issuing a short-lived presigned upload URL.
 */
export function validateSyncLogUploadUrlIssuance(
  request: SyncLogUploadRequest,
  rawInput: unknown,
  actor: SyncLogRequestActorContext,
  now = Date.now()
): SyncLogRequestValidationResult<RequestSyncLogUploadUrlInput> {
  if (
    rawInput !== null &&
    typeof rawInput === 'object' &&
    'contentLengthBytes' in rawInput &&
    typeof rawInput.contentLengthBytes === 'number' &&
    rawInput.contentLengthBytes > Math.min(request.maxBytes, SYNC_LOG_MAX_UPLOAD_BYTES)
  ) {
    return {
      ok: false,
      code: 'oversize',
      message: `Sync log exceeds ${SYNC_LOG_MAX_UPLOAD_BYTES} bytes limit.`,
    };
  }
  const parsed = RequestSyncLogUploadUrlInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_input',
      message: parsed.error.issues[0]?.message ?? 'Invalid upload URL request input.',
    };
  }
  const authCheck = checkActorMatchesRequest(request, parsed.data.workspaceId, actor);
  if (!authCheck.ok) return authCheck;
  if (request.status !== 'pending' && request.status !== 'uploading') {
    return {
      ok: false,
      code: 'invalid_request_state',
      message: `Cannot issue upload URL for request in status ${JSON.stringify(request.status)}.`,
    };
  }
  if (now >= request.expiresAt) {
    return {
      ok: false,
      code: 'request_expired',
      message: 'Sync log upload request has expired.',
    };
  }
  return { ok: true, data: parsed.data };
}

/**
 * Validates member authorization and state transitions when completing or
 * rejecting an on-demand sync log upload request.
 */
export function validateSyncLogUploadCompletion(
  request: SyncLogUploadRequest,
  rawInput: unknown,
  actor: SyncLogRequestActorContext
): SyncLogRequestValidationResult<CompleteSyncLogUploadInput> {
  const parsed = CompleteSyncLogUploadInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_input',
      message: parsed.error.issues[0]?.message ?? 'Invalid completion receipt input.',
    };
  }
  const authCheck = checkActorMatchesRequest(request, parsed.data.workspaceId, actor);
  if (!authCheck.ok) return authCheck;
  if (request.status !== 'pending' && request.status !== 'uploading') {
    return {
      ok: false,
      code: 'invalid_request_state',
      message: `Cannot complete request in status ${JSON.stringify(request.status)}.`,
    };
  }
  if (
    parsed.data.status === 'completed' &&
    parsed.data.uploadedBytes !== undefined &&
    parsed.data.uploadedBytes > Math.min(request.maxBytes, SYNC_LOG_MAX_UPLOAD_BYTES)
  ) {
    return {
      ok: false,
      code: 'oversize',
      message: `Completed payload exceeds ${SYNC_LOG_MAX_UPLOAD_BYTES} bytes limit.`,
    };
  }
  return { ok: true, data: parsed.data };
}
