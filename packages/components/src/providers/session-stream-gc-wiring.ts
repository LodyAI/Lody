import {
  createFlockMetaGcStore,
  createSessionStreamGcRunner,
  createSessionStreamGcScheduler,
  isSessionStreamGcEnabledForWorkspace,
  SESSION_STREAM_GC_WORKSPACES_STORAGE_KEY,
  type FlockLikeForGc,
  type SessionStreamGcRunnerOptions,
  type SessionStreamGcScheduler,
} from '@lody/shared/session-stream-gc';
import { DEVELOPER_MODE_STORAGE_KEY } from '@/atoms/settings';
import { LORO_STREAMS_BUCKET_ID, type FetchLike } from '@lody/shared';

type StorageLike = Pick<Storage, 'getItem'>;

function readStorageItem(storage: StorageLike | undefined, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function readBrowserSessionStreamGcEnabled(input: {
  workspaceId: string;
  envAllowlistRaw?: string | null;
  storage?: StorageLike;
}): boolean {
  const storage = input.storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  const devModeRaw = readStorageItem(storage, DEVELOPER_MODE_STORAGE_KEY);
  const developerModeEnabled = devModeRaw === 'true';
  const allowlistRaw = readStorageItem(storage, SESSION_STREAM_GC_WORKSPACES_STORAGE_KEY);
  return isSessionStreamGcEnabledForWorkspace({
    workspaceId: input.workspaceId,
    developerModeEnabled,
    allowlistRaw,
    envAllowlistRaw: input.envAllowlistRaw,
  });
}

export type RuntimeSessionStreamGcMetaHooksInput = {
  readonly protectedContent: boolean;
  readonly isDisposed: () => boolean;
  readonly isCloudPlaneEnabled: () => boolean;
  readonly isExternalMetadataMode: () => boolean;
  readonly isMetaRemoteCursorBypassActive: () => boolean;
  readonly isTrackerSynced: () => boolean;
  readonly syncTransportMeta: (signal?: AbortSignal) => Promise<{ readonly ok: boolean } | null>;
  readonly e2ee?: {
    readonly bucketId: () => string | null;
    readonly isMetaGcReady?: () => boolean;
    readonly canAttemptMetaGcRecovery?: () => boolean;
    readonly beginMetaSync?: () => number;
    readonly completeMetaSync?: (startedAtSeq: number) => void;
  };
};

export function createRuntimeSessionStreamGcMetaHooks(input: RuntimeSessionStreamGcMetaHooksInput) {
  const isEncryptedGcReady = () => {
    if (!input.protectedContent) return true;
    const bucket = input.e2ee?.bucketId() ?? null;
    if (!bucket || bucket === LORO_STREAMS_BUCKET_ID || bucket === 'default') return false;
    return input.e2ee?.isMetaGcReady ? input.e2ee.isMetaGcReady() : false;
  };

  const syncCloudMeta = async (signal?: AbortSignal): Promise<boolean> => {
    if (input.isDisposed() || !input.isCloudPlaneEnabled()) return false;
    if (input.isExternalMetadataMode() || input.isMetaRemoteCursorBypassActive()) return false;
    const metaSyncSeq = input.protectedContent ? input.e2ee?.beginMetaSync?.() : undefined;
    const res = await input.syncTransportMeta(signal);
    if (!res?.ok) return false;
    if (input.protectedContent && metaSyncSeq !== undefined) {
      input.e2ee?.completeMetaSync?.(metaSyncSeq);
    }
    if (input.protectedContent && !isEncryptedGcReady()) return false;
    return true;
  };

  const isCloudMetaSynced = (): boolean => {
    if (input.isDisposed() || !input.isCloudPlaneEnabled()) return false;
    if (input.isExternalMetadataMode() || input.isMetaRemoteCursorBypassActive()) return false;
    if (input.protectedContent && !isEncryptedGcReady()) return false;
    return input.isTrackerSynced();
  };

  const canAttemptEncryptedMetaRecovery = (): boolean => {
    if (!input.protectedContent) return false;
    if (input.isDisposed() || !input.isCloudPlaneEnabled()) return false;
    if (input.isExternalMetadataMode() || input.isMetaRemoteCursorBypassActive()) return false;
    const bucket = input.e2ee?.bucketId() ?? null;
    if (!bucket || bucket === LORO_STREAMS_BUCKET_ID || bucket === 'default') return false;
    return input.e2ee?.canAttemptMetaGcRecovery ? input.e2ee.canAttemptMetaGcRecovery() : false;
  };

  return {
    isEncryptedGcReady,
    canAttemptEncryptedMetaRecovery,
    syncCloudMeta,
    isCloudMetaSynced,
  };
}

export type WorkspaceSessionStreamGcOptions = {
  readonly workspaceId: string;
  readonly convexSiteUrl: string;
  readonly flock: FlockLikeForGc;
  readonly persistMetaNow?: () => Promise<void>;
  readonly syncCloudMeta: (signal?: AbortSignal) => Promise<boolean>;
  readonly isCloudMetaSynced: () => boolean;
  readonly isEncryptedWorkspace: () => boolean;
  readonly getWorkspaceRole: () => string | null | undefined;
  readonly getBearerCredential: () => string | null | undefined;
  readonly fetchEncryptedGcToken?: SessionStreamGcRunnerOptions['fetchEncryptedGcToken'];
  readonly getExpectedEncryptedBucketId?: SessionStreamGcRunnerOptions['getExpectedEncryptedBucketId'];
  readonly getEncryptedRole?: SessionStreamGcRunnerOptions['getEncryptedRole'];
  readonly isEncryptedReady?: SessionStreamGcRunnerOptions['isEncryptedReady'];
  readonly canAttemptEncryptedMetaRecovery?: SessionStreamGcRunnerOptions['canAttemptEncryptedMetaRecovery'];
  readonly hasActiveLocalSession: (sessionId: string) => boolean;
  readonly envAllowlistRaw?: string | null;
  readonly storage?: StorageLike;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly scanIntervalMs?: number;
};

export function createWorkspaceSessionStreamGc(
  options: WorkspaceSessionStreamGcOptions
): SessionStreamGcScheduler {
  const meta = createFlockMetaGcStore(
    options.flock,
    options.isCloudMetaSynced,
    options.persistMetaNow,
    options.syncCloudMeta
  );
  const runner = createSessionStreamGcRunner({
    workspaceId: options.workspaceId,
    convexSiteUrl: options.convexSiteUrl,
    meta,
    isEnabled: () =>
      readBrowserSessionStreamGcEnabled({
        workspaceId: options.workspaceId,
        envAllowlistRaw: options.envAllowlistRaw,
        storage: options.storage,
      }),
    isEncryptedWorkspace: options.isEncryptedWorkspace,
    getWorkspaceRole: options.getWorkspaceRole,
    getBearerCredential: options.getBearerCredential,
    fetchEncryptedGcToken: options.fetchEncryptedGcToken,
    getExpectedEncryptedBucketId: options.getExpectedEncryptedBucketId,
    getEncryptedRole: options.getEncryptedRole,
    isEncryptedReady: options.isEncryptedReady,
    canAttemptEncryptedMetaRecovery: options.canAttemptEncryptedMetaRecovery,
    hasActiveLocalSession: options.hasActiveLocalSession,
    fetchImpl: options.fetchImpl,
    now: options.now,
    random: options.random,
    sleep: options.sleep,
    onLog: (entry) => {
      if (
        entry.cleanedSessions > 0 ||
        entry.conflictStreams > 0 ||
        entry.failedSessions > 0 ||
        entry.status === 'not_enabled' ||
        entry.status === 'forbidden'
      ) {
        console.info('[session-stream-gc]', entry);
      }
    },
  });

  return createSessionStreamGcScheduler({
    runOnce: (signal) => runner.runOnce(signal),
    scanIntervalMs: options.scanIntervalMs,
  });
}
