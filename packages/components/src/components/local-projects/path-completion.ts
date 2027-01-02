import { useEffect, useMemo, useState } from 'react';
import type { LocalProjectBrowseDirectoryEntry } from '@lody/shared';
import {
  expandHomePath,
  isSameBrowsePath,
  type RemoteDirectoryPickerController,
} from './use-remote-directory-picker';

type Separator = '/' | '\\';

/** Typing pauses this long before another folder is read from the machine. */
const READ_DELAY_MS = 120;
const MAX_SUGGESTIONS = 50;

/**
 * A path being typed, as the folder to look in and the start of a name in it.
 * `typedFolder` keeps the user's own spelling, `~` included, so completing a
 * name never rewrites what they typed before it.
 */
export function splitTypedPath(
  draft: string,
  homeDir: string,
  sep: Separator
): { typedFolder: string; folder: string; prefix: string } | null {
  const typed = draft.trimStart();
  const index =
    sep === '/' ? typed.lastIndexOf('/') : Math.max(typed.lastIndexOf('/'), typed.lastIndexOf(sep));
  if (index < 0) return null;
  const typedFolder = typed.slice(0, index + 1);
  const folder = expandHomePath(typedFolder, homeDir, sep);
  const absolute = sep === '/' ? folder.startsWith('/') : /^([A-Za-z]:[\\/]|\\\\)/.test(folder);
  return absolute ? { typedFolder, folder, prefix: typed.slice(index + 1) } : null;
}

export type PathSuggestion = { entry: LocalProjectBrowseDirectoryEntry; draft: string };

/** The folders the typed path could continue into, in the order they are listed. */
export function usePathSuggestions(
  c: RemoteDirectoryPickerController,
  enabled: boolean
): { suggestions: readonly PathSuggestion[]; reading: boolean } {
  const { current, listFolder, sep } = c;
  const [read, setRead] = useState<ReadonlyMap<
    string,
    readonly LocalProjectBrowseDirectoryEntry[]
  > | null>(null);
  const homeDir = c.roots?.homeDir ?? '';
  const target = enabled ? splitTypedPath(c.pathDraft, homeDir, sep) : null;
  const folder = target?.folder ?? null;
  const entries =
    folder === null
      ? undefined
      : current && isSameBrowsePath(current.path, folder, sep)
        ? current.entries
        : read?.get(folder);
  const missing = folder !== null && entries === undefined ? folder : null;

  useEffect(() => {
    if (missing === null) return;
    let stale = false;
    const timer = setTimeout(() => {
      void listFolder(missing).then((listed) => {
        // A folder that cannot be read has nothing to suggest; Enter says why.
        if (!stale) setRead((prev) => new Map(prev).set(missing, listed ?? []));
      });
    }, READ_DELAY_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [missing, listFolder]);

  const typedFolder = target?.typedFolder ?? '';
  const prefix = target?.prefix.toLowerCase() ?? '';
  const suggestions = useMemo(
    () =>
      (entries ?? [])
        .filter((entry) => !entry.error && entry.name.toLowerCase().startsWith(prefix))
        .slice(0, MAX_SUGGESTIONS)
        .map((entry) => ({ entry, draft: `${typedFolder}${entry.name}${sep}` })),
    [entries, prefix, typedFolder, sep]
  );
  return { suggestions, reading: missing !== null };
}
