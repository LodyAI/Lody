import {
  normalizeSessionInputBlocks,
  type CommentReferencePayload,
  type MessageQueueItem,
  type SessionFilePayload,
  type SessionImagePayload,
  type SessionInputBlock,
  type VisualAnnotationReferencePayload,
  type WorkspaceId,
} from '@lody/shared';
import type { PendingImage } from '@/atoms/chat-landing-draft';
import { reconstructComposerDraftFromAttachmentSpans } from '@/components/mentions/mention-attachment-source';
import type { PersistedMentionRange } from '@/components/mentions/mention-persistence';
import {
  getKeptAttachmentMentionId,
  queuedInputBlocksOf,
} from '@/components/sessions/message-queue/queued-message-edit';
import { rememberDroppedFileLocalPath } from './dropped-local-path';
import type { SessionAttachmentDraft } from './session-attachment-draft';
import type { PendingFile } from './session-composer-drafts';
import { peekSessionImageUrl } from './session-image-cache';
import type { PendingSessionSend } from './session-pending-sends';

export type RestoredPendingSendDraft = {
  text: string;
  mentions: PersistedMentionRange[];
  images: PendingImage[];
  files: PendingFile[];
  commentReferences: CommentReferencePayload[];
  visualAnnotationReferences: VisualAnnotationReferencePayload[];
};

export type RestoredPendingQueueEditDraft = {
  keptBlocks: SessionInputBlock[];
  text: string;
  mentions: PersistedMentionRange[];
  images: PendingImage[];
  files: PendingFile[];
  commentReferences: CommentReferencePayload[];
  visualAnnotationReferences: VisualAnnotationReferencePayload[];
};

const createLocalId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

function attachmentBlockKey(block: SessionInputBlock | undefined): string | null {
  if (!block) return null;
  if (block.type === 'local_attachment') {
    return `local:${JSON.stringify([block.machineId, block.path])}`;
  }
  if (block.type === 'file') return `file:${block.fileId}`;
  if (block.type === 'image') return `image:${block.imageId}`;
  return null;
}

function isImageBlock(
  block: SessionInputBlock
): block is Extract<SessionInputBlock, { type: 'image' | 'local_attachment' }> {
  return block.type === 'image' || (block.type === 'local_attachment' && block.kind === 'image');
}

function isFileBlock(
  block: SessionInputBlock
): block is Extract<SessionInputBlock, { type: 'file' | 'local_attachment' }> {
  return block.type === 'file' || (block.type === 'local_attachment' && block.kind === 'file');
}

function isAttachmentBlock(
  block: SessionInputBlock
): block is Extract<SessionInputBlock, { type: 'image' | 'file' | 'local_attachment' }> {
  return block.type === 'image' || block.type === 'file' || block.type === 'local_attachment';
}

function readSendInputBlocks(send: PendingSessionSend): SessionInputBlock[] {
  const fromConfig = normalizeSessionInputBlocks(
    send.entry.inputConfig?.inputBlocks,
    send.entry.inputConfig?.prompt ?? ''
  );
  if (fromConfig.length > 0) return fromConfig;
  const fromQueue = send.queue
    ? normalizeSessionInputBlocks(
        (send.queue.acpSessionConfig as { inputBlocks?: unknown; prompt?: string } | undefined)
          ?.inputBlocks,
        (send.queue.acpSessionConfig as { prompt?: string } | undefined)?.prompt ??
          (typeof send.queue.task === 'string' ? send.queue.task : '')
      )
    : [];
  if (fromQueue.length > 0) return fromQueue;
  if (!send.entry.items?.length) return [];
  const fromItems = normalizeSessionInputBlocks(send.entry.items, '');
  if (fromItems.length > 0) return fromItems;
  const textFromItems = send.entry.items
    .flatMap((item) => (item.type === 'text' ? [item.text] : []))
    .join('\n')
    .trim();
  return textFromItems ? [{ type: 'text', text: textFromItems }] : [];
}

function fileFromAttachmentDraft(attachment: SessionAttachmentDraft): File {
  const file = new File(attachment.source ? [attachment.source] : [], attachment.name, {
    type: attachment.mimeType,
    lastModified: attachment.lastModified,
  });
  if (attachment.localSourcePath) {
    rememberDroppedFileLocalPath(file, attachment.localSourcePath);
  }
  return file;
}

function toImagePayload(block: Extract<SessionInputBlock, { type: 'image' }>): SessionImagePayload {
  const { type: _type, ...payload } = block;
  return payload;
}

function toFilePayload(block: Extract<SessionInputBlock, { type: 'file' }>): SessionFilePayload {
  return block;
}

function buildRestoredImageFromBlock(
  send: PendingSessionSend,
  block: Extract<SessionInputBlock, { type: 'image' | 'local_attachment' }>,
  draft?: SessionAttachmentDraft
): PendingImage {
  const file = draft?.source
    ? fileFromAttachmentDraft(draft)
    : new File([], block.fileName ?? 'image.png', {
        type: block.mimeType ?? 'image/png',
      });
  let previewUrl = '';
  let ownsPreviewUrl = false;
  if (draft?.source) {
    previewUrl = URL.createObjectURL(file);
    ownsPreviewUrl = true;
  } else if (block.type === 'image') {
    previewUrl =
      peekSessionImageUrl({
        ...block,
        workspaceId: send.workspaceId as WorkspaceId,
        sessionId: send.sessionId,
      }) ?? '';
  }
  if (block.type === 'image') {
    return {
      localId: draft?.id ?? createLocalId(),
      previewUrl,
      ownsPreviewUrl,
      file,
      source: 'restored',
      status: 'uploaded',
      progress: 100,
      uploaded: toImagePayload(block),
    };
  }
  return {
    localId: draft?.id ?? createLocalId(),
    previewUrl,
    ownsPreviewUrl,
    file,
    source: 'restored',
    status: 'uploaded',
    progress: 100,
    localAttachment: block,
  };
}

function buildRestoredFileFromBlock(
  block: Extract<SessionInputBlock, { type: 'file' | 'local_attachment' }>,
  draft?: SessionAttachmentDraft
): PendingFile {
  const file = draft?.source
    ? fileFromAttachmentDraft(draft)
    : new File([], block.fileName ?? 'file', {
        type: block.mimeType ?? 'application/octet-stream',
      });
  if (block.type === 'file') {
    return {
      localId: draft?.id ?? createLocalId(),
      file,
      source: 'restored',
      status: 'uploaded',
      progress: 100,
      uploaded: toFilePayload(block),
    };
  }
  return {
    localId: draft?.id ?? createLocalId(),
    file,
    source: 'restored',
    status: 'uploaded',
    progress: 100,
    localAttachment: block,
  };
}

function buildRestoredImageFromDraft(
  send: PendingSessionSend,
  attachment: SessionAttachmentDraft
): PendingImage | null {
  if (attachment.ready && isImageBlock(attachment.ready)) {
    return buildRestoredImageFromBlock(send, attachment.ready, attachment);
  }
  if (!attachment.source) return null;
  const file = fileFromAttachmentDraft(attachment);
  return {
    localId: attachment.id,
    previewUrl: URL.createObjectURL(file),
    ownsPreviewUrl: true,
    file,
    source: 'restored',
    status: attachment.error ? 'failed' : 'draft',
    progress: 0,
    ...(attachment.error ? { error: attachment.error } : {}),
  };
}

function buildRestoredFileFromDraft(attachment: SessionAttachmentDraft): PendingFile | null {
  if (attachment.ready && isFileBlock(attachment.ready)) {
    return buildRestoredFileFromBlock(attachment.ready, attachment);
  }
  if (!attachment.source) return null;
  const file = fileFromAttachmentDraft(attachment);
  return {
    localId: attachment.id,
    file,
    source: 'restored',
    status: attachment.error ? 'failed' : 'draft',
    progress: 0,
    ...(attachment.error ? { error: attachment.error } : {}),
  };
}

function extractTextAndMentions(
  blocks: readonly SessionInputBlock[],
  attachments: ReadonlyArray<{ id: string; name: string }>,
  restoreInlineAttachments: boolean
): { text: string; mentions: PersistedMentionRange[] } {
  const textBlocks = blocks.filter(
    (block): block is Extract<SessionInputBlock, { type: 'text' }> => block.type === 'text'
  );
  if (textBlocks.length === 0) return { text: '', mentions: [] };
  if (restoreInlineAttachments && textBlocks.length === 1 && attachments.length > 0) {
    const reconstructed = reconstructComposerDraftFromAttachmentSpans({
      text: textBlocks[0]!.text,
      spans: textBlocks[0]!.spans,
      attachments,
    });
    return {
      text: reconstructed.text,
      mentions: reconstructed.attachmentMentions,
    };
  }
  return {
    text: textBlocks
      .map((block) => block.text)
      .join('\n\n')
      .trim(),
    mentions: [],
  };
}

function extractReferences(blocks: readonly SessionInputBlock[]) {
  const commentReferences: CommentReferencePayload[] = [];
  const visualAnnotationReferences: VisualAnnotationReferencePayload[] = [];
  for (const block of blocks) {
    if (block.type === 'comment_reference') {
      const { type: _type, ...reference } = block;
      commentReferences.push(reference);
    } else if (block.type === 'visual_annotation_reference') {
      const { type: _type, ...reference } = block;
      visualAnnotationReferences.push(reference);
    }
  }
  return { commentReferences, visualAnnotationReferences };
}

/**
 * Reconstruct the full composer draft from a failed pending send, preserving
 * text, inline attachment chips, ready and failed images/files, local paths,
 * and comment/annotation references.
 */
export function extractPendingSendComposerDraft(
  send: PendingSessionSend,
  options?: { restoreInlineAttachments?: boolean }
): RestoredPendingSendDraft {
  const blocks = readSendInputBlocks(send);
  const draftByReadyKey = new Map<string, SessionAttachmentDraft>();
  const usedDraftIds = new Set<string>();
  for (const attachment of send.attachments) {
    const key = attachmentBlockKey(attachment.ready);
    if (key && !draftByReadyKey.has(key)) {
      draftByReadyKey.set(key, attachment);
    }
  }

  const images: PendingImage[] = [];
  const files: PendingFile[] = [];

  for (const block of blocks) {
    if (!isImageBlock(block)) continue;
    const key = attachmentBlockKey(block);
    const matched = key ? draftByReadyKey.get(key) : undefined;
    if (matched) usedDraftIds.add(matched.id);
    images.push(buildRestoredImageFromBlock(send, block, matched));
  }
  for (const attachment of send.attachments) {
    if (attachment.kind !== 'image' || usedDraftIds.has(attachment.id)) continue;
    usedDraftIds.add(attachment.id);
    const restored = buildRestoredImageFromDraft(send, attachment);
    if (restored) images.push(restored);
  }

  for (const block of blocks) {
    if (!isFileBlock(block)) continue;
    const key = attachmentBlockKey(block);
    const matched = key ? draftByReadyKey.get(key) : undefined;
    if (matched) usedDraftIds.add(matched.id);
    files.push(buildRestoredFileFromBlock(block, matched));
  }
  for (const attachment of send.attachments) {
    if (attachment.kind !== 'file' || usedDraftIds.has(attachment.id)) continue;
    usedDraftIds.add(attachment.id);
    const restored = buildRestoredFileFromDraft(attachment);
    if (restored) files.push(restored);
  }

  const attachmentOrder = [
    ...images.map((image, index) => ({
      id: image.localId,
      name: image.file.name || `image-${index + 1}.png`,
    })),
    ...files.map((file, index) => ({
      id: file.localId,
      name: file.file.name || `file-${index + 1}`,
    })),
  ];
  const { text, mentions } = extractTextAndMentions(
    blocks,
    attachmentOrder,
    Boolean(options?.restoreInlineAttachments)
  );
  const { commentReferences, visualAnnotationReferences } = extractReferences(blocks);

  return {
    text,
    mentions,
    images,
    files,
    commentReferences,
    visualAnnotationReferences,
  };
}

/**
 * Reconstruct a failed queued-message edit back into queue-edit state so the
 * original row's surviving non-text blocks stay as `keptBlocks` while newly
 * added attachments return to the composer strip.
 */
export function extractPendingQueueEditDraft(
  item: MessageQueueItem,
  send: PendingSessionSend,
  options?: { restoreInlineAttachments?: boolean }
): RestoredPendingQueueEditDraft {
  const blocks = readSendInputBlocks(send);
  const originalNonText = queuedInputBlocksOf(item).filter((block) => block.type !== 'text');
  const originalSerialized = new Map<string, number>();
  for (const block of originalNonText) {
    const serialized = JSON.stringify(block);
    originalSerialized.set(serialized, (originalSerialized.get(serialized) ?? 0) + 1);
  }

  const keptBlocks: SessionInputBlock[] = [];
  const addedBlocks: SessionInputBlock[] = [];
  for (const block of blocks) {
    if (block.type === 'text') continue;
    const serialized = JSON.stringify(block);
    const remaining = originalSerialized.get(serialized) ?? 0;
    if (remaining > 0) {
      originalSerialized.set(serialized, remaining - 1);
      keptBlocks.push(block);
    } else {
      addedBlocks.push(block);
    }
  }

  const draftByReadyKey = new Map<string, SessionAttachmentDraft>();
  const usedDraftIds = new Set<string>();
  for (const attachment of send.attachments) {
    const key = attachmentBlockKey(attachment.ready);
    if (key && !draftByReadyKey.has(key)) {
      draftByReadyKey.set(key, attachment);
    }
  }

  const images: PendingImage[] = [];
  const files: PendingFile[] = [];

  for (const block of addedBlocks) {
    if (!isImageBlock(block)) continue;
    const key = attachmentBlockKey(block);
    const matched = key ? draftByReadyKey.get(key) : undefined;
    if (matched) usedDraftIds.add(matched.id);
    images.push(buildRestoredImageFromBlock(send, block, matched));
  }
  for (const attachment of send.attachments) {
    if (attachment.kind !== 'image' || usedDraftIds.has(attachment.id)) continue;
    usedDraftIds.add(attachment.id);
    const restored = buildRestoredImageFromDraft(send, attachment);
    if (restored) images.push(restored);
  }

  for (const block of addedBlocks) {
    if (!isFileBlock(block)) continue;
    const key = attachmentBlockKey(block);
    const matched = key ? draftByReadyKey.get(key) : undefined;
    if (matched) usedDraftIds.add(matched.id);
    files.push(buildRestoredFileFromBlock(block, matched));
  }
  for (const attachment of send.attachments) {
    if (attachment.kind !== 'file' || usedDraftIds.has(attachment.id)) continue;
    usedDraftIds.add(attachment.id);
    const restored = buildRestoredFileFromDraft(attachment);
    if (restored) files.push(restored);
  }

  const keptAttachmentItems = keptBlocks.filter(isAttachmentBlock).map((block, index) => ({
    id: getKeptAttachmentMentionId(block),
    name: block.fileName ?? `image-${index + 1}.png`,
  }));
  const attachmentOrder = [
    ...keptAttachmentItems,
    ...images.map((image, index) => ({
      id: image.localId,
      name: image.file.name || `image-${index + 1}.png`,
    })),
    ...files.map((file, index) => ({
      id: file.localId,
      name: file.file.name || `file-${index + 1}`,
    })),
  ];
  const { text, mentions } = extractTextAndMentions(
    blocks,
    attachmentOrder,
    Boolean(options?.restoreInlineAttachments)
  );
  const { commentReferences, visualAnnotationReferences } = extractReferences(addedBlocks);

  return {
    keptBlocks,
    text,
    mentions,
    images,
    files,
    commentReferences,
    visualAnnotationReferences,
  };
}

export function revokeRestoredDraftPreviews(draft: Pick<RestoredPendingSendDraft, 'images'>): void {
  for (const image of draft.images) {
    if (image.ownsPreviewUrl !== false && image.previewUrl) {
      URL.revokeObjectURL(image.previewUrl);
    }
  }
}

export function mergeRestoredTextAndMentions({
  restoredText,
  restoredMentions,
  existingText,
  existingMentions,
}: {
  restoredText: string;
  restoredMentions: readonly PersistedMentionRange[];
  existingText: string;
  existingMentions: readonly PersistedMentionRange[];
}): { text: string; mentions: PersistedMentionRange[] } {
  const hasRestored = restoredText.length > 0;
  const hasExisting = existingText.length > 0;
  if (!hasExisting) {
    return { text: restoredText, mentions: [...restoredMentions] };
  }
  if (!hasRestored) {
    return { text: existingText, mentions: [...existingMentions] };
  }
  const separator = '\n\n';
  const offset = restoredText.length + separator.length;
  return {
    text: `${restoredText}${separator}${existingText}`,
    mentions: [
      ...restoredMentions,
      ...existingMentions.map((range) => ({
        ...range,
        start: range.start + offset,
        end: range.end + offset,
      })),
    ],
  };
}
