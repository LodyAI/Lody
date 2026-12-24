import crypto from 'crypto';

import {
  omittedToolImageContent,
  readToolImageMimeType,
  inspectSessionImageBytes,
  SESSION_IMAGE_CANONICAL_EXTENSION_BY_MIME,
  SESSION_IMAGE_MAX_SIZE_BYTES,
  toolImageReferenceContent,
  type AcpSessionNotification,
  type AllowedSessionImageMimeType,
  type SessionImagePayload,
} from '@lody/shared';

import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';

export type ToolImageBytes = {
  bytes: Buffer;
  /** Hex SHA-256 of `bytes`; the same image in one session is saved once. */
  sha256: string;
  mimeType: AllowedSessionImageMimeType;
  fileName: string;
};

export type SaveToolImage = (image: ToolImageBytes) => Promise<SessionImagePayload>;

type ToolContentBlock = { type: string; content?: unknown };

const isImagePayload = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') return false;
  const { type, resource } = value as { type?: unknown; resource?: unknown };
  if (type === 'image') return true;
  if (type !== 'resource' || !resource || typeof resource !== 'object') return false;
  if (!('blob' in resource)) return false;
  return readToolImageMimeType(value).startsWith('image/');
};

const imageBase64 = (value: unknown): string => {
  const { data, resource } = value as { data?: unknown; resource?: { blob?: unknown } };
  const raw = typeof data === 'string' ? data : resource?.blob;
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  const comma = trimmed.startsWith('data:') ? trimmed.indexOf(',') : -1;
  return (comma >= 0 ? trimmed.slice(comma + 1) : trimmed).replace(/\s/g, '');
};

const readImageBytes = (value: unknown): ToolImageBytes | undefined => {
  const bytes = Buffer.from(imageBase64(value), 'base64');
  if (bytes.byteLength <= 0 || bytes.byteLength > SESSION_IMAGE_MAX_SIZE_BYTES) return undefined;
  const inspection = inspectSessionImageBytes(bytes);
  if (inspection.kind === 'non-image' || inspection.kind === 'unsupported-image') return undefined;
  const mimeType =
    inspection.kind === 'allowed'
      ? inspection.mimeType
      : readToolImageMimeType(value) in SESSION_IMAGE_CANONICAL_EXTENSION_BY_MIME
        ? (readToolImageMimeType(value) as AllowedSessionImageMimeType)
        : undefined;
  if (!mimeType) return undefined;
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return {
    bytes,
    sha256,
    mimeType,
    fileName: `tool-image-${sha256.slice(0, 12)}.${SESSION_IMAGE_CANONICAL_EXTENSION_BY_MIME[mimeType]}`,
  };
};

/** Read and edit tool content never reaches history, so their images are not saved. */
const keepsToolContent = (update: { kind?: unknown }) =>
  update.kind !== 'read' && update.kind !== 'edit';

const toolUpdateWithImages = (
  update: unknown
): { kind?: unknown; content: ToolContentBlock[] } | undefined => {
  if (!update || typeof update !== 'object') return undefined;
  const candidate = update as { sessionUpdate?: unknown; content?: unknown };
  if (candidate.sessionUpdate !== 'tool_call' && candidate.sessionUpdate !== 'tool_call_update')
    return undefined;
  if (!Array.isArray(candidate.content)) return undefined;
  const content = candidate.content as ToolContentBlock[];
  return content.some((block) => block?.type === 'content' && isImagePayload(block.content))
    ? (candidate as { kind?: unknown; content: ToolContentBlock[] })
    : undefined;
};

const materializeContent = async (
  update: { kind?: unknown; content: ToolContentBlock[] },
  save: SaveToolImage,
  onError: (error: unknown) => void
): Promise<ToolContentBlock[]> =>
  await Promise.all(
    update.content.map(async (block) => {
      if (block?.type !== 'content' || !isImagePayload(block.content)) return block;
      const marker = {
        ...block,
        content: omittedToolImageContent(readToolImageMimeType(block.content)),
      };
      const image = keepsToolContent(update) ? readImageBytes(block.content) : undefined;
      if (!image) return marker;
      try {
        return { ...block, content: toolImageReferenceContent(await save(image)) };
      } catch (error) {
        onError(error);
        return marker;
      }
    })
  );

/**
 * Replaces every image a tool returned with the session image it was saved as,
 * or with a visible "not saved" marker. The result carries no image bytes, so a
 * retried history write never saves the same image again. Images the agent
 * labelled itself are replaced too: only this daemon issues image references.
 */
export const materializeToolImages = async (
  notification: AcpSessionNotification,
  options: { save: SaveToolImage; logger: Pick<Logger, 'warn'> }
): Promise<AcpSessionNotification> => {
  const onError = (error: unknown) =>
    options.logger.warn(
      `[${notification.sessionId}] Failed to save tool image: ${formatErrorMessage(error)}`
    );
  const root = toolUpdateWithImages(notification.update);
  if (root) {
    const content = await materializeContent(root, options.save, onError);
    return { ...notification, update: { ...root, content } as typeof notification.update };
  }
  const update = notification.update;
  if (update.sessionUpdate !== 'subagent_event' || update.event.type !== 'output')
    return notification;
  const child = toolUpdateWithImages(update.event.update);
  if (!child) return notification;
  const content = await materializeContent(child, options.save, onError);
  return {
    ...notification,
    update: { ...update, event: { ...update.event, update: { ...child, content } } },
  } as AcpSessionNotification;
};
