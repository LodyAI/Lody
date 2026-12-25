import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { v4 as uuidV4 } from 'uuid';
import {
  getServerNow,
  isTextPreviewable,
  SESSION_FILE_MAX_SIZE_BYTES,
  SESSION_FILE_PREVIEW_SNIFF_BYTES,
  SESSION_IMAGE_MAX_SIZE_BYTES,
  type EncryptedAttachment,
  type MachineId,
  type SessionFilePayload,
  type SessionId,
  type SessionImagePayload,
  type WorkspaceId,
} from '@lody/shared';
import {
  ConnectorMediaError,
  type BotChannelMediaStore,
  type ChannelAttachment,
} from '@/automations/connectors/types';
import type {
  UploadableImageFile,
  UploadedSessionFile,
  UploadedSessionImage,
  ValidatedUploadFile,
} from './session-attachment-transfer';
import {
  copyIntoSessionFileBlobStore,
  getSessionFileBlobPath,
  readLocalSessionImage,
  storeLocalSessionImage,
} from './session-file-blob-store';

export interface BotChannelMediaStoreDeps {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly encryptedAttachments: boolean;
  readonly localImageScope: (sessionId: SessionId) => Parameters<typeof readLocalSessionImage>[0];
  readonly uploadSessionImageFile: (args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    file: UploadableImageFile;
  }) => Promise<UploadedSessionImage>;
  readonly uploadValidatedSessionFile: (args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    file: ValidatedUploadFile;
  }) => Promise<UploadedSessionFile>;
  readonly fetchSessionImageForPrompt: (args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    imageId: string;
    expectedMimeType: string;
    encryption?: EncryptedAttachment;
  }) => Promise<{ bytes: Buffer; mimeType: string }>;
  readonly downloadSessionFileToDisk: (args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    fileId: string;
    expectedSha256?: string;
    encryption?: EncryptedAttachment;
    destPath: string;
  }) => Promise<{ ok: true } | { ok: false; message: string }>;
  readonly resolveSessionImageAttachmentFileName: (
    image: { type: 'image' } & SessionImagePayload,
    mimeType: string
  ) => string;
  readonly enqueueLocalImageBackfill: (sessionId: SessionId, image: SessionImagePayload) => void;
  readonly enqueueSessionFileBackfill: (sessionId: SessionId, fileId: string) => void;
}

/**
 * Creates a private `0700` staging directory and always cleans it up in `finally`,
 * including if `chmod` itself fails. Required for E2EE decrypted staging and inbound blobs.
 */
async function withPrivateTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await fs.promises.chmod(dir, 0o700);
    return await fn(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function assertBoundedMediaSize(args: {
  readonly sizeBytes: number;
  readonly maxBytes: number;
  readonly fileName: string;
  readonly emptyCode: 'download_failed' | 'upload_failed';
}): void {
  if (args.sizeBytes <= 0) {
    throw new ConnectorMediaError(args.emptyCode, `Media "${args.fileName}" is empty`);
  }
  if (args.sizeBytes > args.maxBytes) {
    throw new ConnectorMediaError(
      'too_large',
      `Media "${args.fileName}" exceeds ${args.maxBytes} bytes (${args.sizeBytes} bytes)`
    );
  }
}

/**
 * Host-side implementation of `BotChannelMediaStore`.
 *
 * Non-typeable invariants enforced here:
 * - E2EE isolation: when `encryptedAttachments` is true, inbound media uploads encrypted directly
 *   (never writing plaintext local blobs) and outbound reads never open plaintext local blobs.
 * - Pre-read ceiling: outbound file reads check both CRDT `file.sizeBytes` and on-disk `stat.size`
 *   against `maxBytes` before buffering bytes into RAM so oversized files fail fast with `too_large`.
 * - Plaintext local reads verify `machineId === this.machineId` and `sha256` integrity, and inbound
 *   plaintext writes enqueue background relay backfill.
 */
export function createBotChannelMediaStore(deps: BotChannelMediaStoreDeps): BotChannelMediaStore {
  const readOutboundFileBytes = async (args: {
    readonly sessionId: SessionId;
    readonly file: SessionFilePayload;
    readonly maxBytes: number;
  }): Promise<{ readonly bytes: Buffer; readonly mimeType: string; readonly fileName: string }> => {
    const { file, maxBytes } = args;
    assertBoundedMediaSize({
      sizeBytes: file.sizeBytes,
      maxBytes,
      fileName: file.fileName,
      emptyCode: 'upload_failed',
    });

    const storageSessionId = file.storageSessionId ?? args.sessionId;
    if (
      file.transport === 'local' &&
      file.machineId === deps.machineId &&
      !deps.encryptedAttachments
    ) {
      const blobPath = getSessionFileBlobPath({
        workspaceId: deps.workspaceId,
        sessionId: storageSessionId,
        fileId: file.fileId,
      });
      const handle = await fs.promises.open(
        blobPath,
        fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
          throw new ConnectorMediaError('upload_failed', 'Invalid local file blob');
        }
        assertBoundedMediaSize({
          sizeBytes: stat.size,
          maxBytes,
          fileName: file.fileName,
          emptyCode: 'upload_failed',
        });
        const bytes = await handle.readFile();
        assertBoundedMediaSize({
          sizeBytes: bytes.length,
          maxBytes,
          fileName: file.fileName,
          emptyCode: 'upload_failed',
        });
        if (file.sha256) {
          const computed = crypto.createHash('sha256').update(bytes).digest('hex');
          if (computed.toLowerCase() !== file.sha256.toLowerCase()) {
            throw new Error('Local file failed sha256 verification');
          }
        }
        return { bytes, mimeType: file.mimeType, fileName: file.fileName };
      } finally {
        await handle.close();
      }
    }

    if (file.transport === 'local') {
      throw new Error('Local file is unavailable on this machine');
    }

    return await withPrivateTempDir('lody-bot-file-', async (tempDir) => {
      const tempPath = path.join(tempDir, `file-${uuidV4()}`);
      const downloaded = await deps.downloadSessionFileToDisk({
        workspaceId: deps.workspaceId,
        sessionId: storageSessionId,
        fileId: file.fileId,
        expectedSha256: file.sha256,
        encryption: file.encryption,
        destPath: tempPath,
      });
      if (!downloaded.ok) {
        throw new Error(downloaded.message);
      }
      const stat = await fs.promises.stat(tempPath);
      if (!stat.isFile()) {
        throw new ConnectorMediaError('upload_failed', 'Invalid downloaded file');
      }
      assertBoundedMediaSize({
        sizeBytes: stat.size,
        maxBytes,
        fileName: file.fileName,
        emptyCode: 'upload_failed',
      });
      const bytes = await fs.promises.readFile(tempPath);
      assertBoundedMediaSize({
        sizeBytes: bytes.length,
        maxBytes,
        fileName: file.fileName,
        emptyCode: 'upload_failed',
      });
      return { bytes, mimeType: file.mimeType, fileName: file.fileName };
    });
  };

  return {
    async storeInbound(input): Promise<ChannelAttachment> {
      if (input.kind === 'image') {
        assertBoundedMediaSize({
          sizeBytes: input.bytes.length,
          maxBytes: SESSION_IMAGE_MAX_SIZE_BYTES,
          fileName: input.fileName,
          emptyCode: 'download_failed',
        });
        if (deps.encryptedAttachments) {
          const uploaded = await deps.uploadSessionImageFile({
            workspaceId: deps.workspaceId,
            sessionId: input.sessionId,
            file: {
              absolutePath: path.join('/channel-inbound', input.fileName),
              fileName: input.fileName,
              mimeType: input.mimeType,
              sizeBytes: input.bytes.length,
              bytes: input.bytes,
            },
          });
          return {
            kind: 'image',
            payload: {
              imageId: uploaded.imageId,
              mimeType: uploaded.mimeType,
              fileName: uploaded.fileName ?? input.fileName,
              sizeBytes: uploaded.sizeBytes,
              ...(uploaded.encryption ? { encryption: uploaded.encryption } : {}),
              ...(input.width !== undefined ? { width: input.width } : {}),
              ...(input.height !== undefined ? { height: input.height } : {}),
              storageSessionId: input.sessionId,
            },
          };
        }
        const localImageId = uuidV4();
        const stored = await storeLocalSessionImage(
          deps.localImageScope(input.sessionId),
          {
            imageId: localImageId,
            localImageId,
            transport: 'local',
            machineId: deps.machineId,
            storageSessionId: input.sessionId,
            mimeType: input.mimeType,
            fileName: input.fileName,
            ...(input.width !== undefined ? { width: input.width } : {}),
            ...(input.height !== undefined ? { height: input.height } : {}),
          },
          input.bytes
        );
        deps.enqueueLocalImageBackfill(input.sessionId, stored);
        return { kind: 'image', payload: stored };
      }

      assertBoundedMediaSize({
        sizeBytes: input.bytes.length,
        maxBytes: SESSION_FILE_MAX_SIZE_BYTES,
        fileName: input.fileName,
        emptyCode: 'download_failed',
      });
      const sha256 = crypto.createHash('sha256').update(input.bytes).digest('hex');
      const textPreview = isTextPreviewable(
        input.fileName,
        input.mimeType,
        input.bytes.subarray(0, SESSION_FILE_PREVIEW_SNIFF_BYTES)
      );
      return await withPrivateTempDir('lody-ch-in-file-', async (tempDir) => {
        const tempPath = path.join(tempDir, `blob-${uuidV4()}`);
        await fs.promises.writeFile(tempPath, input.bytes, { mode: 0o600 });
        if (deps.encryptedAttachments) {
          const { downloadUrl: _downloadUrl, ...uploaded } = await deps.uploadValidatedSessionFile({
            workspaceId: deps.workspaceId,
            sessionId: input.sessionId,
            file: {
              absolutePath: tempPath,
              fileName: input.fileName,
              mimeType: input.mimeType,
              sizeBytes: input.bytes.length,
              sha256,
              textPreview,
            },
          });
          return {
            kind: 'file',
            payload: { ...uploaded, storageSessionId: input.sessionId },
          };
        }
        const fileId = `file-${uuidV4()}`;
        await copyIntoSessionFileBlobStore({
          workspaceId: deps.workspaceId,
          sessionId: input.sessionId,
          fileId,
          sourcePath: tempPath,
        });
        deps.enqueueSessionFileBackfill(input.sessionId, fileId);
        return {
          kind: 'file',
          payload: {
            type: 'file',
            fileId,
            fileName: input.fileName,
            mimeType: input.mimeType,
            sizeBytes: input.bytes.length,
            sha256,
            textPreview,
            transport: 'local',
            machineId: deps.machineId,
            storageSessionId: input.sessionId,
            uploadedAt: getServerNow(),
          },
        };
      });
    },

    async readOutbound(args) {
      const maxBytes = Math.max(1, args.maxBytes ?? SESSION_FILE_MAX_SIZE_BYTES);
      if (args.attachment.kind === 'file') {
        return await readOutboundFileBytes({
          sessionId: args.sessionId,
          file: args.attachment.payload,
          maxBytes,
        });
      }

      const image = args.attachment.payload;
      assertBoundedMediaSize({
        sizeBytes: image.sizeBytes,
        maxBytes,
        fileName: image.fileName ?? image.imageId,
        emptyCode: 'upload_failed',
      });
      const storageSessionId = image.storageSessionId ?? args.sessionId;
      if (image.localImageId && image.machineId === deps.machineId && !deps.encryptedAttachments) {
        try {
          const local = await readLocalSessionImage(deps.localImageScope(storageSessionId), image);
          assertBoundedMediaSize({
            sizeBytes: local.bytes.length,
            maxBytes,
            fileName: local.image.fileName ?? local.image.imageId,
            emptyCode: 'upload_failed',
          });
          return {
            bytes: local.bytes,
            mimeType: local.image.mimeType,
            fileName: deps.resolveSessionImageAttachmentFileName(
              { type: 'image', ...local.image },
              local.image.mimeType
            ),
          };
        } catch (error) {
          if (image.transport === 'local') throw error;
        }
      }
      if (image.transport === 'local') {
        throw new Error('Local image is unavailable on this machine');
      }
      const downloaded = await deps.fetchSessionImageForPrompt({
        workspaceId: deps.workspaceId,
        sessionId: storageSessionId,
        imageId: image.imageId,
        expectedMimeType: image.mimeType,
        encryption: image.encryption,
      });
      assertBoundedMediaSize({
        sizeBytes: downloaded.bytes.length,
        maxBytes,
        fileName: image.fileName ?? image.imageId,
        emptyCode: 'upload_failed',
      });
      return {
        bytes: downloaded.bytes,
        mimeType: downloaded.mimeType,
        fileName: deps.resolveSessionImageAttachmentFileName(
          { type: 'image', ...image },
          downloaded.mimeType
        ),
      };
    },
  };
}
