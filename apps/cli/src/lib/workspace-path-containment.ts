import path from 'node:path';
import { isInCodeCollabIgnoredDirectory } from './code-collab/workspace-watch-path-policy';

export function isWithinCanonicalRoot(canonicalRoot: string, targetPath: string): boolean {
  const rel = path.relative(canonicalRoot, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function hasGitMetadataSegment(relativePath: string): boolean {
  if (!relativePath) return false;
  return relativePath
    .replaceAll('\\', '/')
    .split('/')
    .some((segment) => segment.toLowerCase() === '.git');
}

export function normalizeRelativeDirectoryPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed === '' || trimmed === '.') return '';
  if (trimmed.includes('\0')) return null;
  const normalized = trimmed
    .replace(/\\/gu, '/')
    .replace(/\/{2,}/gu, '/')
    .replace(/\/+$/u, '');
  if (!normalized || normalized === '.') return '';
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return null;
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }
  return normalized.normalize('NFC');
}

export function collectGitWorkspacePaths(input: {
  readonly trackedStdout: string;
  readonly untrackedPaths: Iterable<string>;
  readonly deletedStdout?: string;
  readonly normalizePath: (raw: string) => string;
  readonly isAllowedPath: (normalized: string) => boolean;
  readonly maxFiles?: number;
}): { readonly paths: string[]; readonly truncated: boolean } {
  const deletedSet = new Set<string>();
  if (input.deletedStdout && input.deletedStdout.length > 0) {
    for (const raw of input.deletedStdout.split('\0')) {
      if (!raw) continue;
      const normalized = input.normalizePath(raw);
      if (normalized && input.isAllowedPath(normalized)) deletedSet.add(normalized);
    }
  }

  const deduped = new Set<string>();
  let truncated = false;
  const maxFiles = input.maxFiles;

  for (const raw of input.trackedStdout.split('\0')) {
    if (!raw) continue;
    const normalized = input.normalizePath(raw);
    if (!normalized || !input.isAllowedPath(normalized) || deletedSet.has(normalized)) continue;
    if (deduped.has(normalized)) continue;
    if (maxFiles !== undefined && deduped.size >= maxFiles) {
      truncated = true;
      break;
    }
    deduped.add(normalized);
  }

  if (!truncated) {
    for (const raw of input.untrackedPaths) {
      if (!raw) continue;
      const normalized = input.normalizePath(raw);
      if (
        !normalized ||
        !input.isAllowedPath(normalized) ||
        isInCodeCollabIgnoredDirectory(normalized)
      ) {
        continue;
      }
      if (deduped.has(normalized)) continue;
      if (maxFiles !== undefined && deduped.size >= maxFiles) {
        truncated = true;
        break;
      }
      deduped.add(normalized);
    }
  }

  return { paths: [...deduped], truncated };
}
