import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildSessionFileApiUrl,
  buildSessionImageApiUrl,
  getSessionFileDownloadApiPath,
  getSessionImageDownloadApiPath,
  toBotCollabAttachment,
  type BotCollabAttachment,
  type BotCollabFileAttachment,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import type { SessionAttachmentTransfer } from '@/lib/session-attachment-transfer';

const READABLE_CHECK_TIMEOUT_MS = 15_000;

/** Relay-store access a collaboration request needs on the Bot's host. */
export interface BotCollabAttachmentPort {
  /** Whether this machine can open the attachment now, without downloading it. */
  isReadable(attachment: BotCollabAttachment): Promise<boolean>;
  uploadText(args: {
    readonly sessionId: SessionId;
    readonly fileName: string;
    readonly text: string;
  }): Promise<BotCollabFileAttachment>;
}

export function createBotCollabAttachmentPort(options: {
  readonly workspaceId: WorkspaceId;
  readonly serverBaseUrl: string;
  /** Read per call: the daemon replaces its credential while running. */
  readonly token: () => string;
  readonly transfer: () => SessionAttachmentTransfer;
}): BotCollabAttachmentPort {
  const { workspaceId, serverBaseUrl, token, transfer } = options;
  return {
    async isReadable(attachment) {
      const { storageSessionId } = attachment;
      const url =
        attachment.type === 'image'
          ? buildSessionImageApiUrl(
              serverBaseUrl,
              getSessionImageDownloadApiPath(workspaceId, storageSessionId, attachment.imageId)
            )
          : buildSessionFileApiUrl(
              serverBaseUrl,
              getSessionFileDownloadApiPath(workspaceId, storageSessionId, attachment.fileId)
            );
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token()}` },
        signal: AbortSignal.timeout(READABLE_CHECK_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => undefined);
      return response.ok;
    },
    async uploadText({ sessionId, fileName, text }) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-collab-'));
      try {
        const filePath = path.join(dir, fileName);
        await fs.writeFile(filePath, text, { mode: 0o600 });
        const owner = transfer();
        const file = await owner.validateSessionFileUploadPath(filePath);
        const uploaded = await owner.uploadValidatedSessionFile({ workspaceId, sessionId, file });
        const shared = toBotCollabAttachment(uploaded, sessionId);
        if (shared?.type !== 'file') throw new Error('Uploaded text cannot be shared');
        return shared;
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  };
}
