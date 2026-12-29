import {
  BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS,
  buildHumanMessageAuthor,
  canReadWorkspaceBot,
  verifyWorkspaceBotOwnership,
  type BotCollabRequestDoc,
  type BotCollabRequestKind,
  type BotId,
  type MessageTextSpan,
  type SessionId,
  type SessionInputBlock,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { v4 as uuidv4 } from 'uuid';
import type { WorkspaceRuntime } from '@/atoms/runtime';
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

type DirectColleagueBotRequestMatch = {
  readonly targetBot: WorkspaceBot;
  readonly prompt: string;
  readonly originalText: string;
  readonly originalSpans: readonly MessageTextSpan[];
};

/**
 * Detects a direct `@ColleaguePrimaryBot <question>` message sent from the
 * user's own Primary Bot composer.
 *
 * Matches ONLY when:
 * - There are no attachments (so file-heavy multi-step prompts keep their normal agent path).
 * - The message consists of a single text block whose leading non-whitespace token is a
 *   single committed `kind: 'bot'` mention span targeting a colleague's active Primary Bot.
 * - There is non-empty question text after that `@mention`.
 *
 * Mid-sentence `@Colleague` mentions (e.g. "summarize today's notes, then ask @Alice ...")
 * return `null` so the user's own Bot handles them and calls `lody_bot_request` when ready.
 */
export function extractDirectColleagueBotRequest(args: {
  inputBlocks: readonly SessionInputBlock[];
  hasAttachments?: boolean;
  bots: readonly WorkspaceBot[];
  currentUserId: string | null | undefined;
  workspaceId: WorkspaceId | string | null | undefined;
}): DirectColleagueBotRequestMatch | null {
  const { inputBlocks, hasAttachments, bots, currentUserId, workspaceId } = args;
  if (hasAttachments || !currentUserId || !workspaceId) return null;
  if (inputBlocks.length !== 1) return null;
  const block = inputBlocks[0];
  if (!block || block.type !== 'text') return null;

  const text = block.text;
  const spans = block.spans ?? [];
  const botSpans = spans.filter((span) => span.kind === 'bot' && Boolean(span.target));
  if (botSpans.length !== 1) return null;
  const firstBotSpan = botSpans[0]!;

  // Must lead the message (only optional whitespace before the @mention).
  if (text.slice(0, firstBotSpan.start).trim().length > 0) return null;

  const targetBot = bots.find((bot) => bot.id === firstBotSpan.target);
  if (!targetBot) return null;
  if (targetBot.kind !== 'primary') return null;
  if (targetBot.ownerUserId === currentUserId) return null;
  if (!canReadWorkspaceBot(targetBot, currentUserId)) return null;
  if (!verifyWorkspaceBotOwnership(targetBot, workspaceId)) return null;

  const rawPrompt = text.slice(firstBotSpan.end).trim();
  if (!rawPrompt) return null;
  const prompt =
    rawPrompt.length > BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS
      ? rawPrompt.slice(0, BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS).trimEnd()
      : rawPrompt;

  return {
    targetBot,
    prompt,
    originalText: text,
    originalSpans: spans,
  };
}

/**
 * Matches a leading `@<slug>` token in raw composer draft text against mentionable
 * colleague Primary Bots so the composer can display the Notify / Request toggle
 * only when the user is addressing a colleague directly.
 */
export function findLeadingColleagueBotMention<
  T extends { readonly slug: string; readonly isColleaguePrimary: boolean },
>(text: string, items: readonly T[]): T | null {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('@') || items.length === 0) return null;
  const end = trimmed.search(/\s/);
  const token = (end === -1 ? trimmed.slice(1) : trimmed.slice(1, end)).toLowerCase();
  if (!token) return null;
  return items.find((item) => item.isColleaguePrimary && item.slug.toLowerCase() === token) ?? null;
}

/**
 * Deterministically submits a direct `@ColleaguePrimaryBot <text>` notification or request:
 * 1. Writes a `pending` `BotCollabRequestDoc` into Workspace Flock (zero wake on target Bot).
 * 2. Appends the requester's user turn + live `bot_collab_request` notice into `fromSessionId`
 *    so the requester tracks pending/approved/rejected state and reads the reply inline.
 */
export async function submitDirectColleagueBotRequest(args: {
  runtime: WorkspaceRuntime;
  match: DirectColleagueBotRequestMatch;
  kind?: BotCollabRequestKind;
  fromUserId: string;
  fromUserName?: string;
  fromSessionId: SessionId;
  fromBotId?: BotId;
  toOwnerName?: string;
}): Promise<BotCollabRequestDoc> {
  const {
    runtime,
    match,
    kind = 'notify',
    fromUserId,
    fromUserName,
    fromSessionId,
    fromBotId,
    toOwnerName,
  } = args;
  const now = Date.now();
  const requestId = `req_${uuidv4()}`;
  const doc: BotCollabRequestDoc = {
    v: 1,
    id: requestId,
    ...(kind === 'notify' ? { kind: 'notify' as const } : {}),
    toBotId: match.targetBot.id,
    toOwnerUserId: match.targetBot.ownerUserId,
    toBotName: match.targetBot.name,
    ...(toOwnerName ? { toOwnerName } : {}),
    fromUserId,
    ...(fromUserName ? { fromUserName } : {}),
    fromSessionId,
    ...(fromBotId ? { fromBotId } : {}),
    prompt: match.prompt,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  };

  await writeWorkspaceBotCollabRequest(runtime, doc);

  const userTurnId = uuidv4();
  const timestamp = new Date(now).toISOString();
  await runtime.sendResources.withSessionStore(fromSessionId, async (store) => {
    await store.sessionData.commands.applyHistoryAction({
      kind: 'upsert-turn',
      turn: {
        id: userTurnId,
        role: 'user',
        userId: fromUserId,
        author: buildHumanMessageAuthor(fromUserId, fromUserName),
        status: 'handled',
        timestamp,
        fileDiff: [],
        items: [
          {
            type: 'text',
            text: match.originalText,
            ...(match.originalSpans.length > 0 ? { spans: [...match.originalSpans] } : {}),
          },
        ],
      },
    });
    await store.sessionData.commands.applyHistoryAction({
      kind: 'upsert-turn',
      turn: {
        id: `bot_collab_request:${requestId}`,
        role: 'assistant',
        timestamp: new Date(now + 1).toISOString(),
        fileDiff: [],
        items: [
          {
            type: 'system_notice',
            name: 'bot_collab_request',
            meta: {
              requestId,
              ...(kind === 'notify' ? { kind: 'notify' as const } : {}),
              toBotId: doc.toBotId,
              toBotName: doc.toBotName,
              toOwnerUserId: doc.toOwnerUserId,
              ...(toOwnerName ? { toOwnerName } : {}),
              prompt: doc.prompt,
              createdAt: now,
            },
          },
        ],
      },
    });
  });

  return doc;
}
