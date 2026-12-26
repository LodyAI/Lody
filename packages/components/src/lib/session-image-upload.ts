import { authorizePlaintextAttachmentUpload } from './attachment-workspace-access';
import { uploadProtectedAttachment } from './encrypted-session-attachment';
import type { CanonicalSessionImageFile } from './session-image-compression';
import { requireWorkspaceFeature } from '@/lib/workspace-feature';
import { type WorkspaceStreamsMode } from '@lody/shared/workspace-streams-content';
import {
  buildSessionImageApiUrl,
  getSessionImageDownloadApiPath,
  getSessionImageDraftMaxBytes,
  getSessionImageThumbnailApiPath,
  getSessionImageUploadApiPath,
  parseAllowedSessionImageMimeType,
  SESSION_IMAGE_ALLOWED_EXTENSIONS,
  SESSION_IMAGE_MAX_SIZE_BYTES,
  SessionInputBlockSchema,
  type SessionImageThumbnailOptions,
  type SessionId,
  type SessionImagePayload,
  type WorkspaceId,
} from '@lody/shared';
import { API_BASE_URL } from '@/lib';
import { postMultipartWithProgress } from '@/lib/multipart-upload';

const allowedExtensionSet = new Set<string>(SESSION_IMAGE_ALLOWED_EXTENSIONS);

export const getFileExtension = (fileName: string): string => {
  const trimmed = fileName.trim().toLowerCase();
  const dotIndex = trimmed.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === trimmed.length - 1) {
    return '';
  }
  return trimmed.slice(dotIndex + 1);
};

const validateSessionImageWithLimit = (file: File, maxBytes: number): string | null => {
  const extension = getFileExtension(file.name);
  if (extension && !allowedExtensionSet.has(extension)) {
    return `Unsupported file extension: ${file.name}`;
  }

  if (!parseAllowedSessionImageMimeType(file.type)) {
    return `Unsupported image type: ${file.type.trim().toLowerCase() || 'unknown'}`;
  }

  if (file.size <= 0) {
    return 'Image is empty';
  }

  if (file.size > maxBytes) {
    return `Image must be <= ${Math.floor(maxBytes / (1024 * 1024))}MB`;
  }

  return null;
};

export const validateSessionImageFile = (file: File): string | null =>
  validateSessionImageWithLimit(file, SESSION_IMAGE_MAX_SIZE_BYTES);

/**
 * Draft-intake validation for composer image attachments: defers the per-MIME
 * intake ceiling to `getSessionImageDraftMaxBytes` so compressible photos up to
 * 50 MiB enter image drafts while oversized PNG/WebP/GIF stay gated at 5 MiB.
 * Intentionally synchronous over declared MIME/extension; magic-byte sniffing
 * runs asynchronously at send time inside `compressSessionImage`.
 */
export const validateSessionImageDraftFile = (file: File): string | null =>
  validateSessionImageWithLimit(file, getSessionImageDraftMaxBytes(file.type));

const buildSessionImageUploadUrl = (workspaceId: WorkspaceId): string =>
  buildSessionImageApiUrl(API_BASE_URL, getSessionImageUploadApiPath(workspaceId));

export const buildSessionImageDownloadUrl = (
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  imageId: string
): string => {
  return buildSessionImageApiUrl(
    API_BASE_URL,
    getSessionImageDownloadApiPath(workspaceId, sessionId, imageId)
  );
};

export const buildSessionImageThumbnailUrl = (
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  imageId: string,
  options: SessionImageThumbnailOptions
): string => {
  return buildSessionImageApiUrl(
    API_BASE_URL,
    getSessionImageThumbnailApiPath(workspaceId, sessionId, imageId, options)
  );
};

type UploadSessionImageArgs = {
  accountId?: string;
  content: WorkspaceStreamsMode;
  attachmentToken?: () => Promise<string>;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  token: string | null;
  file: CanonicalSessionImageFile;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
};

export const uploadSessionImage = async ({
  accountId,
  content,
  attachmentToken,
  workspaceId,
  sessionId,
  token,
  file,
  onProgress,
  signal,
}: UploadSessionImageArgs): Promise<SessionImagePayload> => {
  requireWorkspaceFeature(content, 'attachments');
  const validationError = validateSessionImageFile(file);
  if (validationError) {
    throw new Error(validationError);
  }

  if (content.mode === 'protected') {
    const { encryption } = await uploadProtectedAttachment({
      workspaceId,
      sessionId,
      file,
      kind: 'image',
      attachmentToken,
      signal,
      onProgress,
    });
    const imageId = encryption.parts[0];
    if (!imageId) throw new Error('Invalid encrypted attachment receipt');
    return {
      imageId,
      mimeType: file.type,
      fileName: file.name,
      sizeBytes: file.size,
      encryption,
    };
  }
  // Must execute synchronously before the first await so loading/uncertain
  // sessions initiate refresh immediately upon upload invocation.
  await authorizePlaintextAttachmentUpload(workspaceId, signal, accountId);
  if (!token) throw new Error('Image transfer requires authentication');
  const formData = new FormData();
  formData.set('sessionId', sessionId);
  formData.set('file', file, file.name);

  const responseBody = await postMultipartWithProgress({
    url: buildSessionImageUploadUrl(workspaceId),
    token,
    formData,
    onProgress,
    errorLabel: 'Image upload',
    signal,
  });

  const imageValue =
    responseBody && typeof responseBody === 'object' && 'image' in responseBody
      ? (responseBody as { image?: unknown }).image
      : undefined;

  const parsed = SessionInputBlockSchema.safeParse(imageValue);
  if (!parsed.success || parsed.data.type !== 'image') {
    throw new Error('Invalid upload payload');
  }

  return {
    imageId: parsed.data.imageId,
    mimeType: parsed.data.mimeType,
    fileName: parsed.data.fileName,
    sizeBytes: parsed.data.sizeBytes,
    width: parsed.data.width,
    height: parsed.data.height,
  };
};
