import { useState } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';

type KeyReplacement =
  | { readonly running: true }
  | {
      readonly running: false;
      readonly error: unknown;
      readonly afterRemoval: boolean;
      readonly visit: object;
    };

/** Workspace key replacements started in this window, by account and workspace. They live
 * outside the pages because leaving a page does not stop one. */
const keyReplacementsAtom = atom<ReadonlyMap<string, KeyReplacement>>(new Map());

/** Every page that can replace the workspace key shares one progress per workspace. A failure
 * from an earlier visit is shown only while the key is `stillNeeded`: another device may
 * have replaced it since. */
export function useKeyReplacement(
  accountId: string | null | undefined,
  workspaceId: string | null,
  stillNeeded: boolean
) {
  const store = useStore();
  const [visit] = useState(() => ({}));
  const key = JSON.stringify([accountId ?? null, workspaceId]);
  const record = useAtomValue(keyReplacementsAtom).get(key);
  const running = () => store.get(keyReplacementsAtom).get(key)?.running === true;
  const write = (next?: KeyReplacement) =>
    store.set(keyReplacementsAtom, (previous) => {
      const records = new Map(previous);
      if (next) records.set(key, next);
      else records.delete(key);
      return records;
    });
  /** Shows `work` as a running replacement; its caller owns the failure. */
  const track = async (work: () => Promise<void>) => {
    write({ running: true });
    try {
      await work();
    } finally {
      write();
    }
  };
  return {
    running: record?.running === true,
    failure:
      record?.running === false && (stillNeeded || record.visit === visit) ? record : undefined,
    track,
    run: async (work: () => Promise<void>, afterRemoval = false) => {
      if (running()) return;
      try {
        await track(work);
      } catch (error) {
        write({ running: false, error, afterRemoval, visit });
      }
    },
    dismissFailure: () => {
      if (!running()) write();
    },
  };
}
