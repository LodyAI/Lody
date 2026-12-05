import type { LoroRepo, StorageAdapter } from 'loro-repo';
import type { ShortcutPublicationPort } from '@lody/shared/prompt-shortcuts';
import { getShortcutResourceStreamId } from '@lody/shared/prompt-shortcuts/access';
import { mergeShortcutHandoffRooms } from '@lody/shared/prompt-shortcuts/handoff';
import { isNativeShortcutDocId } from '@lody/shared/native-workspace-meta-ipc';
import { replayLegacyShortcutStore } from '@lody/shared/native-legacy-backlog';
import { getIpcServices } from '@/lib/electron-ipc-client';
import {
  createRendererNativeFlockDocs,
  createRendererNativeReplicaDocs,
} from '../providers/native-workspace-meta';

/**
 * Prompt Shortcuts on the native engine (specs/native-engine-cloud-e2ee.md,
 * section 9): the same store and runtime over a repo whose every room is a
 * replica owned by the engine through main. Nothing is kept in IndexedDB and no
 * Streams connection is opened; the engine stores, uploads and pulls.
 */
export async function openNativeShortcutRepo(workspaceId: string): Promise<LoroRepo> {
  const { LoroRepo } = await import('loro-repo');
  return LoroRepo.create({
    externalFlockDocs: createRendererNativeFlockDocs(workspaceId),
    externalDocs: createRendererNativeReplicaDocs(workspaceId, isNativeShortcutDocId),
  });
}

/**
 * The runtime's remote on the engine. An open replica is already live, so joining
 * waits for nothing; `sync` pulls the room, bounded, so a save builds on the
 * revisions the remote holds. Uploading is the engine's: a save is published once
 * the engine has committed it.
 */
export function nativeShortcutRemote(
  workspaceId: string,
  canWrite: () => boolean
): ShortcutPublicationPort {
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) throw new Error('native_meta_ipc_unavailable');
  return {
    canWrite,
    acquire: async (resource, write) => {
      if (write && !canWrite()) throw new Error('e2ee_shortcuts_read_only');
      const id = getShortcutResourceStreamId(resource);
      const room =
        resource.kind === 'workspace-index'
          ? { kind: 'flock' as const, id }
          : { kind: 'loro_doc' as const, id };
      return {
        join: async () => {},
        sync: async () => {
          await api.syncShortcutRoom({ workspaceId, room });
        },
        release: async () => {},
      };
    },
    dispose: async () => {},
  };
}

const sourceOf = (databaseName: string) =>
  `renderer:${`shortcuts.${databaseName}`.replace(/[^\w.-]/g, '_').slice(0, 128)}`;

/** Replays this member's legacy Shortcut store into the engine through main's checks. */
export function replayLegacyShortcuts(input: {
  workspaceId: string;
  databaseName: string;
  storage: StorageAdapter;
  signal: AbortSignal;
}) {
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) throw new Error('native_meta_ipc_unavailable');
  const { workspaceId } = input;
  const source = sourceOf(input.databaseName);
  return replayLegacyShortcutStore({
    workspaceId,
    storage: input.storage,
    signal: input.signal,
    backlog: {
      begin: () => api.beginLegacyBacklog({ workspaceId, source }),
      settle: (key, outcome) => api.settleLegacyBacklog({ workspaceId, source, key, outcome }),
      end: () => api.endLegacyBacklog({ workspaceId, source }),
    },
    commitFlock: (flockDocId, bundle) =>
      api.commitFlockDoc({ workspaceId, flockDocId, payloads: [bundle] }),
    commitDoc: (docId, update) => api.commitDoc({ workspaceId, docId, updates: [update] }),
    waitForRemote: (timeoutMs) => api.waitForContentRemote({ workspaceId, timeoutMs }),
  });
}

/**
 * With the switch off again: merges the write-back the daemon left for this
 * member into the legacy store, then has main remove it. A Loro or Flock import
 * is idempotent, so a crash before the removal merges the same file again and
 * creates nothing twice. Must run before the store opens its ledger.
 */
export async function mergeShortcutHandoff(repo: LoroRepo, workspaceId: string) {
  if (typeof window === 'undefined' || window.ipc?.nativeWorkspaceMeta !== true) return false;
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) return false;
  const handoff = await api.readShortcutHandoff({ workspaceId });
  if (!handoff) return false;
  await mergeShortcutHandoffRooms(repo, handoff);
  await api.ackShortcutHandoff({ workspaceId, digest: handoff.digest });
  return true;
}

/** The legacy store's name for `markLegacyReplicaUse`: a later replay reads it all again. */
export const legacyShortcutReplicaName = (databaseName: string) => `shortcuts.${databaseName}`;
