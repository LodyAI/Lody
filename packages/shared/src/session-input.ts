import type { MemoryBinding } from './memory-provider';
import type {
  ACPSessionConfig,
  AcpConfigOptionValue,
  AgentConfigCliType,
  CommentReferencePayload,
  IssuePRMention,
  SessionFilePayload,
  SessionImagePayload,
  SessionInputBlock,
  SessionTurnInputConfig,
  VisualAnnotationReferencePayload,
} from './ai';
import { isSessionFileSourcePath } from './ai';
import type { SessionHistoryInput } from './schema';
import type { AgentConfigId, AgentRoleId, McpServerId } from './ids';
import { reanchorMessageTextSpansForTrim, sanitizeMessageTextSpans } from './message-text-spans';
import {
  AgentConfigCliTypeSchema,
  SessionInputBlocksSchema,
  normalizeSessionTurnInputConfig,
} from './message-schemas';

type BaseSessionHistoryItem = NonNullable<SessionHistoryInput['items']>[number];

export type SessionInputHistoryItem =
  | (BaseSessionHistoryItem & {
      type: 'text';
      text: string;
    })
  | (BaseSessionHistoryItem & {
      type: 'image';
      text: undefined;
    } & SessionImagePayload)
  | (BaseSessionHistoryItem & {
      text: undefined;
    } & SessionFilePayload)
  | (BaseSessionHistoryItem & {
      type: 'comment_reference';
      text: undefined;
    } & CommentReferencePayload)
  | (BaseSessionHistoryItem & {
      type: 'visual_annotation_reference';
      text: undefined;
    } & VisualAnnotationReferencePayload);

export type PendingUserHistoryEntry = {
  userId: string;
  role: 'user';
  author: { v: 1; kind: 'human'; userId: string; name?: string };
  items: NonNullable<SessionHistoryInput['items']>;
  timestamp: string;
  status: 'pending' | 'pending_apply';
  inputConfig?: SessionTurnInputConfig;
  read: false;
  fileDiff: [];
  finished: true;
};

export type SessionConversationConfig = {
  sourceConfigKey?: string;
  agentConfigId?: AgentConfigId;
  cliType?: AgentConfigCliType;
  agentType?: string;
  modeId?: string;
  modelId?: string;
  configOptionValues?: Record<string, AcpConfigOptionValue>;
  memory?: MemoryBinding;
  mcpServerIds?: McpServerId[];
  /** Null is an explicit None; undefined means the selected Turn predates this field. */
  agentRoleId?: AgentRoleId | null;
  agentRoleRevision?: number;
  agentRoleSnapshot?: import('./message-author').AgentRoleSnapshot;
};

type SessionConversationSource = {
  value: unknown;
  configKey: string;
  /** Stable across queue -> history promotion for the same logical Turn. */
  turnKey: string;
};

const collectSessionConversationSources = (
  history: readonly { id: string; role: unknown; inputConfig?: unknown }[],
  messageQueue: readonly {
    $cid?: unknown;
    userTurnId?: unknown;
    acpSessionConfig?: unknown;
  }[] = []
): SessionConversationSource[] => {
  const sources: SessionConversationSource[] = [];
  for (let index = messageQueue.length - 1; index >= 0; index -= 1) {
    const item = messageQueue[index];
    const itemId = typeof item?.$cid === 'string' ? item.$cid : String(index);
    const userTurnId =
      typeof item?.userTurnId === 'string' && item.userTurnId.trim()
        ? item.userTurnId.trim()
        : null;
    sources.push({
      value: item?.acpSessionConfig,
      configKey: `queue:${itemId}`,
      // Matches both renderer-native steer and CLI promotion fallback ids.
      turnKey: `turn:${userTurnId ?? `queued-${itemId}`}`,
    });
  }
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (entry?.role !== 'user') continue;
    sources.push({
      // Read on demand: a windowed index row resolves its send configuration
      // lazily (a schema parse per turn), and `resolveSessionConversationConfig`
      // inspects the newest source plus however few older ones it takes to find
      // an explicit Role. Reading every entry here would parse the whole
      // conversation to answer a question about its tail.
      get value() {
        return entry.inputConfig;
      },
      configKey: `history:${entry.id}`,
      turnKey: `turn:${entry.id}`,
    });
  }
  return sources;
};

export type SessionConversationSourceFence = {
  /** Latest logical accepted/queued user Turn. */
  currentTurnKey?: string;
  /** Every logical user Turn visible when a local composer draft is made. */
  knownTurnKeys: string[];
};

/**
 * Causal fence for unsent composer state.
 *
 * A queue row and its promoted history entry share one Turn key. Keeping the
 * whole currently known lineage lets queue deletion/reordering fall back to an
 * older known Turn without pretending that a newer Turn superseded the draft.
 */
export const resolveSessionConversationSourceFence = (
  history: readonly { id: string; role: unknown; inputConfig?: unknown }[],
  messageQueue: readonly {
    $cid?: unknown;
    userTurnId?: unknown;
    acpSessionConfig?: unknown;
  }[] = []
): SessionConversationSourceFence => {
  const sources = collectSessionConversationSources(history, messageQueue);
  return {
    ...(sources[0] ? { currentTurnKey: sources[0].turnKey } : {}),
    knownTurnKeys: [...new Set(sources.map((source) => source.turnKey))],
  };
};

export const resolveSessionConversationConfig = (
  history: readonly { id: string; role: unknown; inputConfig?: unknown }[],
  messageQueue: readonly {
    $cid?: unknown;
    userTurnId?: unknown;
    acpSessionConfig?: unknown;
  }[] = []
): SessionConversationConfig => {
  const resolveConfig = (
    value: unknown,
    sourceConfigKey: string
  ): SessionConversationConfig | null => {
    const inputConfig = normalizeSessionTurnInputConfig(value);
    if (!inputConfig) {
      return null;
    }

    return {
      sourceConfigKey,
      ...(inputConfig.agentConfigId ? { agentConfigId: inputConfig.agentConfigId } : {}),
      ...(inputConfig.cliType ? { cliType: inputConfig.cliType } : {}),
      ...(inputConfig.agentType ? { agentType: inputConfig.agentType } : {}),
      ...(inputConfig.modeId ? { modeId: inputConfig.modeId } : {}),
      ...(inputConfig.modelId ? { modelId: inputConfig.modelId } : {}),
      ...(inputConfig.configOptionValues && Object.keys(inputConfig.configOptionValues).length > 0
        ? { configOptionValues: inputConfig.configOptionValues }
        : {}),
      ...(inputConfig.memory ? { memory: inputConfig.memory } : {}),
      ...(inputConfig.agentRoleSnapshot
        ? { agentRoleSnapshot: inputConfig.agentRoleSnapshot }
        : {}),
      ...(inputConfig.mcpServerIds ? { mcpServerIds: inputConfig.mcpServerIds } : {}),
      ...(inputConfig.agentRoleId !== undefined ? { agentRoleId: inputConfig.agentRoleId } : {}),
      ...(typeof inputConfig.agentRoleId === 'string' && inputConfig.agentRoleRevision !== undefined
        ? { agentRoleRevision: inputConfig.agentRoleRevision }
        : {}),
    };
  };

  const sources = collectSessionConversationSources(history, messageQueue);

  const latest = sources[0];
  if (!latest) return {};
  const resolved = resolveConfig(latest.value, latest.configKey) ?? {};
  if (resolved.agentRoleId !== undefined) return resolved;

  // Role selection is sticky across legacy and non-composer Turn producers
  // that predate this metadata. The first explicit value (including null)
  // wins; the latest source key still fences unsent local composer drafts.
  for (const source of sources.slice(1)) {
    const older = normalizeSessionTurnInputConfig(source.value);
    if (!older || older.agentRoleId === undefined) continue;
    return {
      ...resolved,
      agentRoleId: older.agentRoleId,
      ...(older.agentRoleSnapshot ? { agentRoleSnapshot: older.agentRoleSnapshot } : {}),
      ...(older.agentRoleId !== null && older.agentRoleRevision !== undefined
        ? { agentRoleRevision: older.agentRoleRevision }
        : {}),
    };
  }
  return resolved;
};

const normalizeRuntimeConfigOptionValues = (
  value: unknown
): Record<string, AcpConfigOptionValue> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const normalized: Record<string, AcpConfigOptionValue> = {};
  for (const [configId, optionValue] of Object.entries(value)) {
    if (typeof optionValue === 'string' || typeof optionValue === 'boolean') {
      normalized[configId] = optionValue;
    }
  }
  return normalized;
};

/**
 * Resolves the ACP-reported shared baseline only when it is causally attached
 * to the latest accepted Turn. A queued Turn is already frozen and always wins.
 */
export const resolveSessionAcpRuntimeConfig = (
  history: readonly { id: string; role: unknown }[],
  messageQueue: readonly unknown[] = [],
  snapshot: unknown
): SessionConversationConfig | null => {
  if (messageQueue.length > 0 || !snapshot || typeof snapshot !== 'object') {
    return null;
  }
  const latestUserTurn = [...history].reverse().find((entry) => entry.role === 'user');
  if (!latestUserTurn) {
    return null;
  }

  const value = snapshot as Record<string, unknown>;
  if (
    typeof value.acpSessionId !== 'string' ||
    typeof value.basedOnUserTurnId !== 'string' ||
    value.basedOnUserTurnId !== latestUserTurn.id ||
    typeof value.revision !== 'number' ||
    !Number.isFinite(value.revision)
  ) {
    return null;
  }

  const hasConfigOptionValues = Object.prototype.hasOwnProperty.call(value, 'configOptionValues');
  const configOptionValues = normalizeRuntimeConfigOptionValues(value.configOptionValues);
  return {
    sourceConfigKey: `runtime:${value.acpSessionId}:${value.revision}`,
    ...(typeof value.modeId === 'string' ? { modeId: value.modeId } : {}),
    ...(typeof value.modelId === 'string' ? { modelId: value.modelId } : {}),
    ...(hasConfigOptionValues && configOptionValues ? { configOptionValues } : {}),
  };
};

/**
 * The MCP selection a restart inherits. The catalog selection is durable only in
 * turn input config, so fork/restore/edit-and-resend must read it back from the
 * conversation rather than from `SessionMeta` — and an absent selection resolves
 * to the explicit empty list every `SessionConfig` carries.
 */
export const resolveSessionMcpSelection = (
  history: readonly { id: string; role: unknown; inputConfig?: unknown }[],
  messageQueue: readonly { $cid?: unknown; acpSessionConfig?: unknown }[] = []
): McpServerId[] => resolveSessionConversationConfig(history, messageQueue).mcpServerIds ?? [];

const normalizeTextInputBlock = (
  block: Extract<SessionInputBlock, { type: 'text' }>
): Extract<SessionInputBlock, { type: 'text' }> | null => {
  const trimmed = block.text.trim();
  if (!trimmed) return null;
  // The trim is what makes this more than a field copy: dropping leading
  // whitespace shifts every offset left, so spans have to be re-anchored
  // against the trimmed string rather than carried across as-is.
  const spans = reanchorMessageTextSpansForTrim(block.text, trimmed, block.spans);
  return spans ? { type: 'text', text: trimmed, spans } : { type: 'text', text: trimmed };
};

const toImagePayload = (
  block:
    | Extract<SessionInputBlock, { type: 'image' }>
    | Extract<SessionInputHistoryItem, { type: 'image' }>
): SessionImagePayload => {
  const fileName = typeof block.fileName === 'string' ? block.fileName : undefined;
  const width = typeof block.width === 'number' ? block.width : undefined;
  const height = typeof block.height === 'number' ? block.height : undefined;
  const storageSessionId =
    typeof block.storageSessionId === 'string' ? block.storageSessionId : undefined;

  return {
    imageId: block.imageId,
    transport: block.transport,
    machineId: block.machineId,
    localImageId: block.localImageId,
    ...(block.encryption ? { encryption: block.encryption } : {}),
    mimeType: block.mimeType,
    fileName,
    sizeBytes: block.sizeBytes,
    width,
    height,
    storageSessionId,
  };
};

const toFilePayload = (
  block:
    | Extract<SessionInputBlock, { type: 'file' }>
    | Extract<SessionInputHistoryItem, { type: 'file' }>
): SessionFilePayload => {
  // transport='local' requires machineId; the runtime validator enforces this,
  // but we still preserve whatever was provided so the pending state can render.
  const machineId = typeof block.machineId === 'string' ? block.machineId : undefined;
  const sourcePath =
    typeof block.sourcePath === 'string' && isSessionFileSourcePath(block.sourcePath)
      ? block.sourcePath
      : undefined;
  const storageSessionId =
    typeof block.storageSessionId === 'string' ? block.storageSessionId : undefined;

  return {
    type: 'file',
    fileId: block.fileId,
    ...(block.encryption ? { encryption: block.encryption } : {}),
    fileName: block.fileName,
    mimeType: block.mimeType,
    sizeBytes: block.sizeBytes,
    sha256: block.sha256,
    textPreview: block.textPreview,
    ...(sourcePath === undefined ? {} : { sourcePath }),
    transport: block.transport,
    ...(machineId === undefined ? {} : { machineId }),
    uploadedAt: block.uploadedAt,
    ...(storageSessionId === undefined ? {} : { storageSessionId }),
  };
};

const isTextHistoryItem = (
  item: unknown
): item is Extract<SessionInputHistoryItem, { type: 'text' }> => {
  return (
    typeof item === 'object' &&
    item !== null &&
    'type' in item &&
    item.type === 'text' &&
    'text' in item &&
    typeof item.text === 'string'
  );
};

const isImageHistoryItem = (
  item: unknown
): item is Extract<SessionInputHistoryItem, { type: 'image' }> => {
  return (
    typeof item === 'object' &&
    item !== null &&
    'type' in item &&
    item.type === 'image' &&
    'imageId' in item &&
    typeof item.imageId === 'string' &&
    'mimeType' in item &&
    typeof item.mimeType === 'string' &&
    'sizeBytes' in item &&
    typeof item.sizeBytes === 'number'
  );
};

const isFileHistoryItem = (
  item: unknown
): item is Extract<SessionInputHistoryItem, { type: 'file' }> => {
  return (
    typeof item === 'object' &&
    item !== null &&
    'type' in item &&
    item.type === 'file' &&
    'fileId' in item &&
    typeof item.fileId === 'string' &&
    'fileName' in item &&
    typeof item.fileName === 'string' &&
    'mimeType' in item &&
    typeof item.mimeType === 'string' &&
    'sizeBytes' in item &&
    typeof item.sizeBytes === 'number' &&
    'sha256' in item &&
    typeof item.sha256 === 'string' &&
    'textPreview' in item &&
    typeof item.textPreview === 'boolean' &&
    'transport' in item &&
    (item.transport === 'r2' || item.transport === 'local') &&
    'uploadedAt' in item &&
    typeof item.uploadedAt === 'number'
  );
};

const isCommentReferenceHistoryItem = (
  item: unknown
): item is { type: 'comment_reference' } & CommentReferencePayload => {
  return (
    typeof item === 'object' &&
    item !== null &&
    'type' in item &&
    item.type === 'comment_reference' &&
    'path' in item &&
    typeof item.path === 'string' &&
    'lineNumber' in item &&
    typeof item.lineNumber === 'number' &&
    'commentBody' in item &&
    typeof item.commentBody === 'string'
  );
};

const isVisualAnnotationReferenceHistoryItem = (
  item: unknown
): item is { type: 'visual_annotation_reference' } & VisualAnnotationReferencePayload => {
  return (
    typeof item === 'object' &&
    item !== null &&
    'type' in item &&
    item.type === 'visual_annotation_reference' &&
    'source' in item &&
    item.source === 'visual_annotation' &&
    'commentId' in item &&
    typeof item.commentId === 'string' &&
    'body' in item &&
    typeof item.body === 'string' &&
    'anchor' in item &&
    typeof item.anchor === 'object' &&
    item.anchor !== null
  );
};

const toCommentReferencePayload = (
  block: Extract<SessionInputBlock, { type: 'comment_reference' }>
): CommentReferencePayload => ({
  source: block.source,
  path: block.path,
  lineNumber: block.lineNumber,
  side: block.side,
  commentBody: block.commentBody,
  authorName: block.authorName,
  authorImage: block.authorImage,
  replies: block.replies,
  turnId: block.turnId,
  mode: block.mode,
  threadId: block.threadId,
  githubThreadId: block.githubThreadId,
});

const toVisualAnnotationReferencePayload = (
  block: Extract<SessionInputBlock, { type: 'visual_annotation_reference' }>
): VisualAnnotationReferencePayload => ({
  source: block.source,
  commentId: block.commentId,
  turnId: block.turnId,
  body: block.body,
  authorName: block.authorName,
  status: block.status,
  anchor: block.anchor,
});

export const normalizeSessionInputBlocks = (
  inputBlocks: unknown,
  fallbackPrompt: string
): SessionInputBlock[] => {
  const parsedInputBlocks = SessionInputBlocksSchema.safeParse(inputBlocks);
  if (
    !parsedInputBlocks.success &&
    Array.isArray(inputBlocks) &&
    inputBlocks.some(
      (block) =>
        block?.type === 'local_attachment' ||
        (block?.type === 'image' && block?.transport === 'local')
    )
  ) {
    throw new Error('Invalid or unsupported local attachment input');
  }
  if (parsedInputBlocks.success && parsedInputBlocks.data.length > 0) {
    const normalized: SessionInputBlock[] = [];
    for (const block of parsedInputBlocks.data) {
      if (block.type === 'text') {
        const normalizedTextBlock = normalizeTextInputBlock(block);
        if (normalizedTextBlock) {
          normalized.push(normalizedTextBlock);
        }
        continue;
      }
      normalized.push(block);
    }
    if (normalized.length > 0) {
      return normalized;
    }
  }

  const trimmedFallback = fallbackPrompt.trim();
  if (!trimmedFallback) {
    return [];
  }
  return [{ type: 'text', text: trimmedFallback }];
};

/**
 * Drop only `kind: 'attachment'` UI spans when targeting an older daemon whose
 * strict `MessageTextSpanSchema` predates `inlineAttachments` v1. The rewritten
 * positional text (`[Image #1: …]`) and all attachment blocks remain intact.
 */
export const stripInlineAttachmentSpansFromInputBlocks = (
  inputBlocks: readonly SessionInputBlock[]
): SessionInputBlock[] =>
  inputBlocks.map((block) => {
    if (block.type !== 'text' || !block.spans?.some((span) => span.kind === 'attachment')) {
      return block;
    }
    const remaining = block.spans.filter((span) => span.kind !== 'attachment');
    return remaining.length > 0
      ? { type: 'text', text: block.text, spans: remaining }
      : { type: 'text', text: block.text };
  });

export const extractPromptPreviewFromInputBlocks = (
  inputBlocks: readonly SessionInputBlock[]
): string => {
  return inputBlocks
    .filter((block): block is Extract<SessionInputBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text.trim())
    .filter((text) => text.length > 0)
    .join('\n\n');
};

const DRAFT_SESSION_TITLE_MAX_CHARS = 50;

/**
 * Turn input shape shared by execution and display readers. `prompt` carries
 * effective execution text (including accepted Config/Role/plugin prefixes);
 * `inputBlocks` retain authored user-visible text and structured attachments.
 */
export type SessionTurnAuthoredInput = {
  prompt?: string;
  inputBlocks?: unknown;
};

/**
 * Resolve the frozen execution input, independently of how the turn is dispatched.
 * `prompt` owns effective text (including accepted Config/Role instructions);
 * `inputBlocks` retain authored text for editing and own structured attachments.
 * Only legacy inputs without a prompt derive execution text from their blocks.
 * An explicit empty prompt means no execution text, not a request to use raw text.
 */
export const resolveSessionExecutionInputBlocks = (
  input: SessionTurnAuthoredInput
): SessionInputBlock[] => {
  const blocks = normalizeSessionInputBlocks(input.inputBlocks, '');
  if (input.prompt === undefined) return blocks;

  const attachments = blocks.filter((block) => block.type !== 'text');
  const prompt = input.prompt.trim();
  // Authored spans refer to the raw text, never to the composed execution text.
  return prompt ? [...attachments, { type: 'text', text: prompt }] : attachments;
};

/**
 * The text the user actually wrote for a turn, for consumers that must name
 * the task (title generation) rather than run it. Execution `prompt` also
 * carries accepted Config/Role instructions, so authored text blocks win; only
 * legacy inputs without any blocks fall back to the prompt. Attachment-only
 * turns have no authored text and resolve to `''`.
 */
export const resolveSessionAuthoredText = (input: SessionTurnAuthoredInput): string => {
  const blocks = normalizeSessionInputBlocks(input.inputBlocks, '');
  if (blocks.length > 0) return extractPromptPreviewFromInputBlocks(blocks);
  return input.prompt?.trim() ?? '';
};

/**
 * Placeholder title for a new Session: the first non-empty line of the user's
 * authored input, capped at 50 characters. Accepts either raw authored text or
 * a turn input object (reading authored `inputBlocks` rather than composed
 * Config/Role execution prompts). Stored with `titleSource: 'draft'` so a
 * generated title still replaces it.
 */
export const deriveDraftSessionTitle = (
  input: string | SessionTurnAuthoredInput
): string | undefined => {
  const text = typeof input === 'string' ? input : resolveSessionAuthoredText(input);
  return text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0)
    ?.slice(0, DRAFT_SESSION_TITLE_MAX_CHARS);
};

export const inputBlocksToHistoryItems = (
  inputBlocks: readonly SessionInputBlock[]
): NonNullable<SessionHistoryInput['items']> => {
  const items: NonNullable<SessionHistoryInput['items']> = [];

  for (const block of inputBlocks) {
    if (block.type === 'image') {
      items.push({
        type: 'image',
        text: undefined,
        ...toImagePayload(block),
      } satisfies SessionInputHistoryItem);
      continue;
    }

    if (block.type === 'comment_reference') {
      items.push({
        type: 'comment_reference',
        text: undefined,
        ...toCommentReferencePayload(block),
      } as unknown as SessionInputHistoryItem);
      continue;
    }

    if (block.type === 'visual_annotation_reference') {
      items.push({
        type: 'visual_annotation_reference',
        text: undefined,
        ...toVisualAnnotationReferencePayload(block),
      } as unknown as SessionInputHistoryItem);
      continue;
    }

    if (block.type === 'local_attachment') {
      items.push({ ...block });
      continue;
    }

    if (block.type === 'file') {
      items.push({
        text: undefined,
        ...toFilePayload(block),
      } satisfies SessionInputHistoryItem);
      continue;
    }

    const normalizedTextBlock = normalizeTextInputBlock(block);
    if (normalizedTextBlock) {
      items.push({
        type: 'text',
        text: normalizedTextBlock.text,
        ...(normalizedTextBlock.spans ? { spans: normalizedTextBlock.spans } : {}),
      } satisfies SessionInputHistoryItem);
    }
  }

  return items;
};

export const historyItemsToInputBlocks = (
  items: SessionHistoryInput['items'] | readonly unknown[] | null | undefined
): SessionInputBlock[] => {
  if (!items || items.length === 0) {
    return [];
  }

  const blocks: SessionInputBlock[] = [];

  for (const item of items) {
    if (
      typeof item === 'object' &&
      item !== null &&
      'type' in item &&
      item.type === 'local_attachment'
    ) {
      const parsed = SessionInputBlocksSchema.safeParse([item]);
      if (!parsed.success) throw new Error('Invalid local attachment');
      blocks.push(...parsed.data);
      continue;
    }
    if (isTextHistoryItem(item)) {
      // `item` came out of the session document, where spans ride an untyped
      // catchall — whatever wrote them, including an older or newer client,
      // never had its shape checked. Sanitize before anything downstream
      // indexes into the text with these offsets.
      const spans = sanitizeMessageTextSpans(item.text, (item as { spans?: unknown }).spans);
      const normalizedTextBlock = normalizeTextInputBlock({
        type: 'text',
        text: item.text,
        ...(spans ? { spans } : {}),
      });
      if (normalizedTextBlock) {
        blocks.push(normalizedTextBlock);
      }
      continue;
    }

    if (isImageHistoryItem(item)) {
      blocks.push({
        type: 'image',
        ...toImagePayload(item),
      });
      continue;
    }

    if (isFileHistoryItem(item)) {
      blocks.push(toFilePayload(item));
      continue;
    }

    if (isCommentReferenceHistoryItem(item)) {
      const ref = item as { type: 'comment_reference' } & CommentReferencePayload;
      blocks.push({
        type: 'comment_reference',
        source: ref.source,
        path: ref.path,
        lineNumber: ref.lineNumber,
        side: ref.side,
        commentBody: ref.commentBody,
        authorName: ref.authorName,
        authorImage: ref.authorImage,
        replies: ref.replies,
        turnId: ref.turnId,
        mode: ref.mode,
        threadId: ref.threadId,
        githubThreadId: ref.githubThreadId,
      });
      continue;
    }

    if (isVisualAnnotationReferenceHistoryItem(item)) {
      blocks.push({
        type: 'visual_annotation_reference',
        ...toVisualAnnotationReferencePayload(item),
      });
    }
  }

  return blocks;
};

export const buildSessionTurnInputConfig = (args: {
  inputBlocks: readonly SessionInputBlock[];
  agentConfigId?: AgentConfigId;
  cliType: AgentConfigCliType;
  agentType: string;
  modeId?: string | null;
  modelId?: string | null;
  configOptionValues?: Record<string, AcpConfigOptionValue> | null;
  memory?: MemoryBinding;
  mcpServerIds?: readonly McpServerId[] | null;
  agentRoleId?: AgentRoleId | null;
  agentRoleRevision?: number;
  agentRoleSnapshot?: import('./message-author').AgentRoleSnapshot;
  issuePRMentions?: IssuePRMention[];
  replyTo?: import('./bot-threads').BotReplyRef;
  resume?: ACPSessionConfig['resume'];
  prompt?: string;
}): ACPSessionConfig => {
  const normalizedInputBlocks = normalizeSessionInputBlocks(args.inputBlocks, '');
  const trimmedAgentConfigId =
    typeof args.agentConfigId === 'string' ? args.agentConfigId.trim() : '';

  return {
    prompt: args.prompt ?? extractPromptPreviewFromInputBlocks(normalizedInputBlocks),
    inputBlocks: normalizedInputBlocks.length > 0 ? normalizedInputBlocks : undefined,
    ...(trimmedAgentConfigId ? { agentConfigId: trimmedAgentConfigId as AgentConfigId } : {}),
    cliType: args.cliType,
    agentType: args.agentType,
    modeId: args.modeId ?? undefined,
    modelId: args.modelId ?? undefined,
    configOptionValues:
      args.configOptionValues && Object.keys(args.configOptionValues).length > 0
        ? args.configOptionValues
        : undefined,
    memory: args.memory,
    mcpServerIds: args.mcpServerIds ? [...args.mcpServerIds] : undefined,
    ...(args.agentRoleId !== undefined ? { agentRoleId: args.agentRoleId } : {}),
    ...(typeof args.agentRoleId === 'string' && args.agentRoleRevision !== undefined
      ? { agentRoleRevision: args.agentRoleRevision }
      : {}),
    ...(args.agentRoleSnapshot?.id === args.agentRoleId &&
    args.agentRoleSnapshot?.revision === args.agentRoleRevision
      ? { agentRoleSnapshot: args.agentRoleSnapshot }
      : {}),
    issuePRMentions: args.issuePRMentions,
    ...(args.replyTo ? { replyTo: args.replyTo } : {}),
    resume: args.resume,
  };
};

export const sortedJson = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sortedJson)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
            .map(([key, item]) => [key, sortedJson(item)])
        )
      : value;

/**
 * Canonical bytes of what a queued input's author chose, comparable across the
 * composer's config and the promoted history row. Promotion replaces `resume`
 * from Session metadata; absent and empty MCP selections mean the same input.
 */
export const queuedInputEvidence = (config: unknown): string | undefined => {
  const input = normalizeSessionTurnInputConfig(config);
  const cliType = input?.cliType;
  const agentType = input?.agentType;
  if (!input || !cliType || !agentType) return undefined;
  const inputBlocks = normalizeSessionInputBlocks(input.inputBlocks, input.prompt ?? '');
  if (inputBlocks.length === 0) return undefined;
  const { resume: _resume, ...chosen } = buildSessionTurnInputConfig({
    ...input,
    cliType,
    agentType,
    inputBlocks,
    mcpServerIds: input.mcpServerIds?.length ? input.mcpServerIds : undefined,
  });
  const evidence = { ...chosen, _lodyAutomation: input._lodyAutomation };
  return JSON.stringify(sortedJson(JSON.parse(JSON.stringify(evidence))));
};

export const buildInitialSessionTurnInputConfig = (args: {
  prompt: string | undefined;
  cliType: string;
  agentType: string;
}): SessionTurnInputConfig | undefined => {
  const cliType = AgentConfigCliTypeSchema.safeParse(args.cliType);
  const agentType = args.agentType.trim();
  const inputBlocks = normalizeSessionInputBlocks(undefined, args.prompt ?? '');

  if (!cliType.success || !agentType || inputBlocks.length === 0) {
    return undefined;
  }

  return buildSessionTurnInputConfig({
    inputBlocks,
    prompt: extractPromptPreviewFromInputBlocks(inputBlocks),
    cliType: cliType.data,
    agentType,
  });
};

/**
 * Omits `inputConfig.inputBlocks` on persisted user turns when the turn has a
 * single plain-text block whose trimmed text equals `inputConfig.prompt.trim()`.
 * The prompt and `items` already preserve that text, and `queuedInputEvidence`
 * reconstructs the identical `inputBlocks` from `prompt`, keeping E2EE digests exact.
 */
export const compactRedundantUserTurnInputBlocks = (
  inputConfig: SessionTurnInputConfig | undefined,
  inputBlocks: readonly SessionInputBlock[]
): SessionTurnInputConfig | undefined => {
  if (!inputConfig?.inputBlocks || inputConfig.inputBlocks.length === 0) {
    return inputConfig;
  }
  if (typeof inputConfig.prompt !== 'string') {
    return inputConfig;
  }
  const normalized = normalizeSessionInputBlocks(inputBlocks, '');
  if (normalized.length !== 1) return inputConfig;
  const [onlyBlock] = normalized;
  if (!onlyBlock || onlyBlock.type !== 'text' || onlyBlock.spans?.length) {
    return inputConfig;
  }
  const configNormalized = normalizeSessionInputBlocks(inputConfig.inputBlocks, '');
  if (configNormalized.length !== 1) return inputConfig;
  const [onlyConfigBlock] = configNormalized;
  if (
    !onlyConfigBlock ||
    onlyConfigBlock.type !== 'text' ||
    onlyConfigBlock.spans?.length ||
    onlyConfigBlock.text !== onlyBlock.text
  ) {
    return inputConfig;
  }
  if (inputConfig.prompt.trim() !== onlyConfigBlock.text) {
    return inputConfig;
  }
  const { inputBlocks: _omitted, ...compacted } = inputConfig;
  return compacted;
};

export const buildHumanMessageAuthor = (
  userId: string,
  userName?: string
): PendingUserHistoryEntry['author'] => {
  const name = userName?.replace(/\s+/g, ' ').trim().slice(0, 256);
  return name ? { v: 1, kind: 'human', userId, name } : { v: 1, kind: 'human', userId };
};

export const buildPendingUserHistoryEntry = (args: {
  userId: string | undefined;
  /** The sender's own display name; omit when the sender is not the local user. */
  userName?: string;
  inputBlocks: readonly SessionInputBlock[];
  timestamp: string;
  inputConfig?: SessionTurnInputConfig;
  status?: PendingUserHistoryEntry['status'];
}): PendingUserHistoryEntry | null => {
  const userId = args.userId?.trim();
  if (!userId) {
    return null;
  }

  const items = inputBlocksToHistoryItems(args.inputBlocks);
  if (items.length === 0) {
    return null;
  }

  const compactedConfig = compactRedundantUserTurnInputBlocks(args.inputConfig, args.inputBlocks);
  const threadRoots = compactedConfig?.replyTo?.threadRootId?.trim();
  return {
    userId,
    role: 'user',
    author: buildHumanMessageAuthor(userId, args.userName),
    items,
    timestamp: args.timestamp,
    status: args.status ?? 'pending',
    inputConfig: compactedConfig,
    ...(threadRoots ? { threadRoots } : {}),
    read: false,
    fileDiff: [],
    finished: true,
  };
};
