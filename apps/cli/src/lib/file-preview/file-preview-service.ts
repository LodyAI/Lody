import { binaryPreviewLimit, readPreviewBytes } from './preview-read';
import { resolveMarkdownFileLink } from '@lody/shared/node/file-link-resolution';
import type { LocalFileResolution } from '@lody/shared/local-file-preview';
import { createHash } from 'node:crypto';
import {
  FILE_DOWNLOAD_MAX_BYTES,
  FILE_DOWNLOAD_CHUNK_BYTES,
  FileDownloadRequestSchema,
  type FileDownloadRequest,
  type FileDownloadResponse,
} from '@lody/shared';
import { open, stat, realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  FILE_PREVIEW_PROTOCOL_VERSION,
  FILE_PREVIEW_V3_LIMITS,
  filePreviewV3Error,
  getAudioMimeTypeForPath,
  getImageMimeTypeForPath,
  isBinaryImagePath,
  type FilePreviewV3Content,
  type FilePreviewV3Digest,
  type FilePreviewV3Limits,
  type FilePreviewV3Request,
  type FilePreviewV3Response,
  type FilePreviewV3TextFormat,
  type SessionId,
  type SessionFileRoot,
} from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import {
  resolveFilePreviewPath,
  type FilePreviewPathPolicyOptions,
  type FilePreviewIoFailure,
} from './file-preview-path-policy';

const gzipAsync = promisify(gzip);

/**
 * Resolves the session's workspace root. Same contract as the Code Collab
 * resolver so `MessageHandler` can hand over the one it already owns — preview
 * needs the root and the ownership check, and nothing else from Code Collab.
 */
export type FilePreviewWorkspaceResolver = (
  sessionId: SessionId,
  rootId?: string
) => Promise<
  | {
      readonly ok: true;
      readonly ownerSessionId: SessionId;
      readonly workspaceRoot: string;
      readonly fileRoots?: readonly SessionFileRoot[];
    }
  | {
      readonly ok: false;
      readonly code:
        | 'session_not_found'
        | 'workspace_root_unavailable'
        | 'permission_denied'
        | 'machine_offline'
        | 'transient_io';
      readonly message: string;
    }
>;

/** Local ownership is required even when the session's workspace is unavailable. */
export type FilePreviewLocalWorkspaceResolver = (
  sessionId: SessionId,
  rootId?: string
) => Promise<
  | {
      readonly ok: true;
      readonly ownerSessionId: SessionId;
      readonly workspaceRoot: string | null;
      readonly fileRoots?: readonly SessionFileRoot[];
    }
  | Extract<Awaited<ReturnType<FilePreviewWorkspaceResolver>>, { ok: false }>
>;

export type FilePreviewServiceOptions = {
  /** Encrypted readers cannot authorize Git subprocess discovery. */
  readonly allowGitDiscovery?: boolean;
  readonly onDiagnostic?: (event: Readonly<Record<string, unknown>>) => void;
  readonly resolveWorkspace: FilePreviewWorkspaceResolver;
  /** Explicit paid entitlement; unavailable billing never grants the larger transfer. */
  readonly canDownloadLargeFiles?: () => Promise<boolean>;
  readonly resolveLocalWorkspace: FilePreviewLocalWorkspaceResolver;
  readonly limits?: Partial<typeof FILE_PREVIEW_V3_LIMITS>;
  readonly pathPolicy?: FilePreviewPathPolicyOptions;
};

/**
 * File Preview v3: read one file and return it.
 *
 * The whole point of this service is what it does NOT do. It never starts a
 * workspace watcher, never reconciles the file index, never recomputes All
 * Changes, and never publishes a Flock — previewing a file is a read, and
 * activating Code Collab for it turned one click into an O(workspace) job.
 * Keep it that way: if a future change needs shared state here, it belongs in
 * `CodeCollabV2Service`, not in this file.
 */
export class FilePreviewService {
  private readonly limits: typeof FILE_PREVIEW_V3_LIMITS;

  constructor(private readonly deps: FilePreviewServiceOptions) {
    this.limits = { ...FILE_PREVIEW_V3_LIMITS, ...deps.limits };
  }

  private resolvePath(
    request: FilePreviewV3Request,
    workspace: {
      readonly ownerSessionId: SessionId;
      readonly workspaceRoot: string | null;
      readonly fileRoots?: readonly SessionFileRoot[];
    },
    local: boolean
  ) {
    const failures: FilePreviewIoFailure[] = [];
    const result = resolveFilePreviewPath({
      workspaceRoot: workspace.workspaceRoot,
      requestedPath: request.path,
      sessionRoots: workspace.fileRoots,
      options: {
        ...this.deps.pathPolicy,
        allowArbitraryPaths: local,
        onIoError: (failure) => {
          if (failures.length < 8) failures.push(failure);
        },
      },
    });
    this.deps.onDiagnostic?.({
      stage: 'resolve-path',
      transport: local ? 'local' : 'remote',
      sessionId: request.sessionId,
      ownerSessionId: workspace.ownerSessionId,
      requestedPath: request.path,
      workspaceRoot: workspace.workspaceRoot,
      ...(result.ok
        ? {
            status: 'ok',
            absolutePath: result.resolved.absolutePath,
            reportedPath: result.resolved.reportedPath,
            external: result.resolved.external,
          }
        : { status: 'error', code: result.rejection.code }),
      ...(failures.length ? { failures } : {}),
    });
    return result;
  }

  /** Local IPC resolves identity; Electron owns content IO and resource lifetime. */
  async resolveLocalFile(
    request: FilePreviewV3Request,
    expectedOwnerSessionId?: string
  ): Promise<LocalFileResolution | import('@lody/shared').FilePreviewV3Error> {
    const workspace = await this.deps.resolveLocalWorkspace(
      request.sessionId as SessionId,
      request.rootId
    );
    if (!workspace.ok) {
      this.deps.onDiagnostic?.({
        stage: 'resolve-workspace',
        transport: 'local',
        sessionId: request.sessionId,
        requestedPath: request.path,
        status: 'error',
        code: workspace.code,
      });
      return filePreviewV3Error(workspace.code, { message: workspace.message });
    }
    if (expectedOwnerSessionId && workspace.ownerSessionId !== expectedOwnerSessionId) {
      this.deps.onDiagnostic?.({
        stage: 'resolve-owner',
        transport: 'local',
        sessionId: request.sessionId,
        requestedPath: request.path,
        expectedOwnerSessionId,
        ownerSessionId: workspace.ownerSessionId,
        status: 'error',
        code: 'permission_denied',
      });
      return filePreviewV3Error('permission_denied', {
        message: 'Local file preview owner session mismatch.',
        path: request.path,
      });
    }
    const resolution = this.resolvePath(request, workspace, true);
    if (!resolution.ok)
      return filePreviewV3Error(resolution.rejection.code, {
        message: resolution.rejection.message,
        path: request.path,
        retryable: resolution.rejection.code === 'transient_io',
      });
    return {
      status: 'local-file',
      path: resolution.resolved.reportedPath,
      absolutePath: resolution.resolved.absolutePath,
      external: resolution.resolved.external,
    };
  }

  async downloadFileChunk(input: FileDownloadRequest): Promise<FileDownloadResponse> {
    const parsed = FileDownloadRequestSchema.safeParse(input);
    if (!parsed.success) return { status: 'error', code: 'invalid_path' };
    const request = parsed.data;
    try {
      const workspace = await this.deps.resolveWorkspace(
        request.sessionId as SessionId,
        request.rootId
      );
      if (!workspace.ok) return { status: 'error', code: workspace.code };
      if (!(await this.deps.canDownloadLargeFiles?.()))
        return { status: 'error', code: 'paid_plan_required' };
      const resolution = this.resolvePath(
        { ...request, v: FILE_PREVIEW_PROTOCOL_VERSION },
        workspace,
        false
      );
      if (!resolution.ok) return { status: 'error', code: resolution.rejection.code };
      const resolved = resolution.resolved;
      const file = await open(resolved.absolutePath, 'r');
      try {
        const before = await file.stat({ bigint: true });
        // Recheck the canonical path after open so a replaced symlink cannot
        // turn a formerly allowed name into a read of a different file.
        const current = this.resolvePath(
          { ...request, v: FILE_PREVIEW_PROTOCOL_VERSION },
          workspace,
          false
        );
        if (
          !current.ok ||
          current.resolved.absolutePath !== resolved.absolutePath ||
          (await realpath(resolved.absolutePath)) !== resolved.absolutePath
        )
          return { status: 'error', code: 'path_not_allowed' };
        const currentStat = await stat(current.resolved.absolutePath, { bigint: true });
        if (currentStat.dev !== before.dev || currentStat.ino !== before.ino)
          return { status: 'error', code: 'file_changed' };
        if (!before.isFile()) return { status: 'error', code: 'not_a_file' };
        if (before.size > BigInt(FILE_DOWNLOAD_MAX_BYTES))
          return { status: 'error', code: 'too_large' };
        const revisionOf = (metadata: typeof before) =>
          createHash('sha256')
            .update(
              [
                resolved.absolutePath,
                metadata.dev,
                metadata.ino,
                metadata.size,
                metadata.mtimeNs,
                metadata.ctimeNs,
              ].join(':')
            )
            .digest('hex');
        const revision = revisionOf(before);
        if (request.revision && request.revision !== revision)
          return { status: 'error', code: 'file_changed' };
        const sizeBytes = Number(before.size);
        if (request.offset > sizeBytes) return { status: 'error', code: 'file_changed' };
        const bytes = Buffer.alloc(Math.min(FILE_DOWNLOAD_CHUNK_BYTES, sizeBytes - request.offset));
        let read = 0;
        while (read < bytes.length) {
          const result = await file.read(bytes, read, bytes.length - read, request.offset + read);
          if (result.bytesRead === 0) return { status: 'error', code: 'file_changed' };
          read += result.bytesRead;
        }
        if (revisionOf(await file.stat({ bigint: true })) !== revision)
          return { status: 'error', code: 'file_changed' };
        return {
          status: 'ok',
          path: resolved.reportedPath,
          revision,
          sizeBytes,
          offset: request.offset,
          data: bytes.toString('base64'),
        };
      } finally {
        await file.close();
      }
    } catch {
      return { status: 'error', code: 'transient_io' };
    }
  }

  async previewFile(
    request: FilePreviewV3Request,
    transport: 'remote' | 'local-ipc' = 'remote'
  ): Promise<FilePreviewV3Response> {
    if (request.resolveMarkdownLink && this.deps.allowGitDiscovery === false)
      return filePreviewV3Error('unsupported_protocol', {
        message:
          'Markdown worktree discovery is unavailable for encrypted read queries. Open an explicit file path.',
        path: request.path,
      });
    const limits = this.limits;
    const workspace = await this.deps.resolveWorkspace(
      request.sessionId as SessionId,
      request.rootId
    );
    if (!workspace.ok) {
      this.deps.onDiagnostic?.({
        stage: 'resolve-workspace',
        transport: 'remote',
        sessionId: request.sessionId,
        requestedPath: request.path,
        status: 'error',
        code: workspace.code,
      });
      return filePreviewV3Error(workspace.code, {
        message: workspace.message,
        path: request.path,
        retryable: workspace.code === 'transient_io' || workspace.code === 'machine_offline',
      });
    }

    if (request.resolveMarkdownLink)
      return resolveMarkdownFileLink({
        workspaceRoot: workspace.workspaceRoot,
        requestedPath: request.path,
        sessionRoots: workspace.fileRoots,
        options: { ...this.deps.pathPolicy, allowArbitraryPaths: false },
      });
    const resolution = this.resolvePath(request, workspace, false);
    if (!resolution.ok) {
      return filePreviewV3Error(resolution.rejection.code, {
        message: resolution.rejection.message,
        path: request.path,
        retryable: resolution.rejection.code === 'transient_io',
      });
    }

    const resolved = resolution.resolved;
    // Known raster and audio formats use the binary budget before reading.
    // SVG stays editable text. Other paths are classified by content below.
    const audioType = getAudioMimeTypeForPath(resolved.reportedPath);
    const binaryByName = isBinaryImagePath(resolved.reportedPath) || audioType !== undefined;
    const limitBytes = Math.min(
      binaryByName ? limits.maxBinaryBytes : limits.maxTextBytes,
      request.maxBytes ?? Number.MAX_SAFE_INTEGER
    );
    if (resolved.sizeBytes > limitBytes) {
      return filePreviewV3Error('too_large', {
        message: 'File is too large to preview.',
        path: resolved.reportedPath,
        sizeBytes: resolved.sizeBytes,
        limitBytes,
      });
    }

    let bytes: Buffer;
    try {
      bytes = await readFileWithinLimit(resolved.absolutePath, limitBytes);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      this.deps.onDiagnostic?.({
        stage: 'read',
        transport: 'remote',
        sessionId: request.sessionId,
        ownerSessionId: workspace.ownerSessionId,
        requestedPath: request.path,
        absolutePath: resolved.absolutePath,
        status: 'error',
        code: code ?? 'UNKNOWN',
      });
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return filePreviewV3Error('file_not_found', {
          message: 'File was not found.',
          path: resolved.reportedPath,
        });
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return filePreviewV3Error('permission_denied', {
          message: 'Permission denied.',
          path: resolved.reportedPath,
        });
      }
      if (code === 'EFBIG') {
        return filePreviewV3Error('too_large', {
          message: 'File grew past the preview limit while it was being read.',
          path: resolved.reportedPath,
          limitBytes,
        });
      }
      return filePreviewV3Error('transient_io', {
        message: formatErrorMessage(error),
        path: resolved.reportedPath,
        retryable: true,
      });
    }

    const text = binaryByName ? undefined : decodePreviewText(bytes);
    // A cached digest must never bypass a downgrade or a billing outage.
    if (text === undefined) {
      const binaryLimit = await binaryPreviewLimit(
        bytes.length,
        limits.maxBinaryBytes,
        transport === 'local-ipc' ? transport : this.deps.canDownloadLargeFiles
      );
      if (bytes.length > binaryLimit) {
        return filePreviewV3Error('too_large', {
          message: 'Binary file is too large to preview.',
          path: resolved.reportedPath,
          sizeBytes: bytes.length,
          limitBytes: binaryLimit,
        });
      }
    }

    const metadata = {
      v: FILE_PREVIEW_PROTOCOL_VERSION,
      path: resolved.reportedPath,
      ...(resolved.external ? { external: true } : {}),
      digest: digestBytes(bytes),
      sizeBytes: bytes.length,
    } as const;
    if (request.knownDigest === metadata.digest) return { status: 'unchanged', ...metadata };

    if (text === undefined) {
      return {
        status: 'ok',
        ...metadata,
        kind: 'binary',
        content: { encoding: 'base64', data: bytes.toString('base64'), rawBytes: bytes.length },
        mimeType: audioType ?? getImageMimeTypeForPath(metadata.path) ?? 'application/octet-stream',
        readonly: true,
      };
    }

    let content: FilePreviewV3Content;
    try {
      content = await this.encodeTextContent(bytes, text, limits);
    } catch (error) {
      return filePreviewV3Error('too_large', {
        message: formatErrorMessage(error),
        path: resolved.reportedPath,
        sizeBytes: bytes.byteLength,
        limitBytes: limits.maxCompressedBytes,
      });
    }

    return {
      status: 'ok',
      ...metadata,
      kind: 'text',
      content,
      format: detectTextFormat(bytes, text),
      // Preview never grants write access; saving stays on the Code Collab
      // save-text path, which runs its own owner/write authorization.
      readonly: true,
    };
  }

  private async encodeTextContent(
    bytes: Uint8Array,
    text: string,
    limits: FilePreviewV3Limits
  ): Promise<FilePreviewV3Content> {
    if (bytes.byteLength <= limits.plainTextBytes) {
      return { encoding: 'utf8-plain', text, rawBytes: bytes.byteLength };
    }
    const compressed = await gzipAsync(bytes);
    if (compressed.byteLength > limits.maxCompressedBytes) {
      throw new Error(`Compressed preview payload exceeds ${limits.maxCompressedBytes} bytes.`);
    }
    return {
      encoding: 'utf8-gzip-base64',
      data: compressed.toString('base64'),
      rawBytes: bytes.byteLength,
      compressedBytes: compressed.byteLength,
    };
  }
}

async function readFileWithinLimit(absolutePath: string, limitBytes: number): Promise<Buffer> {
  const handle = await open(absolutePath, 'r');
  try {
    const { size } = await handle.stat();
    if (size <= limitBytes) {
      const { bytes, truncated } = await readPreviewBytes(handle, size, limitBytes);
      if (!truncated) return bytes;
    }
    throw Object.assign(new Error('File exceeds the preview limit.'), { code: 'EFBIG' });
  } finally {
    await handle.close();
  }
}

function digestBytes(bytes: Uint8Array): FilePreviewV3Digest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function decodePreviewText(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8192).includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function detectTextFormat(bytes: Uint8Array, text: string): FilePreviewV3TextFormat {
  return {
    bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
    eol: detectEol(text),
  };
}

function detectEol(text: string): FilePreviewV3TextFormat['eol'] {
  let hasCrlf = false;
  let hasLf = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 13) {
      if (text.charCodeAt(index + 1) === 10) {
        hasCrlf = true;
        index += 1;
      } else {
        return 'mixed';
      }
    } else if (code === 10) {
      hasLf = true;
    }
    if (hasCrlf && hasLf) return 'mixed';
  }
  if (hasCrlf) return 'crlf';
  if (hasLf) return 'lf';
  return 'unknown';
}
