import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import type { PlatformKind } from '../platform-kind';
import {
  assertValidSyncLogDate,
  isSyncDiagnosticsRemoteDisabled,
  SYNC_DIAGNOSTICS_OPT_IN_DEFAULT,
  SYNC_LOG_DEDUPE_WINDOW_MS,
  SYNC_LOG_DEFAULT_RETRY_BACKOFF_MS,
  SYNC_LOG_MAX_RETRIES,
  SYNC_LOG_MAX_UPLOAD_BYTES,
  SYNC_LOG_RATE_LIMIT_MAX_UPLOADS,
  SYNC_LOG_RATE_LIMIT_WINDOW_MS,
  SyncLogUploadRequestSchema,
  type CompleteSyncLogUploadInput,
  type RequestSyncLogUploadUrlInput,
  type RequestSyncLogUploadUrlReply,
  type SyncDiagnosticsDeploymentMode,
  type SyncLogUploadRequest,
} from '../sync-diagnostics';
import { getLodyDataDir } from './installation-profile';

const OPT_IN_FILENAME = 'sync-diagnostics-opt-in';
const UPLOAD_STATE_FILENAME = 'sync-diagnostics-upload-state.json';

export interface SyncDiagnosticsPreferenceOptions {
  readonly dataDir?: string;
  readonly platform?: PlatformKind;
  readonly deploymentMode?: SyncDiagnosticsDeploymentMode;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly selfhostBuild?: boolean;
}

function resolveOptInPath(options: SyncDiagnosticsPreferenceOptions = {}): string {
  const dir = options.dataDir ?? getLodyDataDir(options.platform);
  return path.join(dir, OPT_IN_FILENAME);
}

/**
 * Reads the standalone device opt-in preference for on-demand sync log uploads.
 * Defaults strictly to `false` (opt-in) and is physically forced to `false`
 * in `local` and `lody-selfhost` modes.
 */
export function readSyncDiagnosticsOptIn(options: SyncDiagnosticsPreferenceOptions = {}): boolean {
  const env = options.env ?? process.env;
  if (isSyncDiagnosticsRemoteDisabled({ ...options, env })) {
    return false;
  }
  try {
    const raw = fs.readFileSync(resolveOptInPath(options), 'utf8').trim();
    return raw === 'on' || /^on:[0-9a-f-]{36}$/i.test(raw);
  } catch {
    return SYNC_DIAGNOSTICS_OPT_IN_DEFAULT;
  }
}

/**
 * Persists the standalone device opt-in preference (`false` by default).
 * Refuses enabling when remote sync diagnostics are disabled by `local` or `lody-selfhost`.
 */
export function writeSyncDiagnosticsOptIn(
  enabled: boolean,
  options: SyncDiagnosticsPreferenceOptions = {}
): void {
  const env = options.env ?? process.env;
  if (enabled && isSyncDiagnosticsRemoteDisabled({ ...options, env })) {
    throw new Error(
      'Sync diagnostics remote opt-in is disabled in local and self-hosted deployments.'
    );
  }
  const target = resolveOptInPath(options);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const revision = randomUUID();
  const temporary = `${target}.${revision}.tmp`;
  fs.writeFileSync(temporary, enabled ? `on:${revision}` : 'off', { mode: 0o600 });
  fs.renameSync(temporary, target);
}

export class SyncLogPathSecurityError extends Error {
  readonly code: 'invalid_date' | 'symlink_rejected' | 'path_escape' | 'invalid_directory';

  constructor(
    code: 'invalid_date' | 'symlink_rejected' | 'path_escape' | 'invalid_directory',
    message: string
  ) {
    super(message);
    this.name = 'SyncLogPathSecurityError';
    this.code = code;
  }
}

function isPathInsideDirectory(parentRealDir: string, candidateRealPath: string): boolean {
  const rel = path.relative(parentRealDir, candidateRealPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function assertStateFileOutsideSyncLogDir(stateFilePath: string, syncLogDir: string): void {
  const resolvedState = path.resolve(stateFilePath);
  const resolvedSyncDir = path.resolve(syncLogDir);
  const rel = path.relative(resolvedSyncDir, resolvedState);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new Error(
      `Sync diagnostics uploader state path (${resolvedState}) must stay outside syncLogDir (${resolvedSyncDir}).`
    );
  }
}

export type ResolvedSyncLogPayload =
  | { readonly kind: 'ready'; readonly bytes: Uint8Array; readonly sourcePath: string }
  | { readonly kind: 'oversize'; readonly byteLength: number; readonly sourcePath: string }
  | { readonly kind: 'not_found' };

async function compressFileBoundedZstd(
  filePath: string,
  maxBytes: number,
  createZstdCompress?: () => NodeJS.ReadWriteStream
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; oversizeBytes: number }> {
  const compressorFactory =
    createZstdCompress ??
    (zlib as { createZstdCompress?: () => NodeJS.ReadWriteStream }).createZstdCompress;
  if (typeof compressorFactory !== 'function') {
    throw new Error('Node zlib.createZstdCompress is unavailable in this runtime.');
  }

  return await new Promise((resolve, reject) => {
    const readStream = fs.createReadStream(filePath);
    const compressor = compressorFactory();
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      readStream.destroy();
      if ('destroy' in compressor && typeof compressor.destroy === 'function') {
        compressor.destroy();
      }
      sink.destroy();
    };

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    readStream.on('error', fail);
    compressor.on('error', fail);
    sink.on('error', fail);

    sink.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        cleanup();
        resolve({ ok: false, oversizeBytes: totalBytes });
        return;
      }
      chunks.push(chunk);
    });

    sink.on('end', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, bytes: Buffer.concat(chunks, totalBytes) });
    });

    readStream.pipe(compressor).pipe(sink);
  });
}

async function resolveSafeCandidateFile(
  syncLogDir: string,
  realSyncLogDir: string,
  filename: string
): Promise<{ path: string; size: number } | null> {
  if (path.basename(filename) !== filename || filename.includes('/') || filename.includes('\\')) {
    throw new SyncLogPathSecurityError('path_escape', 'Refusing non-flat sync log filename.');
  }
  const candidatePath = path.join(syncLogDir, filename);
  if (path.dirname(path.resolve(candidatePath)) !== path.resolve(syncLogDir)) {
    throw new SyncLogPathSecurityError('path_escape', 'Candidate escapes sync log directory.');
  }
  let stat: fs.Stats;
  try {
    stat = await fsPromises.lstat(candidatePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new SyncLogPathSecurityError(
      'symlink_rejected',
      `Refusing symlink sync log file: ${filename}`
    );
  }
  if (!stat.isFile()) {
    throw new SyncLogPathSecurityError(
      'invalid_directory',
      `Refusing non-regular sync log entry: ${filename}`
    );
  }
  const realCandidate = await fsPromises.realpath(candidatePath);
  if (!isPathInsideDirectory(realSyncLogDir, realCandidate)) {
    throw new SyncLogPathSecurityError(
      'path_escape',
      `Resolved sync log path escapes syncLogDir: ${filename}`
    );
  }
  return { path: realCandidate, size: stat.size };
}

/**
 * Safely resolves `<syncLogDir>/<YYYY-MM-DD>.jsonl.zst` (or `.jsonl` compressed
 * in-memory to zstd), rejecting traversal tokens, symlinks, and payloads above `maxBytes`.
 */
export async function resolveSafeSyncLogPayload(
  syncLogDir: string,
  date: string,
  options: {
    readonly maxBytes?: number;
    readonly createZstdCompress?: () => NodeJS.ReadWriteStream;
  } = {}
): Promise<ResolvedSyncLogPayload> {
  try {
    assertValidSyncLogDate(date);
  } catch (error) {
    throw new SyncLogPathSecurityError(
      'invalid_date',
      error instanceof Error ? error.message : String(error)
    );
  }

  const maxBytes = Math.min(
    options.maxBytes ?? SYNC_LOG_MAX_UPLOAD_BYTES,
    SYNC_LOG_MAX_UPLOAD_BYTES
  );
  let dirLstat: fs.Stats;
  try {
    dirLstat = await fsPromises.lstat(syncLogDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'not_found' };
    }
    throw error;
  }
  if (dirLstat.isSymbolicLink()) {
    throw new SyncLogPathSecurityError('symlink_rejected', 'Refusing symlink syncLogDir.');
  }
  if (!dirLstat.isDirectory()) {
    throw new SyncLogPathSecurityError('invalid_directory', 'syncLogDir is not a directory.');
  }

  const realSyncLogDir = await fsPromises.realpath(syncLogDir);

  const zstCandidate = await resolveSafeCandidateFile(
    syncLogDir,
    realSyncLogDir,
    `${date}.jsonl.zst`
  );
  if (zstCandidate) {
    if (zstCandidate.size > maxBytes) {
      return { kind: 'oversize', byteLength: zstCandidate.size, sourcePath: zstCandidate.path };
    }
    const handle = await fsPromises.open(zstCandidate.path, 'r');
    try {
      const fdStat = await handle.stat();
      if (!fdStat.isFile()) {
        throw new SyncLogPathSecurityError(
          'invalid_directory',
          'Target is no longer a regular file.'
        );
      }
      if (fdStat.size > maxBytes) {
        return { kind: 'oversize', byteLength: fdStat.size, sourcePath: zstCandidate.path };
      }
      const buffer = await handle.readFile();
      if (buffer.byteLength > maxBytes) {
        return { kind: 'oversize', byteLength: buffer.byteLength, sourcePath: zstCandidate.path };
      }
      return { kind: 'ready', bytes: buffer, sourcePath: zstCandidate.path };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  const rawCandidate = await resolveSafeCandidateFile(syncLogDir, realSyncLogDir, `${date}.jsonl`);
  if (!rawCandidate) {
    return { kind: 'not_found' };
  }
  const compressed = await compressFileBoundedZstd(
    rawCandidate.path,
    maxBytes,
    options.createZstdCompress
  );
  if (!compressed.ok) {
    return {
      kind: 'oversize',
      byteLength: compressed.oversizeBytes,
      sourcePath: rawCandidate.path,
    };
  }
  return { kind: 'ready', bytes: compressed.bytes, sourcePath: rawCandidate.path };
}

interface PersistedUploadState {
  version: 1;
  processedRequests: Record<string, number>;
  uploadTimestamps: number[];
}

export class SyncLogUploadStateStore {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  private prune(state: PersistedUploadState, now: number): PersistedUploadState {
    const processedRequests: Record<string, number> = {};
    for (const [requestId, processedAt] of Object.entries(state.processedRequests)) {
      if (
        typeof processedAt === 'number' &&
        Number.isFinite(processedAt) &&
        now - processedAt < SYNC_LOG_DEDUPE_WINDOW_MS
      ) {
        processedRequests[requestId] = processedAt;
      }
    }
    const uploadTimestamps = state.uploadTimestamps
      .filter(
        (ts) =>
          typeof ts === 'number' && Number.isFinite(ts) && now - ts < SYNC_LOG_RATE_LIMIT_WINDOW_MS
      )
      .sort((a, b) => a - b);
    return { version: 1, processedRequests, uploadTimestamps };
  }

  async load(now: number): Promise<PersistedUploadState> {
    try {
      const raw = await fsPromises.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedUploadState>;
      return this.prune(
        {
          version: 1,
          processedRequests:
            parsed.processedRequests && typeof parsed.processedRequests === 'object'
              ? parsed.processedRequests
              : {},
          uploadTimestamps: Array.isArray(parsed.uploadTimestamps) ? parsed.uploadTimestamps : [],
        },
        now
      );
    } catch {
      return { version: 1, processedRequests: {}, uploadTimestamps: [] };
    }
  }

  private async save(state: PersistedUploadState, now: number): Promise<void> {
    const pruned = this.prune(state, now);
    await fsPromises.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    await fsPromises.writeFile(temp, JSON.stringify(pruned), { mode: 0o600 });
    await fsPromises.rename(temp, this.filePath);
  }

  async hasProcessedRequest(requestId: string, now: number): Promise<boolean> {
    const state = await this.load(now);
    return Object.prototype.hasOwnProperty.call(state.processedRequests, requestId);
  }

  async markProcessedRequest(requestId: string, now: number): Promise<void> {
    const state = await this.load(now);
    state.processedRequests[requestId] = now;
    await this.save(state, now);
  }

  async recentUploadCount(now: number): Promise<number> {
    const state = await this.load(now);
    return state.uploadTimestamps.length;
  }

  async recordUploadAttempt(now: number): Promise<void> {
    const state = await this.load(now);
    state.uploadTimestamps.push(now);
    await this.save(state, now);
  }
}

export interface SyncLogUploadClient {
  listPendingRequests(workspaceId: string): Promise<SyncLogUploadRequest[]>;
  requestUploadUrl(input: RequestSyncLogUploadUrlInput): Promise<RequestSyncLogUploadUrlReply>;
  uploadBytes(input: {
    url: string;
    headers?: Record<string, string>;
    body: Uint8Array;
  }): Promise<void>;
  completeRequest(input: CompleteSyncLogUploadInput): Promise<void>;
}

export type SyncLogUploadItemOutcome =
  | { readonly requestId: string; readonly status: 'completed'; readonly uploadedBytes: number }
  | {
      readonly requestId: string;
      readonly status: 'rejected_oversize';
      readonly byteLength: number;
    }
  | { readonly requestId: string; readonly status: 'rejected_invalid_path' }
  | { readonly requestId: string; readonly status: 'skipped_duplicate' }
  | { readonly requestId: string; readonly status: 'skipped_rate_limited' }
  | { readonly requestId: string; readonly status: 'skipped_not_found' }
  | { readonly requestId: string; readonly status: 'skipped_inactive' }
  | { readonly requestId: string; readonly status: 'failed' };

export type SyncLogPollOutcome =
  | { readonly skipped: 'remote_disabled' | 'not_opted_in'; readonly results: readonly [] }
  | {
      readonly skipped?: undefined;
      readonly error?: 'list_failed';
      readonly results: readonly SyncLogUploadItemOutcome[];
    };

export interface SyncLogOnDemandUploaderOptions {
  readonly workspaceId: string;
  readonly syncLogDir: string;
  readonly client: SyncLogUploadClient;
  readonly stateFilePath?: string;
  readonly platform?: PlatformKind;
  readonly deploymentMode?: SyncDiagnosticsDeploymentMode;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly selfhostBuild?: boolean;
  readonly isOptedIn?: () => boolean | Promise<boolean>;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly retryBackoffMs?: number;
  readonly createZstdCompress?: () => NodeJS.ReadWriteStream;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Coordinates on-demand sync log uploads while enforcing all six frozen safety
 * guardrails: strict opt-in & local/selfhost hard gate, anti-traversal date/path
 * resolution, 10 MiB max size, 14-day requestId deduplication, 24h device rate
 * limit (<= 2), and at-most-1 retry with zero writes back into `sync-logs/`.
 */
export class SyncLogOnDemandUploader {
  private readonly options: SyncLogOnDemandUploaderOptions;
  private readonly stateStore: SyncLogUploadStateStore;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retryBackoffMs: number;

  constructor(options: SyncLogOnDemandUploaderOptions) {
    const defaultStatePath = path.join(getLodyDataDir(options.platform), UPLOAD_STATE_FILENAME);
    const stateFilePath = options.stateFilePath ?? defaultStatePath;
    assertStateFileOutsideSyncLogDir(stateFilePath, options.syncLogDir);
    this.options = options;
    this.stateStore = new SyncLogUploadStateStore(stateFilePath);
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.retryBackoffMs = options.retryBackoffMs ?? SYNC_LOG_DEFAULT_RETRY_BACKOFF_MS;
  }

  private isRemoteDisabled(): boolean {
    return isSyncDiagnosticsRemoteDisabled({
      platform: this.options.platform,
      deploymentMode: this.options.deploymentMode,
      env: this.options.env ?? process.env,
      selfhostBuild: this.options.selfhostBuild,
    });
  }

  private async isOptedIn(): Promise<boolean> {
    if (this.isRemoteDisabled()) {
      return false;
    }
    if (this.options.isOptedIn) {
      return Boolean(await this.options.isOptedIn());
    }
    return readSyncDiagnosticsOptIn({
      platform: this.options.platform,
      deploymentMode: this.options.deploymentMode,
      env: this.options.env,
      selfhostBuild: this.options.selfhostBuild,
    });
  }

  private async bestEffortComplete(input: CompleteSyncLogUploadInput): Promise<void> {
    try {
      await this.options.client.completeRequest(input);
    } catch {
      /* Never propagate receipt errors or write them into sync-logs/. */
    }
  }

  async pollAndProcessOnce(): Promise<SyncLogPollOutcome> {
    if (this.isRemoteDisabled()) {
      return { skipped: 'remote_disabled', results: [] };
    }
    if (!(await this.isOptedIn())) {
      return { skipped: 'not_opted_in', results: [] };
    }

    let rawRequests: unknown[];
    try {
      rawRequests = await this.options.client.listPendingRequests(this.options.workspaceId);
    } catch {
      return { error: 'list_failed', results: [] };
    }

    const results: SyncLogUploadItemOutcome[] = [];
    for (const rawRequest of rawRequests) {
      results.push(await this.processSingleRequest(rawRequest));
    }
    return { results };
  }

  private async processSingleRequest(rawRequest: unknown): Promise<SyncLogUploadItemOutcome> {
    const requestIdHint =
      rawRequest !== null &&
      typeof rawRequest === 'object' &&
      'requestId' in rawRequest &&
      typeof rawRequest.requestId === 'string'
        ? rawRequest.requestId
        : 'unknown';
    const currentNow = this.now();

    if (
      requestIdHint !== 'unknown' &&
      (await this.stateStore.hasProcessedRequest(requestIdHint, currentNow))
    ) {
      return { requestId: requestIdHint, status: 'skipped_duplicate' };
    }

    const parsed = SyncLogUploadRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      if (requestIdHint !== 'unknown') {
        await this.stateStore.markProcessedRequest(requestIdHint, currentNow).catch(() => {});
        await this.bestEffortComplete({
          requestId: requestIdHint,
          workspaceId: this.options.workspaceId,
          status: 'failed',
          errorCode: 'invalid_date_or_path',
        });
      }
      return { requestId: requestIdHint, status: 'rejected_invalid_path' };
    }

    const request = parsed.data;
    if (
      request.workspaceId !== this.options.workspaceId ||
      request.status !== 'pending' ||
      currentNow >= request.expiresAt
    ) {
      return { requestId: request.requestId, status: 'skipped_inactive' };
    }

    if (await this.stateStore.hasProcessedRequest(request.requestId, currentNow)) {
      return { requestId: request.requestId, status: 'skipped_duplicate' };
    }

    if ((await this.stateStore.recentUploadCount(currentNow)) >= SYNC_LOG_RATE_LIMIT_MAX_UPLOADS) {
      return { requestId: request.requestId, status: 'skipped_rate_limited' };
    }

    let payload: ResolvedSyncLogPayload;
    try {
      payload = await resolveSafeSyncLogPayload(this.options.syncLogDir, request.date, {
        maxBytes: Math.min(request.maxBytes, SYNC_LOG_MAX_UPLOAD_BYTES),
        createZstdCompress: this.options.createZstdCompress,
      });
    } catch (error) {
      if (error instanceof SyncLogPathSecurityError) {
        await this.stateStore.markProcessedRequest(request.requestId, currentNow).catch(() => {});
        await this.bestEffortComplete({
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          status: 'failed',
          errorCode: error.code,
        });
        return { requestId: request.requestId, status: 'rejected_invalid_path' };
      }
      return { requestId: request.requestId, status: 'failed' };
    }

    if (payload.kind === 'not_found') {
      return { requestId: request.requestId, status: 'skipped_not_found' };
    }

    if (payload.kind === 'oversize') {
      await this.stateStore.markProcessedRequest(request.requestId, currentNow).catch(() => {});
      await this.bestEffortComplete({
        requestId: request.requestId,
        workspaceId: request.workspaceId,
        status: 'rejected_oversize',
        uploadedBytes: payload.byteLength,
        errorCode: 'oversize',
      });
      return {
        requestId: request.requestId,
        status: 'rejected_oversize',
        byteLength: payload.byteLength,
      };
    }

    await this.stateStore.recordUploadAttempt(this.now()).catch(() => {});

    const maxAttempts = 1 + SYNC_LOG_MAX_RETRIES;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const reply = await this.options.client.requestUploadUrl({
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          contentLengthBytes: payload.bytes.byteLength,
        });
        await this.options.client.uploadBytes({
          url: reply.uploadUrl,
          headers: reply.headers,
          body: payload.bytes,
        });
        await this.options.client.completeRequest({
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          status: 'completed',
          uploadedBytes: payload.bytes.byteLength,
        });
        await this.stateStore.markProcessedRequest(request.requestId, this.now()).catch(() => {});
        return {
          requestId: request.requestId,
          status: 'completed',
          uploadedBytes: payload.bytes.byteLength,
        };
      } catch {
        if (attempt < maxAttempts) {
          await this.sleep(this.retryBackoffMs);
        }
      }
    }

    await this.stateStore.markProcessedRequest(request.requestId, this.now()).catch(() => {});
    await this.bestEffortComplete({
      requestId: request.requestId,
      workspaceId: request.workspaceId,
      status: 'failed',
      errorCode: 'upload_failed',
    });
    return { requestId: request.requestId, status: 'failed' };
  }
}

export function createSyncLogOnDemandUploader(
  options: SyncLogOnDemandUploaderOptions
): SyncLogOnDemandUploader {
  return new SyncLogOnDemandUploader(options);
}
