import { isElectronRenderer } from '@/lib/electron';

/**
 * Turning a dropped `File` into its on-disk path: a folder becomes a `@path`
 * mention, and an original file is sent by path so the host reads it from disk.
 *
 * Only the desktop shell can name the path: the preload's `__LODY_WEB_UTILS__`
 * wraps Electron's `webUtils.getPathForFile`, the one sanctioned way to read a
 * dropped `File`'s location now that `File.path` is gone. Web and mobile have
 * no equivalent, so there a directory drop resolves to nothing — never to an
 * upload, which is what produced the failed attachment chip this replaces.
 */

/**
 * Preserved on-disk paths for synthetic `File` instances reconstructed from
 * `SessionAttachmentDraft` when returning a failed send to edit.
 */
const rememberedLocalPaths = new WeakMap<File, string>();

export function rememberDroppedFileLocalPath(file: File, path: string): void {
  const trimmed = path.trim();
  if (trimmed) rememberedLocalPaths.set(file, trimmed);
}

/** Absolute on-disk path of a dropped `File`; null on web/mobile or an older preload. */
export function getDroppedFileLocalPath(file: File): string | null {
  const remembered = rememberedLocalPaths.get(file);
  if (remembered) return remembered;
  if (!isElectronRenderer()) return null;
  const getPathForFile = window.__LODY_WEB_UTILS__?.getPathForFile;
  if (typeof getPathForFile !== 'function') return null;
  try {
    const path = getPathForFile(file);
    return typeof path === 'string' && path.trim() ? path : null;
  } catch {
    return null;
  }
}

export type PathMentionInsertion = {
  /** Absolute, forward-slash; only filesystem roots retain a trailing slash. */
  path: string;
  kind: 'dir' | 'file';
};

/**
 * The mention a dropped path becomes: the ABSOLUTE path, deliberately. The
 * agent resolves it wherever its cwd is — a worktree, another project, the
 * home folder — where a path made relative to the wrong root would name the
 * wrong place, and the user can read exactly what was dropped.
 */
export function toPathMentionInsertion(
  absolutePath: string,
  kind: PathMentionInsertion['kind']
): PathMentionInsertion {
  const forward = absolutePath.replace(/\\/g, '/');
  if (/^[a-z]:\/+$/i.test(forward)) return { path: `${forward.slice(0, 2)}/`, kind };
  const trimmed = forward.replace(/\/+$/, '');
  // Keep a bare filesystem root (`/`) rather than collapsing it to nothing.
  return { path: trimmed || (forward.startsWith('/') ? '/' : forward), kind };
}
