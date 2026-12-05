import type { LoroRepo } from 'loro-repo';

/** A member's Prompt Shortcut rooms as the native engine exported them on write-back. */
export interface ShortcutHandoffRooms {
  readonly flocks: readonly { readonly id: string; readonly file: Uint8Array }[];
  readonly docs: readonly { readonly id: string; readonly snapshot: Uint8Array }[];
}

/**
 * Merges a write-back into a legacy Shortcut store, durably. Flock and Loro
 * imports are idempotent, so merging the same rooms again (a crash before the
 * handoff was removed) changes nothing and creates no second Shortcut.
 */
export async function mergeShortcutHandoffRooms(repo: LoroRepo, rooms: ShortcutHandoffRooms) {
  for (const { id, file } of rooms.flocks) {
    const lease = await repo.acquireFlockDoc(id);
    try {
      lease.flock.importFile(file);
      await repo.persistFlockDocNow(id, lease.flock);
    } finally {
      await lease.release();
    }
  }
  for (const { id, snapshot } of rooms.docs) {
    const lease = await repo.acquireDoc(id);
    try {
      lease.doc.import(snapshot);
      await repo.persistDocNow(id, lease.doc);
    } finally {
      await lease.release();
    }
  }
}
