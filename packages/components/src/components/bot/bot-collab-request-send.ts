import {
  BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS,
  buildBotCollabNoticeMeta,
  buildHumanMessageAuthor,
  canReadWorkspaceBot,
  excerptBotCollabText,
  getServerNow,
  pickBotCollabRequestBase,
  toBotCollabAttachment,
  verifyWorkspaceBotOwnership,
  type BotCollabAttachment,
  type BotCollabRequestDoc,
  type BotCollabRequestKind,
  type BotId,
  type MessageTextSpan,
  type SessionId,
  type SessionInputBlock,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import type { TFunction } from 'i18next';
import { v4 as uuidv4 } from 'uuid';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import type { SessionAttachmentDraft } from '@/lib/session-attachment-draft';
import { prepareDraftAttachments } from '@/lib/session-attachment-preparation';
import { writeWorkspaceBotCollabRequest } from '@/lib/workspace-catalog-write';

type WorkspaceMemberDisplayLike = {
  readonly userId?: string | null;
  readonly displayName?: string | null;
  readonly name?: string | null;
  readonly email?: string | null;
};

/**
 * Resolves a human-readable display name for a workspace member from the member
 * directory (`displayName` -> `name` -> email local-part) so collaboration UI
 * never falls back to a raw `userId` when a member record exists.
 */
export function resolveWorkspaceMemberDisplayName(
  members: readonly WorkspaceMemberDisplayLike[] | undefined,
  userId: string | null | undefined
): string | undefined {
  const normalized = userId?.trim();
  if (!normalized || !members || members.length === 0) return undefined;
  const matched = members.find((member) => member.userId?.trim() === normalized);
  if (!matched) return undefined;
  const direct = matched.displayName?.trim() || matched.name?.trim();
  if (direct) return direct;
  const emailLocal = matched.email?.split('@')[0]?.trim();
  return emailLocal || undefined;
}

/** How a message that mentions one colleague is delivered from the user's own assistant. */
export type ColleagueSendMode = BotCollabRequestKind | 'assistant';

type DirectColleagueMessage = {
  readonly targetBot: WorkspaceBot;
  /** What the colleague receives: the whole message, with the mention as readable text. */
  readonly text: string;
  readonly originalText: string;
  readonly originalSpans: readonly MessageTextSpan[];
  /** Attachments that were already uploaded when the message was sent. */
  readonly attachmentBlocks: readonly SessionInputBlock[];
};

/**
 * Reads a composed message that names exactly one Bot, a colleague's Primary Bot,
 * anywhere in its text. Any other mention keeps the message with the user's own
 * assistant. `empty` means there is nothing to deliver besides the mention.
 */
export function readDirectColleagueMessage(args: {
  inputBlocks: readonly SessionInputBlock[];
  hasAttachments?: boolean;
  bots: readonly WorkspaceBot[];
  currentUserId: string | null | undefined;
  workspaceId: WorkspaceId | string | null | undefined;
}): { kind: 'message'; message: DirectColleagueMessage } | { kind: 'empty' } | null {
  const { inputBlocks, hasAttachments, bots, currentUserId, workspaceId } = args;
  if (!currentUserId || !workspaceId) return null;
  const textBlocks = inputBlocks.filter((block) => block.type === 'text');
  const attachmentBlocks = inputBlocks.filter((block) => block.type !== 'text');
  const block = textBlocks[0];
  if (textBlocks.length !== 1 || !block) return null;

  const spans = block.spans ?? [];
  const botSpans = spans.filter((span) => span.kind === 'bot' && Boolean(span.target));
  const mention = botSpans[0];
  if (!mention || botSpans.length !== 1) return null;

  const targetBot = bots.find((bot) => bot.id === mention.target);
  if (
    !targetBot ||
    targetBot.kind !== 'primary' ||
    targetBot.ownerUserId === currentUserId ||
    !canReadWorkspaceBot(targetBot, currentUserId) ||
    !verifyWorkspaceBotOwnership(targetBot, workspaceId)
  ) {
    return null;
  }

  const before = block.text.slice(0, mention.start);
  const after = block.text.slice(mention.end);
  if (!`${before}${after}`.trim() && attachmentBlocks.length === 0 && !hasAttachments) {
    return { kind: 'empty' };
  }
  return {
    kind: 'message',
    message: {
      targetBot,
      text: `${before}@${mention.label}${after}`.trim(),
      originalText: block.text,
      originalSpans: spans,
      attachmentBlocks,
    },
  };
}

/** Which send choices the composer offers for the Bots its current text mentions. */
export function resolveColleagueMentionTarget<
  T extends { readonly value: string; readonly isColleaguePrimary: boolean },
>(
  mentions: readonly { readonly kind?: string; readonly value: string }[],
  items: readonly T[]
): { kind: 'single'; item: T } | { kind: 'multiple' } | null {
  const mentioned = mentions.filter((mention) => mention.kind === 'bot');
  const colleagues = mentioned.flatMap(
    (mention) => items.find((item) => item.value === mention.value && item.isColleaguePrimary) ?? []
  );
  const first = colleagues[0];
  if (!first) return null;
  return mentioned.length === 1 ? { kind: 'single', item: first } : { kind: 'multiple' };
}

type BotCollabSendErrorCode = 'encrypted_attachments' | 'encrypted_long_text' | 'unshareable';

class BotCollabSendError extends Error {
  constructor(readonly code: BotCollabSendErrorCode) {
    super(code);
    this.name = 'BotCollabSendError';
  }
}

/** Why a message was not sent, from what a send threw. */
export const formatBotCollabSendError = (error: unknown, t: TFunction): string =>
  error instanceof BotCollabSendError
    ? formatColleagueSendBlock(error.code, t)
    : error instanceof Error
      ? error.message
      : String(error);

export function formatColleagueSendBlock(code: BotCollabSendErrorCode, t: TFunction): string {
  switch (code) {
    case 'encrypted_attachments':
      return t(
        'bot.collab.sendError.encryptedAttachments',
        'Attachments can’t be sent to colleagues in an encrypted workspace yet'
      );
    case 'encrypted_long_text':
      return t(
        'bot.collab.sendError.encryptedLongText',
        'Messages to colleagues are limited to {{max}} characters in an encrypted workspace',
        { max: BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS }
      );
    case 'unshareable':
      return t('bot.collab.sendError.unshareable', 'An attachment can’t be shared with colleagues');
  }
}

/** Text beyond the inline limit travels in full as a file. */
export const isLongColleagueMessage = (text: string): boolean =>
  text.trim().length > BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS;

/**
 * Why this workspace cannot carry the message, or `null`. Encrypted attachments are not
 * supported yet: a request row has no place for the key that opens the file.
 */
export function resolveColleagueSendBlock(args: {
  encrypted: boolean;
  text: string;
  hasAttachments: boolean;
}): BotCollabSendErrorCode | null {
  if (!args.encrypted) return null;
  if (args.hasAttachments) return 'encrypted_attachments';
  return isLongColleagueMessage(args.text) ? 'encrypted_long_text' : null;
}

/** Uploads everything the request needs, or throws before any request exists. */
async function prepareColleagueContent(args: {
  runtime: WorkspaceRuntime;
  fromUserId: string;
  fromSessionId: SessionId;
  text: string;
  attachments: readonly SessionAttachmentDraft[];
  attachmentBlocks: readonly SessionInputBlock[];
  token: string | null;
  signal: AbortSignal;
  onAttachments?: (attachments: SessionAttachmentDraft[]) => void;
}): Promise<Pick<BotCollabRequestDoc, 'prompt' | 'attachments' | 'promptFileId'>> {
  const { runtime, fromSessionId } = args;
  const text = args.text.trim();
  const long = isLongColleagueMessage(text);
  const blocked = resolveColleagueSendBlock({
    encrypted: runtime.contentMode === 'e2ee',
    text,
    hasAttachments: args.attachments.length > 0 || args.attachmentBlocks.length > 0,
  });
  if (blocked) throw new BotCollabSendError(blocked);

  const share = (block: SessionInputBlock): BotCollabAttachment => {
    const shared = toBotCollabAttachment(block, fromSessionId);
    if (!shared) throw new BotCollabSendError('unshareable');
    return shared;
  };
  const attachments = args.attachmentBlocks.map(share);
  const now = getServerNow();
  const textDraft: SessionAttachmentDraft | null = long
    ? {
        id: uuidv4(),
        kind: 'file',
        source: new Blob([text], { type: 'text/markdown' }),
        name: 'message.md',
        mimeType: 'text/markdown',
        lastModified: now,
      }
    : null;
  const drafts = [
    // A copy kept on this computer has to be sent again for the colleague to open it.
    ...args.attachments.map((item) =>
      item.ready && !toBotCollabAttachment(item.ready, fromSessionId)
        ? { ...item, ready: undefined }
        : item
    ),
    ...(textDraft ? [textDraft] : []),
  ];

  let promptFileId: string | undefined;
  if (drafts.length > 0) {
    const prepared = await prepareDraftAttachments({
      content: { mode: 'plaintext' },
      shareable: true,
      resources: runtime.sendResources,
      signal: args.signal,
      token: () => args.token,
      localMachineId: () => null,
      record: {
        workspaceId: runtime.workspaceId,
        sessionId: fromSessionId,
        attachments: drafts,
        entry: {
          id: `bot_collab:${uuidv4()}`,
          role: 'user',
          userId: args.fromUserId,
          timestamp: new Date(now).toISOString(),
          items: [],
          finished: true,
          fileDiff: [],
          inputConfig: { inputBlocks: [] },
        },
      },
      update: (next) => args.onAttachments?.(next.filter((item) => item.id !== textDraft?.id)),
    });
    for (const item of prepared.attachments) {
      if (!item.ready) throw new BotCollabSendError('unshareable');
      const shared = share(item.ready);
      attachments.push(shared);
      if (item.id === textDraft?.id && shared.type === 'file') promptFileId = shared.fileId;
    }
  }
  return {
    prompt: long ? excerptBotCollabText(text) : text,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(promptFileId ? { promptFileId } : {}),
  };
}

type ColleagueSender = {
  readonly fromUserId: string;
  readonly fromUserName?: string;
  /** The sender's own Primary Bot conversation, which also stores the uploads. */
  readonly fromSessionId: SessionId;
  readonly fromBotId?: BotId;
};

/**
 * Sends one message to a colleague's assistant: a `pending` request the colleague has
 * to act on. It never wakes the target Bot, and nothing is written until every upload
 * succeeded.
 */
export async function sendColleagueRequest(
  args: ColleagueSender & {
    runtime: WorkspaceRuntime;
    targetBot: WorkspaceBot;
    toOwnerName?: string;
    kind: BotCollabRequestKind;
    text: string;
    attachments?: readonly SessionAttachmentDraft[];
    attachmentBlocks?: readonly SessionInputBlock[];
    token: string | null;
    onAttachments?: (attachments: SessionAttachmentDraft[]) => void;
  }
): Promise<BotCollabRequestDoc> {
  const { runtime, targetBot, kind, fromUserName, toOwnerName, fromBotId } = args;
  const content = await runtime.sendResources.run((signal) =>
    prepareColleagueContent({
      runtime,
      fromUserId: args.fromUserId,
      fromSessionId: args.fromSessionId,
      text: args.text,
      attachments: args.attachments ?? [],
      attachmentBlocks: args.attachmentBlocks ?? [],
      token: args.token,
      signal,
      onAttachments: args.onAttachments,
    })
  );
  const now = Date.now();
  const doc: BotCollabRequestDoc = {
    v: 1,
    id: `req_${uuidv4()}`,
    ...(kind === 'notify' ? { kind: 'notify' as const } : {}),
    toBotId: targetBot.id,
    toOwnerUserId: targetBot.ownerUserId,
    toBotName: targetBot.name,
    ...(toOwnerName ? { toOwnerName } : {}),
    fromUserId: args.fromUserId,
    ...(fromUserName ? { fromUserName } : {}),
    fromSessionId: args.fromSessionId,
    ...(fromBotId ? { fromBotId } : {}),
    ...content,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  };
  await writeWorkspaceBotCollabRequest(runtime, doc);
  return doc;
}

/** Sends a failed request again under a new id, reusing what was already uploaded. */
export async function resendColleagueRequest(
  runtime: WorkspaceRuntime,
  request: BotCollabRequestDoc
): Promise<void> {
  const now = Date.now();
  const { reviewBeforeSend: _review, ...base } = pickBotCollabRequestBase(request);
  await writeWorkspaceBotCollabRequest(runtime, {
    ...base,
    id: `req_${uuidv4()}`,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  });
}

/** Shows a request sent by `@` mention in the sender's own assistant conversation. */
export async function appendDirectRequestCard(args: {
  runtime: WorkspaceRuntime;
  request: BotCollabRequestDoc;
  message: DirectColleagueMessage;
}): Promise<void> {
  const { runtime, request, message } = args;
  const { fromUserId, fromUserName, createdAt } = request;
  await runtime.sendResources.withSessionStore(request.fromSessionId, async (store) => {
    await store.sessionData.commands.applyHistoryAction({
      kind: 'upsert-turn',
      turn: {
        id: `bot_collab_request_user:${request.id}`,
        role: 'user',
        userId: fromUserId,
        author: buildHumanMessageAuthor(fromUserId, fromUserName),
        status: 'handled',
        timestamp: new Date(createdAt).toISOString(),
        fileDiff: [],
        items: [
          {
            type: 'text',
            text: message.originalText,
            ...(message.originalSpans.length > 0 ? { spans: [...message.originalSpans] } : {}),
          },
        ],
      },
    });
    await store.sessionData.commands.applyHistoryAction({
      kind: 'upsert-turn',
      turn: {
        id: `bot_collab_request:${request.id}`,
        role: 'assistant',
        timestamp: new Date(createdAt + 1).toISOString(),
        fileDiff: [],
        items: [
          {
            type: 'system_notice',
            name: 'bot_collab_request',
            meta: buildBotCollabNoticeMeta(request, 'outgoing'),
          },
        ],
      },
    });
  });
}
