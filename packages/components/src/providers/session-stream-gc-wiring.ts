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
import type { FetchLike } from '@lody/shared';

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
