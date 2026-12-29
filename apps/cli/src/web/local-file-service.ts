import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { open, readdir, stat as fsStat, type FileHandle } from 'node:fs/promises';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { getImageMimeTypeForPath, isBinaryImagePath } from '@lody/shared/image-file-types';
import {
  LOCAL_TEXT_EDIT_BYTES,
  LOCAL_TEXT_PAGE_BYTES,
  type LocalFilePreviewResource,
} from '@lody/shared/local-file-preview';
import { resolveMarkdownFileLink } from '@lody/shared/node/file-link-resolution';
import { resolveFilePreviewPath } from '@lody/shared/node/file-preview-path-policy';

const VIDEO_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  webm: 'video/webm',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
};

function getVideoMimeTypeForPath(filePath: string): string | undefined {
  const extension = /\.([^./\\]+)$/u.exec(filePath)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(VIDEO_MIME_BY_EXTENSION, extension)
    ? VIDEO_MIME_BY_EXTENSION[extension]
    : undefined;
}

const fileRevision = (s: Stats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

async function readWindow(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, offset + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total === length ? buffer : buffer.subarray(0, total);
}

export const LocalFilePreviewRequestSchema = z
  .object({
    machineId: z.string().min(1),
    path: z.string().min(1),
    workspaceRoot: z.string().nullable().optional(),
    resolveMarkdownLink: z.literal(true).optional(),
  })
  .strict();

export type LocalFilePreviewRequest = z.infer<typeof LocalFilePreviewRequestSchema>;

type RegisteredResource = {
  owner: number;
  path: string;
  revision: string;
  size: number;
  mime: string;
  text: boolean;
};

export type DirectoryListEntry = {
  name: string;
  path: string;
  isDirectory: boolean;
};

export type DirectoryListingResult = {
  currentPath: string;
  parentPath: string | null;
  homeDir: string;
  entries: DirectoryListEntry[];
};

export class WebLocalFileService {
  private readonly resources = new Map<string, RegisteredResource>();

  releaseOwner(owner: number): void {
    for (const [token, resource] of this.resources) {
      if (resource.owner === owner) {
        this.resources.delete(token);
      }
    }
  }

  async previewFile(
    owner: number,
    request: LocalFilePreviewRequest,
    localMachineId: string | null
  ) {
    if (!localMachineId || request.machineId !== localMachineId) {
      return null;
    }
    if (request.workspaceRoot != null && !path.isAbsolute(request.workspaceRoot)) {
      return {
        status: 'error' as const,
        v: 3 as const,
        code: 'invalid_path' as const,
        message: 'The session workspace must be an absolute path.',
        path: request.path,
      };
    }
    if (request.resolveMarkdownLink) {
      return resolveMarkdownFileLink({
        requestedPath: request.path,
        workspaceRoot: request.workspaceRoot ?? null,
        options: { allowArbitraryPaths: true },
      });
    }
    const resolution = resolveFilePreviewPath({
      requestedPath: request.path,
      workspaceRoot: request.workspaceRoot ?? null,
      options: { allowArbitraryPaths: true },
    });
    if (!resolution.ok) {
      return {
        status: 'error' as const,
        v: 3 as const,
        ...resolution.rejection,
        path: request.path,
        retryable: resolution.rejection.code === 'transient_io',
      };
    }

    const handle = await open(
      resolution.resolved.absolutePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('Not a regular file.');
      }
      const reportedPath = resolution.resolved.reportedPath;
      const isPdf = reportedPath.toLowerCase().endsWith('.pdf');
      const imageMime = isBinaryImagePath(reportedPath)
        ? getImageMimeTypeForPath(reportedPath)
        : undefined;
      const videoMime = imageMime ? undefined : getVideoMimeTypeForPath(reportedPath);
      const mime = imageMime ?? videoMime ?? (isPdf ? 'application/pdf' : undefined);
      const bytes = mime
        ? Buffer.alloc(0)
        : await readWindow(handle, 0, Math.min(stat.size, LOCAL_TEXT_EDIT_BYTES + 1));

      let text: string | undefined;
      if (!mime && !bytes.subarray(0, 8192).includes(0)) {
        try {
          text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, {
            stream: bytes.length < stat.size,
          });
        } catch {
          // binary file
        }
      }

      if (fileRevision(await handle.stat()) !== fileRevision(stat)) {
        throw new Error('File changed. Reopen the preview.');
      }

      if (text !== undefined && stat.size <= LOCAL_TEXT_EDIT_BYTES) {
        return {
          status: 'ok' as const,
          v: 3 as const,
          path: reportedPath,
          external: resolution.resolved.external,
          digest:
            `sha256:${createHash('sha256').update(bytes).digest('hex')}` as `sha256:${string}`,
          kind: 'text' as const,
          sizeBytes: stat.size,
          readonly: true,
          content: { encoding: 'utf8-plain' as const, text, rawBytes: bytes.length },
          format: {
            bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
            eol: (text.includes('\r\n')
              ? text.replaceAll('\r\n', '').includes('\n')
                ? 'mixed'
                : 'crlf'
              : text.includes('\n')
                ? 'lf'
                : 'unknown') as 'mixed' | 'crlf' | 'lf' | 'unknown',
          },
        };
      }

      const rev = fileRevision(stat);
      let token = [...this.resources].find(
        ([, r]) => r.owner === owner && r.path === resolution.resolved.absolutePath && r.revision === rev
      )?.[0];
      if (!token) {
        const owned = [...this.resources].filter(([, r]) => r.owner === owner);
        if (owned.length >= 256) {
          this.resources.delete(owned[0]![0]);
        }
        token = randomUUID();
        this.resources.set(token, {
          owner,
          path: resolution.resolved.absolutePath,
          revision: rev,
          size: stat.size,
          text: text !== undefined,
          mime: mime ?? 'application/octet-stream',
        });
      }

      return {
        status: 'resource',
        path: reportedPath,
        external: resolution.resolved.external,
        kind: text === undefined ? 'binary' : 'text',
        sizeBytes: stat.size,
        url: `/api/local-file/${token}`,
      } satisfies LocalFilePreviewResource;
    } finally {
      await handle.close();
    }
  }

  async serveResource(
    token: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const resource = this.resources.get(token);
    if (!resource) {
      res.writeHead(404);
      res.end();
      return;
    }
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }

    let handle: FileHandle | undefined;
    try {
      handle = await open(
        resource.path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      const stat = await handle.stat();
      if (!stat.isFile() || fileRevision(stat) !== resource.revision) {
        res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('File changed. Reopen the preview.');
        return;
      }

      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      const match = rangeHeader?.match(/^bytes=(\d+)-(\d*)$/u);
      const start = match ? Number(match[1]) : 0;
      let end = match && match[2] ? Number(match[2]) : resource.size - 1;
      if (
        (rangeHeader && !match) ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        (resource.size > 0 && start >= resource.size) ||
        (resource.size > 0 && end < start)
      ) {
        res.writeHead(416, { 'Content-Range': `bytes */${resource.size}` });
        res.end();
        return;
      }
      end = resource.size === 0 ? -1 : Math.min(end, resource.size - 1);
      const length = resource.size === 0 ? 0 : end - start + 1;

      if (resource.text && (!rangeHeader || length > LOCAL_TEXT_PAGE_BYTES + 6)) {
        res.writeHead(416);
        res.end();
        return;
      }

      const headers: http.OutgoingHttpHeaders = {
        'Content-Type': resource.mime,
        'Content-Length': String(length),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        ...(rangeHeader && resource.size > 0
          ? { 'Content-Range': `bytes ${start}-${end}/${resource.size}` }
          : {}),
      };

      res.writeHead(rangeHeader ? 206 : 200, headers);
      if (method === 'HEAD' || length === 0) {
        res.end();
        return;
      }

      const data = await readWindow(handle, start, length);
      res.end(data);
    } catch {
      if (!res.headersSent) {
        res.writeHead(404);
      }
      res.end();
    } finally {
      await handle?.close();
    }
  }

  async listDirectory(requestedPath?: string | null): Promise<DirectoryListingResult> {
    const homeDir = os.homedir();
    const trimmed = typeof requestedPath === 'string' ? requestedPath.trim() : '';
    const expanded =
      trimmed === '~'
        ? homeDir
        : trimmed.startsWith('~/')
          ? path.join(homeDir, trimmed.slice(2))
          : trimmed || homeDir;
    const resolved = path.resolve(expanded);
    const info = await fsStat(resolved);
    if (!info.isDirectory()) {
      throw new Error('Target path is not a directory');
    }

    const dirents = await readdir(resolved, { withFileTypes: true });
    const entries: DirectoryListEntry[] = [];
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      entries.push({
        name: dirent.name,
        path: path.join(resolved, dirent.name),
        isDirectory: true,
      });
    }
    entries.sort((a, b) => {
      const aHidden = a.name.startsWith('.');
      const bHidden = b.name.startsWith('.');
      if (aHidden !== bHidden) return aHidden ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

    const parent = path.dirname(resolved);
    return {
      currentPath: resolved,
      parentPath: parent !== resolved ? parent : null,
      homeDir,
      entries,
    };
  }
}
