import { useCallback, useMemo } from 'react';
import { useAtom } from 'jotai';
import { atomWithStorage } from 'jotai/utils';
import type { MachineId } from '@lody/shared';

/** Folders the user keeps at hand while browsing, per machine, in the order added. */
type FolderFavorites = Record<string, string[]>;

// A preference of this device: a path only means something on its own machine,
// and the clear-cache list leaves it alone.
const folderFavoritesAtom = atomWithStorage<FolderFavorites>(
  'lody-folder-favorites',
  {},
  undefined,
  { getOnInit: true }
);

const NONE: readonly string[] = [];

/** The stored value is whatever an earlier build, or a person, left there. */
export function readFolderFavorites(
  stored: unknown,
  machineId: MachineId | null
): readonly string[] {
  if (!machineId || typeof stored !== 'object' || stored === null) return NONE;
  const paths = (stored as Record<string, unknown>)[machineId];
  return Array.isArray(paths)
    ? paths.filter((path): path is string => typeof path === 'string' && path.length > 0)
    : NONE;
}

export function useFolderFavorites(
  machineId: MachineId | null,
  isSamePath: (left: string, right: string) => boolean
): {
  favorites: readonly string[];
  isFavorite: (path: string) => boolean;
  toggleFavorite: (path: string) => void;
} {
  const [stored, setStored] = useAtom(folderFavoritesAtom);
  const favorites = useMemo(() => readFolderFavorites(stored, machineId), [stored, machineId]);
  const isFavorite = useCallback(
    (path: string) => favorites.some((favorite) => isSamePath(favorite, path)),
    [favorites, isSamePath]
  );
  const toggleFavorite = useCallback(
    (path: string) => {
      if (!machineId) return;
      setStored((previous) => {
        const paths = readFolderFavorites(previous, machineId);
        const kept = paths.filter((favorite) => !isSamePath(favorite, path));
        return {
          ...(typeof previous === 'object' && previous !== null ? previous : {}),
          [machineId]: kept.length === paths.length ? [...paths, path] : kept,
        };
      });
    },
    [isSamePath, machineId, setStored]
  );
  return { favorites, isFavorite, toggleFavorite };
}
