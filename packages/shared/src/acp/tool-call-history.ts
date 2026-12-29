import type { MessageContent, SessionImagePayload } from '../ai';
import { SessionImagePayloadSchema } from '../message-schemas';

type ToolCallMessage = Extract<MessageContent, { type: 'tool_call' }>;
type ToolCallContent = NonNullable<ToolCallMessage['content']>;
type ToolCallKind = ToolCallMessage['kind'] | null | undefined;
type ToolCallLocations = NonNullable<ToolCallMessage['locations']>;

/**
 * Durable UTF-8 byte ceiling for individual text/diff/plan payloads persisted in
 * session history. Chosen generously above normal readable tool outputs (e.g.
 * ~130 KB diffs/plans) while preventing multi-megabyte tool dumps from bloating
 * the session CRDT.
 */
export const MAX_STORED_TOOL_TEXT_BYTES = 256 * 1024;

/**
 * Audio payloads are binary media data, not readable text. Small inline test
 * fixtures pass untouched; real multi-KB/MB base64 blobs are cleared on write.
 */
export const MAX_STORED_AUDIO_DATA_BYTES = 16 * 1024;

const INLINE_BASE64_DATA_URI_PATTERN =
  /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.=+-]+)*;base64,[A-Za-z0-9+/=\r\n]{1024,}/gi;

export const utf8Head = (value: string, maxBytes: number): { end: number; bytes: number } => {
  let end = 0;
  let bytes = 0;
  while (end < value.length) {
    const unit = value.charCodeAt(end);
    const isPair =
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      end + 1 < value.length &&
      (value.charCodeAt(end + 1) & 0xfc00) === 0xdc00;
    const width = unit < 0x80 ? 1 : unit < 0x800 ? 2 : isPair ? 4 : 3;
    if (bytes + width > maxBytes) break;
    bytes += width;
    end += isPair ? 2 : 1;
  }
  return { end, bytes };
};

export const utf8Tail = (value: string, maxBytes: number): { start: number; bytes: number } => {
  let start = value.length;
  let bytes = 0;
  while (start > 0) {
    const prev = value.charCodeAt(start - 1);
    const beforePrev = start >= 2 ? value.charCodeAt(start - 2) : 0;
    const isPair = prev >= 0xdc00 && prev <= 0xdfff && beforePrev >= 0xd800 && beforePrev <= 0xdbff;
    const width = isPair ? 4 : prev < 0x80 ? 1 : prev < 0x800 ? 2 : 3;
    if (bytes + width > maxBytes) break;
    bytes += width;
    start -= isPair ? 2 : 1;
  }
  return { start, bytes };
};

export const utf8ByteLength = (value: string): number =>
  utf8Head(value, Number.MAX_SAFE_INTEGER).bytes;

export const exceedsUtf8Bytes = (value: string, maxBytes: number): boolean =>
  utf8Head(value, maxBytes).end < value.length;

/** Keep a valid UTF-8 tail within `maxBytes` without splitting surrogate pairs or encoding huge strings. */
export const truncateUtf8Tail = (
  value: string,
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } => {
  if (!exceedsUtf8Bytes(value, maxBytes)) {
    return { text: value, truncated: false };
  }
  const { start } = utf8Tail(value, maxBytes);
  return { text: value.slice(start), truncated: true };
};

const COMMAND_PREVIEW_BYTES = 128;

// Terminal blocks and exit statuses are open to provider-specific fields.
const hasExtraFields = (block: object, known: readonly string[]): boolean =>
  Object.keys(block).some((key) => !known.includes(key));

/** Display only. Long environment setup often hides the actual command. */
const commandPreview = (command: string): string => {
  const body = command.replace(/^(?:export [A-Za-z_]\w*=[^;&\n]*(?:;|&&|\n)\s*)+/, '');
  const line = (body && body !== command ? `… ${body}` : command).replace(/[\r\n]+/g, ' ');
  if (!exceedsUtf8Bytes(line, COMMAND_PREVIEW_BYTES)) return line;
  const marker = ' … ';
  const head = utf8Head(line, 80);
  const tail = utf8Tail(line, COMMAND_PREVIEW_BYTES - head.bytes - utf8ByteLength(marker));
  return line.slice(0, head.end) + marker + line.slice(tail.start);
};

/**
 * Only ordinary, confirmed successes can lose their terminal detail. Run after
 * sparse patches have been merged, before inserting any output into the oplog.
 */
export function compactSuccessfulCommand(
  tool: ToolCallMessage,
  previous?: ToolCallMessage
): ToolCallMessage {
  if (
    tool.toolName !== 'exec_command' ||
    tool.kind !== 'execute' ||
    tool.status !== 'completed' ||
    !tool.title ||
    tool.permissionRequest ||
    tool._meta ||
    tool.activityKind ||
    tool.rawInput ||
    tool.rawOutput ||
    tool.locations?.length ||
    !tool.content?.length ||
    tool.content.length > 2 ||
    // Never prune diagnostics or previously stored detail on a replay.
    previous?.status === 'failed' ||
    (previous?.status === 'completed' && previous.content?.length)
  )
    return tool;

  const command = tool.content.find((block) => block.type === 'terminal_command');
  const result = tool.content.find((block) => block.type === 'terminal_output');
  if (
    command &&
    (command.args?.length ||
      hasExtraFields(command, ['type', 'command', 'args', 'cwd', 'truncated']))
  )
    return tool;
  if (
    result &&
    (result.exitStatus?.exitCode !== 0 ||
      result.exitStatus.signal ||
      hasExtraFields(result.exitStatus, ['exitCode', 'signal']) ||
      hasExtraFields(result, ['type', 'output', 'stream', 'truncated', 'exitStatus']))
  )
    return tool;

  // A fresh success needs both blocks. An adapter can replay either half
  // separately, including a start after the completed preview was synced.
  const title = command ? commandPreview(command.command) : tool.title;
  const retry =
    previous?.status === 'completed' &&
    previous.title === title &&
    previous.kind === tool.kind &&
    previous.toolName === tool.toolName;
  const repeatedBlock = retry && tool.content.length === 1 && (command || result);
  if (!(command && result) && !repeatedBlock) return tool;
  if (tool.title !== command?.command && !(retry && tool.title === title)) return tool;
  return { ...tool, title, content: undefined };
}

/**
 * Merge snapshot-style terminal output updates by bounded suffix/prefix overlap.
 * `maxWindow` caps overlap scanning so large terminal buffers never incur O(N^2) slicing.
 */
export const mergeTerminalOutputSnapshot = (
  current: string,
  incoming: string,
  options?: {
    readonly maxWindow?: number;
    readonly minOverlap?: number;
    readonly shouldDedupeSuffix?: (text: string) => boolean;
  }
): string => {
  if (!incoming) return current;
  if (!current) return incoming;
  if (incoming.startsWith(current)) return current + incoming.slice(current.length);
  if (incoming === current) return current;
  if ((options?.shouldDedupeSuffix?.(incoming) ?? true) && current.endsWith(incoming)) {
    return current;
  }

  const maxWindow = options?.maxWindow ?? 4096;
  const minOverlap = options?.minOverlap ?? 1;
  const maxOverlap = Math.min(current.length, incoming.length, maxWindow);
  for (let overlap = maxOverlap; overlap >= minOverlap; overlap -= 1) {
    if (current.slice(-overlap) === incoming.slice(0, overlap)) {
      return current + incoming.slice(overlap);
    }
  }
  return incoming;
};

/** Replace large embedded base64 data URIs inside text payloads without touching small examples. */
export const scrubInlineBase64DataUris = (value: string): string => {
  if (!value.includes('data:') || !value.includes(';base64,')) return value;
  return value.replace(INLINE_BASE64_DATA_URI_PATTERN, '[omitted base64 data]');
};

/**
 * Scrub large inline base64 data URIs and keep head+tail UTF-8 slices within
 * `maxBytes` without splitting Unicode surrogate pairs or scanning huge strings twice.
 */
export const truncateToolTextForHistory = (
  value: string,
  maxBytes: number = MAX_STORED_TOOL_TEXT_BYTES
): string => {
  const scrubbed = scrubInlineBase64DataUris(value);
  if (!exceedsUtf8Bytes(scrubbed, maxBytes)) return scrubbed;

  const formatMarker = (omittedChars: number) => `\n…[truncated ${omittedChars} chars]…\n`;
  const worstMarkerBytes = utf8ByteLength(formatMarker(scrubbed.length));
  const remainingBudget = maxBytes - worstMarkerBytes;
  if (remainingBudget <= 0) {
    return scrubbed.slice(0, utf8Head(scrubbed, maxBytes).end);
  }

  const headBudget = Math.floor(remainingBudget / 2);
  const tailBudget = remainingBudget - headBudget;
  const head = utf8Head(scrubbed, headBudget);
  const tail = utf8Tail(scrubbed, tailBudget);
  if (head.end >= tail.start) return scrubbed;
  const omittedChars = tail.start - head.end;
  return `${scrubbed.slice(0, head.end)}${formatMarker(omittedChars)}${scrubbed.slice(tail.start)}`;
};

/**
 * Session history is persisted in a Loro CRDT document.
 *
 * Tool calls are the biggest contributor to document size because providers often include:
 * - full file contents on reads
 * - full old/new text on edits
 * - snapshot-style terminal output repeated on every incremental update
 *
 * This module centralizes the "what is safe to store" policy so we can:
 * - keep history useful for follow-along (titles, status, commands, paths)
 * - avoid persisting large / redundant payloads across trust boundaries
 */

export const deriveLocationsFromToolCallContent = (
  content: unknown
): ToolCallLocations | undefined => {
  if (!Array.isArray(content)) return undefined;
  const paths = new Set<string>();
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (!('type' in block)) continue;
    if ((block as { type?: unknown }).type !== 'diff') continue;
    const maybePath = (block as { path?: unknown }).path;
    if (typeof maybePath !== 'string' || maybePath.length === 0) continue;
    paths.add(maybePath);
  }
  if (paths.size === 0) return undefined;
  return Array.from(paths).map((path) => ({ path }));
};

/**
 * Best-effort path extraction from raw tool input when the upstream doesn't send `locations`.
 *
 * This is intentionally heuristic: rawInput is unstructured by ACP spec and differs per agent.
 * We only try a small set of common keys to keep behavior predictable.
 */
export const deriveLocationsFromRawInput = (rawInput: unknown): ToolCallLocations | undefined => {
  if (!rawInput || typeof rawInput !== 'object') return undefined;
  const record = rawInput as Record<string, unknown>;

  const candidates: unknown[] = [
    record.path,
    record.file_path,
    record.filePath,
    record.absolute_file_path,
  ];

  const args = record.args;
  if (args && typeof args === 'object') {
    const argsRecord = args as Record<string, unknown>;
    candidates.push(
      argsRecord.path,
      argsRecord.file_path,
      argsRecord.filePath,
      argsRecord.absolute_file_path
    );
  }

  const unique = new Set<string>();
  for (const value of candidates) {
    if (typeof value !== 'string' || value.length === 0) continue;
    unique.add(value);
  }
  if (unique.size === 0) return undefined;
  return Array.from(unique).map((path) => ({ path }));
};

/** An image block, or a blob resource identified as an image by MIME type or data URI. */
const isToolImagePayload = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') return false;
  const { type, resource } = value as { type?: unknown; resource?: unknown };
  if (type === 'image') return true;
  if (type !== 'resource' || !resource || typeof resource !== 'object') return false;
  if (!('blob' in resource)) return false;
  const { mimeType, uri } = resource as { mimeType?: unknown; uri?: unknown };
  return (
    (typeof mimeType === 'string' && mimeType.trim().toLowerCase().startsWith('image/')) ||
    (typeof uri === 'string' && uri.trim().toLowerCase().startsWith('data:image/'))
  );
};

const toolImageLodyMeta = (value: unknown): Record<string, unknown> | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const meta = (value as { _meta?: unknown })._meta;
  const lody = meta && typeof meta === 'object' ? (meta as { lody?: unknown }).lody : undefined;
  return lody && typeof lody === 'object' ? (lody as Record<string, unknown>) : undefined;
};

/**
 * The session image a tool image was saved as. The daemon replaces a tool
 * image's bytes with this reference before history, so the conversation can
 * show it without storing the image in the session document.
 */
export const readToolImageReference = (content: unknown): SessionImagePayload | undefined => {
  if ((content as { type?: unknown } | null)?.type !== 'image') return undefined;
  const parsed = SessionImagePayloadSchema.safeParse(toolImageLodyMeta(content)?.sessionImage);
  return parsed.success ? parsed.data : undefined;
};

/** A tool image whose bytes were not kept: the conversation says so instead of hiding it. */
export const isOmittedToolImage = (content: unknown): boolean =>
  (content as { type?: unknown } | null)?.type === 'image' &&
  toolImageLodyMeta(content)?.imageOmitted === true;

export const toolImageReferenceContent = (image: SessionImagePayload) => ({
  type: 'image' as const,
  data: '',
  mimeType: image.mimeType,
  _meta: { lody: { sessionImage: image } },
});

export const omittedToolImageContent = (mimeType: string) => ({
  type: 'image' as const,
  data: '',
  mimeType,
  _meta: { lody: { imageOmitted: true } },
});

/** The MIME type a tool image declares, by block, resource or data URI. */
export const readToolImageMimeType = (value: unknown): string => {
  const { mimeType, resource } = value as { mimeType?: unknown; resource?: unknown };
  const declared =
    typeof mimeType === 'string'
      ? mimeType
      : resource && typeof resource === 'object'
        ? (resource as { mimeType?: unknown }).mimeType
        : undefined;
  if (typeof declared === 'string' && declared.trim()) return declared.trim().toLowerCase();
  const uri =
    resource && typeof resource === 'object' ? (resource as { uri?: unknown }).uri : undefined;
  const fromUri = typeof uri === 'string' ? /^\s*data:(image\/[^;,]+)/i.exec(uri)?.[1] : undefined;
  return fromUri?.toLowerCase() ?? 'image';
};

/**
 * Tool image bytes never enter history: a saved image keeps only its session
 * image reference, and any other image becomes a marker the conversation shows.
 */
const projectToolImageForHistory = (value: unknown) => {
  const saved = readToolImageReference(value);
  if (saved) return toolImageReferenceContent(saved);
  return omittedToolImageContent(readToolImageMimeType(value));
};

export const stripToolCallPayloadsForHistory = (content: ToolCallContent): ToolCallContent =>
  content.map((block) => {
    if (block.type === 'diff') {
      const nextOldText =
        typeof block.oldText === 'string'
          ? truncateToolTextForHistory(block.oldText)
          : block.oldText;
      const nextNewText =
        typeof block.newText === 'string'
          ? truncateToolTextForHistory(block.newText)
          : block.newText;
      if (nextOldText === block.oldText && nextNewText === block.newText) return block;
      return { ...block, oldText: nextOldText, newText: nextNewText };
    }
    if (block.type !== 'content') return block;
    const value = block.content;
    if (isToolImagePayload(value))
      return { ...block, content: projectToolImageForHistory(value) } as typeof block;
    if (value.type === 'text' && typeof value.text === 'string') {
      const nextText = truncateToolTextForHistory(value.text);
      if (nextText === value.text) return block;
      return { ...block, content: { ...value, text: nextText } };
    }
    if (
      value.type === 'audio' &&
      typeof value.data === 'string' &&
      exceedsUtf8Bytes(value.data, MAX_STORED_AUDIO_DATA_BYTES)
    ) {
      return { ...block, content: { ...value, data: '' } };
    }
    // The detail view downloads resources through their URI; it never reads
    // non-image blob bytes. Keep the resource and link instead of dropping it.
    if (value.type === 'resource') {
      const resource = value.resource;
      const clearBlob =
        'blob' in resource && typeof resource.blob === 'string' && resource.blob !== '';
      const clearUri = typeof resource.uri === 'string' && /^\s*data:/i.test(resource.uri);
      const hasText = 'text' in resource && typeof resource.text === 'string';
      const nextText = hasText ? truncateToolTextForHistory(resource.text) : undefined;
      const truncateText = hasText && nextText !== resource.text;
      if (!clearBlob && !clearUri && !truncateText) return block;
      return {
        ...block,
        content: {
          ...value,
          resource: {
            ...resource,
            ...(clearBlob ? { blob: '' } : {}),
            ...(clearUri ? { uri: '' } : {}),
            ...(truncateText ? { text: nextText } : {}),
          },
        },
      };
    }
    // data: links already render only their label under the UI's URL policy.
    if (value.type === 'resource_link' && /^\s*data:/i.test(value.uri))
      return { ...block, content: { ...value, uri: '' } };
    // Do not parse, truncate or "repair" other blocks here. New malformed
    // values must reach writer validation; unchanged legacy content must survive.
    return block;
  });

/**
 * Removes large data payloads from tool call blocks before persisting to session history.
 *
 * We still keep:
 * - the command block (what was executed)
 * - terminal output (for non-read tools), later truncated to a bounded size elsewhere
 * - metadata such as status/title/locations
 */
export const stripToolCallContentForHistory = (
  kind: ToolCallKind,
  content: ToolCallContent
): ToolCallContent => {
  if (kind === 'read') {
    // Reading a file often returns the full file text. We keep only the command and the path.
    return content.filter((block) => block.type === 'terminal_command');
  }
  if (kind === 'edit') {
    // Edits often include full old/new text in `diff` blocks; don't persist that.
    // Some agents also emit a human-readable success `content` block; keep history lean by dropping it.
    return content.filter((block) => block.type !== 'diff' && block.type !== 'content');
  }
  return stripToolCallPayloadsForHistory(content);
};
