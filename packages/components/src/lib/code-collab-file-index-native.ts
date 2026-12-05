import {
  applyCodeCollabFileGenerationEvents,
  applyCodeCollabFileIndexFlockEvents,
  getServerNow,
  readCodeCollabFileIndexSnapshotFromFlock,
  type CodeCollabFileGenerations,
  type CodeCollabV2FileIndexState,
} from '@lody/shared';
import {
  NATIVE_FILE_INDEX_CHANNEL,
  type NativeFileIndexEvent,
} from '@lody/shared/native-workspace-meta-ipc';
import { getIpcServices, onIpcEvent } from '@/lib/electron-ipc-client';
import type {
  CodeCollabFileIndexLoadState,
  CodeCollabFileIndexOpener,
} from './code-collab-file-index-cache';

type Row = { key: unknown[]; value?: unknown; deleted: boolean };

/**
 * A Code Collab file index read from the native engine through main
 * (specs/native-engine-cloud-e2ee.md, section 9): main sends the room's rows and
 * then changed rows, and this keeps only the projection, never a Flock replica.
 * The daemon is the only writer. After an invalidation the next snapshot
 * replaces the rows; until then the last projection stays visible.
 */
export function nativeCodeCollabFileIndexOpener(workspaceId: string): CodeCollabFileIndexOpener {
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) throw new Error('native_meta_ipc_unavailable');
  return async (flockDocId) => {
    const observationId = crypto.randomUUID();
    const listeners = new Set<() => void>();
    const resourceKey = {};
    const rows = new Map<string, Row>();
    let state: CodeCollabFileIndexLoadState = { status: 'loading' };
    let fileIndex: CodeCollabV2FileIndexState = {};
    let generations: CodeCollabFileGenerations = {};
    let revision = 0;
    let disposed = false;
    const publish = (updatedAtMs = getServerNow()) => {
      if (disposed) return;
      revision += 1;
      state = {
        status: 'ready',
        snapshot: { resourceKey, fileIndex, generations, revision, updatedAtMs },
      };
      for (const listener of listeners) listener();
    };
    const live = (entries: readonly Row[]) => entries.filter((entry) => !entry.deleted);
    const onEvent = ({ event }: NativeFileIndexEvent) => {
      if (event.kind === 'invalidated') return;
      if (event.kind === 'snapshot') {
        rows.clear();
        for (const entry of live(event.entries)) rows.set(JSON.stringify(entry.key), entry);
        ({ fileIndex, generations } = readCodeCollabFileIndexSnapshotFromFlock({
          scan: () => rows.values(),
        }));
      } else {
        const events = event.entries.map((entry) => ({
          key: entry.key,
          value: entry.deleted ? undefined : entry.value,
        }));
        for (const entry of event.entries) {
          if (entry.deleted) rows.delete(JSON.stringify(entry.key));
          else rows.set(JSON.stringify(entry.key), entry);
        }
        generations = applyCodeCollabFileGenerationEvents(generations, events);
        fileIndex = applyCodeCollabFileIndexFlockEvents(fileIndex, events);
      }
      publish();
    };
    const stop = onIpcEvent(NATIVE_FILE_INDEX_CHANNEL, (message) => {
      if (message.observationId === observationId) onEvent(message);
    });
    try {
      await api.observeFileIndex({ workspaceId, flockDocId, observationId });
    } catch (error) {
      stop();
      throw error;
    }
    return {
      getSnapshot: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      seed: (seeded, updatedAtMs) => {
        fileIndex = seeded;
        publish(updatedAtMs);
      },
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        listeners.clear();
        stop();
        await api.release({ observationId });
      },
    };
  };
}
