import type { JsonObject, LoroRepo } from 'loro-repo';
import type { BundleMeta } from './export';
import type { BundleWorkspace } from './service';

type SyncingManager = {
  repo: LoroRepo<JsonObject>;
  /** Present under native Workspace Meta, where the engine holds Meta. */
  readonly nativeWorkspaceMeta?: BundleMeta | null;
  syncMetaOrThrow(options: { reason?: string }): Promise<void>;
  syncDocOrThrow(
    docId: string,
    options: { reason?: string; retainLoadedDocs?: boolean }
  ): Promise<void>;
  syncFlockDocOrThrow(
    flockDocId: string,
    options: { reason?: string; retainLoadedDocs?: boolean }
  ): Promise<void>;
  releaseTransientDoc?: (docId: string) => Promise<void>;
  getSessionHistorySnapshot(sessionId: string): Promise<readonly unknown[]>;
};

/** Adapts a workspace document manager; `sync` is false on the local platform. */
export function daemonBundleWorkspace(
  workspaceId: string,
  manager: SyncingManager,
  options: { sync: boolean }
): BundleWorkspace {
  const reason = 'workspace-bundle';
  return {
    id: workspaceId,
    repo: manager.repo,
    ...(manager.nativeWorkspaceMeta ? { meta: manager.nativeWorkspaceMeta } : {}),
    readRoostHistory: (sessionId) => manager.getSessionHistorySnapshot(sessionId),
    ...(manager.releaseTransientDoc
      ? {
          releaseRoom: async (roomId: string, model: 'loro' | 'flock') => {
            if (model === 'loro') await manager.releaseTransientDoc?.(roomId);
          },
        }
      : {}),
    ...(options.sync
      ? {
          syncRoom: async (roomId: string, model: 'meta' | 'loro' | 'flock') => {
            if (model === 'meta') await manager.syncMetaOrThrow({ reason });
            else if (model === 'loro')
              await manager.syncDocOrThrow(roomId, { reason, retainLoadedDocs: false });
            else await manager.syncFlockDocOrThrow(roomId, { reason });
          },
        }
      : {}),
  };
}
