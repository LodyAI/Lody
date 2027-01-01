import { getDroppedFileLocalPath } from './dropped-local-path';
import {
  buildHumanMessageAuthor,
  buildPendingUserHistoryEntry,
  inputBlocksToHistoryItems,
  normalizeSessionInputBlocks,
  SESSION_FILE_MAX_COUNT,
  SESSION_IMAGE_MAX_COUNT,
  type SessionInputBlock,
} from '@lody/shared';
import { splitImageAndFileAttachments } from './file-drop';
import { validateSessionFile } from './session-file-upload';
import { validateSessionImageFile } from './session-image-upload';
import type { PendingFile, PendingImage } from '../atoms/chat-landing-draft';

/** Local recovery data only. Never part of a daemon or cloud request. */
export type SessionAttachmentDraft = {
  id: string;
  kind: 'image' | 'file';
  /** Released only when a durable ready receipt replaces every source. */
  source?: Blob;
  localSourcePath?: string;
  localImageId?: string;
  name: string;
  mimeType: string;
  lastModified: number;
  ready?: SessionInputBlock;
  error?: string;
  progress?: number;
};

/**
 * Turns picked, pasted or dropped files into drafts, images first. Files that fail
 * validation come back in `invalid`; `overLimit` means some did not fit beside `existing`.
 */
export function createAttachmentDrafts(
  files: readonly File[],
  existing: readonly { readonly kind: 'image' | 'file' }[]
): { drafts: SessionAttachmentDraft[]; invalid: File[]; overLimit: boolean } {
  const { images, attachments } = splitImageAndFileAttachments([...files]);
  const drafts: SessionAttachmentDraft[] = [];
  const invalid: File[] = [];
  let overLimit = false;
  const take = (
    candidates: readonly File[],
    kind: 'image' | 'file',
    max: number,
    validate: (file: File) => unknown
  ) => {
    let count = existing.filter((item) => item.kind === kind).length;
    for (const file of candidates) {
      if (validate(file)) {
        invalid.push(file);
      } else if (count >= max) {
        overLimit = true;
      } else {
        count += 1;
        drafts.push({
          id: crypto.randomUUID(),
          kind,
          source: file,
          localSourcePath: getDroppedFileLocalPath(file) ?? undefined,
          name: file.name,
          mimeType: file.type,
          lastModified: file.lastModified,
        });
      }
    }
  };
  take(images, 'image', SESSION_IMAGE_MAX_COUNT, validateSessionImageFile);
  take(attachments, 'file', SESSION_FILE_MAX_COUNT, validateSessionFile);
  return { drafts, invalid, overLimit };
}

export function snapshotAttachmentDrafts(
  images: readonly PendingImage[],
  files: readonly PendingFile[]
): SessionAttachmentDraft[] {
  const hasUnprepared =
    images.some((item) => !item.uploaded && !item.localAttachment) ||
    files.some((item) => !item.uploaded && !item.localAttachment);
  if (!hasUnprepared) return [];
  return [
    ...images.map((item) => {
      const ready: SessionInputBlock | undefined = item.uploaded
        ? { type: 'image', ...item.uploaded }
        : item.localAttachment;
      return ready
        ? {
            id: item.localId,
            kind: 'image' as const,
            ...(item.file.size > 0 ? { source: item.file.slice() } : {}),
            name: item.file.name,
            mimeType: item.file.type,
            lastModified: item.file.lastModified,
            ready,
            progress: 100,
          }
        : { ...source(item.file, item.localId), kind: 'image' as const };
    }),
    ...files.map((item) => {
      const ready: SessionInputBlock | undefined = item.uploaded
        ? {
            type: 'file',
            fileId: item.uploaded.fileId,
            fileName: item.uploaded.fileName,
            mimeType: item.uploaded.mimeType,
            sizeBytes: item.uploaded.sizeBytes,
            sha256: item.uploaded.sha256,
            textPreview: item.uploaded.textPreview,
            transport: item.uploaded.transport,
            ...(item.uploaded.machineId === undefined
              ? {}
              : { machineId: item.uploaded.machineId }),
            uploadedAt: item.uploaded.uploadedAt,
          }
        : item.localAttachment;
      return ready
        ? {
            id: item.localId,
            kind: 'file' as const,
            ...(item.file.size > 0 ? { source: item.file.slice() } : {}),
            name: item.file.name,
            mimeType: item.file.type,
            lastModified: item.file.lastModified,
            ready,
            progress: 100,
          }
        : { ...source(item.file, item.localId), kind: 'file' as const };
    }),
  ];
}
function source(file: File, id: string) {
  return {
    id,
    source: file.slice(),
    localSourcePath: getDroppedFileLocalPath(file) ?? undefined,
    name: file.name,
    mimeType: file.type,
    lastModified: file.lastModified,
  };
}

/**
 * The signed-in user's display name for an input they author. Another member's
 * input (a promoted queue row they wrote) never takes this user's name.
 */
export function ownDisplayName(
  currentUser: { id: string; name: string } | null | undefined,
  userId: string | null | undefined
): string | undefined {
  return currentUser && userId && currentUser.id === userId.trim() ? currentUser.name : undefined;
}

/** An attachment-only draft has no wire items until preparation succeeds. */
export function buildDraftUserHistoryEntry(
  args: Parameters<typeof buildPendingUserHistoryEntry>[0],
  attachments?: readonly SessionAttachmentDraft[]
) {
  const existing = buildPendingUserHistoryEntry(args);
  if (existing || !attachments?.length || !args.userId?.trim()) return existing;
  const threadRoots = args.inputConfig?.replyTo?.threadRootId?.trim();
  return {
    userId: args.userId.trim(),
    role: 'user' as const,
    author: buildHumanMessageAuthor(args.userId.trim(), args.userName),
    items: inputBlocksToHistoryItems([]),
    timestamp: args.timestamp,
    status: args.status ?? ('pending' as const),
    inputConfig: args.inputConfig,
    ...(threadRoots ? { threadRoots } : {}),
    read: false,
    fileDiff: [],
    finished: true,
  };
}

export function preparedDraftInput(
  inputConfig: unknown,
  attachments: readonly SessionAttachmentDraft[]
) {
  const config = inputConfig as { inputBlocks?: unknown; prompt?: string };
  if (attachments.some((item) => !item.ready))
    throw new Error('Every attachment must finish before submission');
  const ready = attachments.map((item) => item.ready!);
  const key = (block: SessionInputBlock) =>
    block.type === 'local_attachment'
      ? `local:${JSON.stringify([block.machineId, block.path])}`
      : block.type === 'file'
        ? `file:${block.fileId}`
        : block.type === 'image'
          ? `image:${block.imageId}`
          : null;
  const ids = new Set(ready.map(key));
  const original = normalizeSessionInputBlocks(config.inputBlocks, config.prompt ?? '').filter(
    (block) => !key(block) || !ids.has(key(block))
  );
  const originalNonText = original.filter((block) => block.type !== 'text');
  const originalText = original.filter((block) => block.type === 'text');
  return [...originalNonText, ...ready, ...originalText];
}
