import { z } from 'zod';

/**
 * A conversation forked as text: its history travels as one ordinary file
 * attachment on the first message of a new Session, so it needs no block type or
 * machine capability of its own. The MIME type is the marker. It is part of the
 * signed input, survives every attachment transport, and a daemon that does not
 * know it still hands the agent a readable Markdown file.
 */
export const FORKED_CONVERSATION_MIME_TYPE = 'text/vnd.lody.forked-conversation+markdown';

/**
 * Largest history a daemon places in the prompt itself. Message text is never
 * trimmed, so a history can exceed the export budget; past this size the agent
 * receives a link to the file instead of a prompt no model could hold.
 */
export const FORKED_CONVERSATION_MAX_INLINE_BYTES = 600_000;

export const isForkedConversationMimeType = (mimeType: unknown): boolean =>
  typeof mimeType === 'string' && mimeType.trim().toLowerCase() === FORKED_CONVERSATION_MIME_TYPE;

/** The attachment, either uploaded or referenced by path, that carries a forked history. */
export const isForkedConversationBlock = (block: unknown): boolean => {
  if (!block || typeof block !== 'object') return false;
  const { type, kind, mimeType } = block as { type?: unknown; kind?: unknown; mimeType?: unknown };
  return (
    (type === 'file' || (type === 'local_attachment' && kind === 'file')) &&
    isForkedConversationMimeType(mimeType)
  );
};

/** Agent-facing text of a forked history. `apps/cli-rs` renders the same text. */
export const formatForkedConversationForPrompt = (markdown: string): string =>
  [
    '<forked-conversation>',
    'The user forked this conversation from an earlier one. The earlier conversation up to the fork point:',
    '',
    // A history that quotes this tag must not end the block early.
    markdown.trim().replace(/<(\/?)forked-conversation>/gi, '&lt;$1forked-conversation&gt;'),
    '</forked-conversation>',
  ].join('\n');

/**
 * Where the forked history lies, for a bounded replay that cannot carry it: the
 * path it was attached from, or the copy the daemon wrote into the workspace.
 * `apps/cli-rs` renders the same text.
 */
export const describeForkedConversationForReplay = (block: unknown): string | null => {
  if (!isForkedConversationBlock(block)) return null;
  const { path, fileId, fileName } = block as {
    path?: string;
    fileId?: string;
    fileName?: string;
  };
  const location = path ?? `.lody/attachments/${fileId?.slice(0, 8)}-${fileName}`;
  return `[Earlier conversation this one was forked from: ${location}]`;
};

/**
 * What the transcript shows about the source conversation. Display only: it is
 * outside the signed input, so execution must never read it.
 */
export const ForkedConversationContextSchema = z.object({
  v: z.literal(1),
  sourceSessionId: z.string().min(1).max(256),
  sourceTitle: z.string().max(1_000),
  /** Last included message; absent when the whole conversation was forked. */
  throughTurnId: z.string().min(1).max(256).optional(),
  estimatedTokens: z.number().int().nonnegative(),
  /** Message text alone exceeded the export budget, so nothing else could be cut. */
  overBudget: z.boolean().optional(),
});

export type ForkedConversationContext = z.infer<typeof ForkedConversationContextSchema>;

export const readForkedConversationContext = (
  value: unknown
): ForkedConversationContext | undefined => {
  const parsed = ForkedConversationContextSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};
