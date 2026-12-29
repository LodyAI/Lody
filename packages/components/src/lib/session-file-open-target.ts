import { stripLeadingSlashWindowsDrivePath } from '@lody/shared';
import { isAbsoluteFilePath } from './session-local-file-path';
import {
  normalizeMarkdownAgentFilePath,
  parseMarkdownAgentFileHref,
} from './markdown-agent-file-link';

/**
 * How much a requested path may be rewritten before it is sent to the machine.
 *
 * `canonical` — the caller already holds the workspace-relative path the
 * machine indexed (file tree, quick open, mobile file browser, an LSP result).
 * `markdown-href` — an href an agent wrote in chat, which may carry a line
 * suffix, percent-encoding, or an absolute host path that needs stripping.
 */
export type SessionFileOpenPathKind = 'canonical' | 'markdown-href';

/** Image URLs resolve against the document, without chat-link line/root rewriting.
 * This is resolution only; the owning machine still authorizes the real path.
 */
export function resolveMarkdownImagePath(documentPath: string, src: string): string | null {
  if (!src || src.startsWith('#') || src.startsWith('//')) return null;
  const windowsAbsolute = /^[a-z]:[\\/]/i.test(src);
  if (!windowsAbsolute && /^[a-z][a-z\d+.-]*:/i.test(src)) return null;
  let imagePath: string;
  try {
    imagePath = decodeURIComponent(src.split(/[?#]/, 1)[0]!);
  } catch {
    imagePath = src.split(/[?#]/, 1)[0]!;
  }
  if (!imagePath || imagePath.includes('\0')) return null;
  imagePath = stripLeadingSlashWindowsDrivePath(imagePath.replace(/\\/g, '/'));
  const base = documentPath.replace(/\\/g, '/');
  const joined = /^(?:\/|[a-z]:\/)/i.test(imagePath)
    ? imagePath
    : base.slice(0, base.lastIndexOf('/') + 1) + imagePath;
  // Preserve leading .. for machine-side authorization, including external files.
  const prefix = joined.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/|\/)/i)?.[0] ?? '';
  const segments: string[] = [];
  for (const segment of joined.slice(prefix.length).split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..' && segments.length && segments.at(-1) !== '..') segments.pop();
    else if (segment !== '..' || !prefix) segments.push(segment);
  }
  return prefix + segments.join('/');
}

export function normalizeIndexedRelativePath(path: string): string | null {
  if (isAbsoluteFilePath(path) || path.startsWith('~') || path.endsWith('/')) return null;
  const segments = path.split('/').filter(Boolean);
  // Parent traversal can cross a symlink; lexical folding would confirm a different file.
  if (segments.includes('..') || segments.at(-1) === '.') return null;
  return segments.filter((segment) => segment !== '.').join('/') || null;
}

/** Chat links already identify their target; do not discover or reroot other worktrees. */
export function resolveDirectMarkdownFileOpenTarget(href: string): SessionFileOpenTarget | null {
  const target = parseMarkdownAgentFileHref(href);
  if (!target) return null;
  let path = target.filePath;
  try {
    path = decodeURIComponent(path);
  } catch {
    /* Literal percent sign. */
  }
  if (
    !path ||
    Array.from(path).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    return null;
  path = stripLeadingSlashWindowsDrivePath(path.replace(/\\/gu, '/'));
  return {
    filePath: normalizeIndexedRelativePath(path) ?? path,
    fromMarkdownLink: true,
    ...(target.startLine === undefined ? {} : { startLine: target.startLine }),
    ...(target.endLine === undefined ? {} : { endLine: target.endLine }),
    ...(target.lineSuffixFormat === undefined ? {} : { lineSuffixFormat: target.lineSuffixFormat }),
  };
}

export type SessionFileOpenTargetInput = {
  readonly rawPath: string;
  readonly pathKind: SessionFileOpenPathKind;
  readonly workspacePath?: string | null;
  /** Same-machine Electron opens must not reroot another worktree into this one. */
  readonly preserveWorktreePath?: boolean;
  /** An anchor the caller already has, rather than one encoded in the path. */
  readonly startLine?: number;
  readonly endLine?: number;
};

export type SessionFileOpenTarget = {
  readonly filePath: string;
  readonly startLine?: number;
  readonly endLine?: number;
  /** True when the path was parsed as an agent-written link, for analytics. */
  readonly fromMarkdownLink: boolean;
  readonly resolveMarkdownLink?: boolean;
  readonly lineSuffixFormat?: 'github' | 'colon' | 'vscode';
};

/**
 * Decide the exact path to ask the machine for.
 *
 * The provenance split is the whole point. `normalizeMarkdownAgentFilePath` is
 * built for hrefs an agent typed, so it URL-decodes, strips a trailing
 * `:<line>` / `#L<line>`, and removes a `.../worktrees/<uuid>/` prefix. Applied
 * to a path that came out of the file index — where every one of those
 * sequences can be a real part of a real filename — it silently asks the
 * machine for a file that does not exist:
 *
 *   `docs/report%20v2.md`            → `docs/report v2.md`   (decoded)
 *   `logs/2024:30.txt`               → `logs/2024`           (read as a line)
 *   `fixtures/worktrees/<uuid>/a.txt` → `a.txt`              (read as a host root)
 *
 * So a `canonical` path is passed through untouched, and only a `markdown-href`
 * gets the parsing it was written for.
 */
export function resolveSessionFileOpenTarget(
  input: SessionFileOpenTargetInput
): SessionFileOpenTarget {
  if (input.pathKind === 'canonical') {
    return {
      filePath: input.rawPath,
      ...(input.startLine === undefined ? {} : { startLine: input.startLine }),
      ...(input.endLine === undefined ? {} : { endLine: input.endLine }),
      fromMarkdownLink: false,
    };
  }

  const parsedInput = parseMarkdownAgentFileHref(input.rawPath);
  let sourcePath = parsedInput?.filePath ?? input.rawPath;
  try {
    sourcePath = decodeURIComponent(sourcePath);
  } catch {
    /* Keep malformed escapes verbatim. */
  }
  const relativeSource =
    !/^(?:[\\/]|[a-z]:[\\/]|~)/i.test(sourcePath.trim()) &&
    !sourcePath.split(/[\\/]/).includes('..');

  const normalizedPath = normalizeMarkdownAgentFilePath(
    input.rawPath,
    input.workspacePath,
    input.preserveWorktreePath
  );
  const parsedTarget = parseMarkdownAgentFileHref(normalizedPath);
  const startLine = input.startLine ?? parsedTarget?.startLine;
  const endLine = input.endLine ?? parsedTarget?.endLine;
  return {
    filePath: parsedTarget?.filePath ?? normalizedPath,
    ...(startLine === undefined ? {} : { startLine }),
    ...(endLine === undefined ? {} : { endLine }),
    fromMarkdownLink: parsedTarget != null,
    ...(relativeSource ? { resolveMarkdownLink: true } : {}),
    ...(parsedTarget?.lineSuffixFormat === undefined
      ? {}
      : { lineSuffixFormat: parsedTarget.lineSuffixFormat }),
  };
}
