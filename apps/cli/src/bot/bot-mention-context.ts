import {
  canReadWorkspaceBot,
  findBotMemberChatSession,
  getSessionRoomId,
  isBotBackgroundContextSession,
  readWorkspaceBotFromFlock,
  verifyWorkspaceBotOwnership,
  type BotId,
  type SessionId,
  type SessionInputBlock,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroRepo } from 'loro-repo';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import { readWorkspaceBotForSessionFromFlock, withWorkspaceFlockRead } from './bot-catalog';
import { truncatePlainText } from './bot-text-utils';

const MAX_MENTIONED_BOTS = 8;
const BOT_MENTION_TOKEN_RE = /\[Bot:\s*([^\]]+?)\s*\(botId:\s*([^\s)]+)\)\]/g;

interface ExtractedBotMentionRef {
  readonly botId: BotId;
  readonly label?: string;
}

const sanitizeInline = (raw: string, maxChars = 160): string =>
  truncatePlainText(raw.replace(/"/g, "'"), maxChars);

/**
 * Extracts unique mentioned Bot references in order of appearance from committed
 * `kind: 'bot'` spans first, with a fallback scan for `[Bot: <label> (botId: <id>)]`
 * tokens so edited or replayed turns without spans still resolve cleanly.
 */
function extractBotMentionRefsFromInputBlocks(
  inputBlocks: readonly SessionInputBlock[],
  authoredInputBlocks?: readonly SessionInputBlock[]
): ExtractedBotMentionRef[] {
  const seen = new Set<string>();
  const refs: ExtractedBotMentionRef[] = [];

  const pushRef = (rawBotId: string | undefined, rawLabel?: string) => {
    if (refs.length >= MAX_MENTIONED_BOTS) return;
    const botId = rawBotId?.trim();
    if (!botId || seen.has(botId)) return;
    seen.add(botId);
    const label = rawLabel?.trim();
    refs.push({
      botId: botId as BotId,
      ...(label ? { label } : {}),
    });
  };

  const spanSources =
    authoredInputBlocks && authoredInputBlocks.length > 0 ? authoredInputBlocks : inputBlocks;
  for (const block of spanSources) {
    if (block.type !== 'text' || !Array.isArray(block.spans)) continue;
    for (const span of block.spans) {
      if (span.kind !== 'bot' || !span.target) continue;
      pushRef(span.target, span.label);
    }
  }

  for (const block of inputBlocks) {
    if (block.type !== 'text' || !block.text) continue;
    BOT_MENTION_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = BOT_MENTION_TOKEN_RE.exec(block.text)) !== null) {
      pushRef(match[2], match[1]);
      if (refs.length >= MAX_MENTIONED_BOTS) break;
    }
  }

  return refs;
}

/**
 * Resolves a concise, purely factual `<bot_mentions>` prompt header describing
 * each authorized Bot mentioned in the current turn and the exact tool/ID used
 * to reach it. Returns `undefined` when no authorized Bots are mentioned or when
 * the session is a background/external Bot context (`trigger`, `collab_request`,
 * or `channel`).
 */
export async function resolveBotMentionsPromptHeader(args: {
  readonly repo: LoroRepo;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly ownMeta?: SessionMeta | null;
  readonly requesterUserId?: string;
  readonly inputBlocks: readonly SessionInputBlock[];
  readonly authoredInputBlocks?: readonly SessionInputBlock[];
  readonly listSessionMetas?: () => Promise<readonly SessionMeta[]>;
  readonly resolveUserDisplayName?: (userId: string) => Promise<string | undefined>;
}): Promise<string | undefined> {
  const {
    repo,
    workspaceId,
    sessionId,
    requesterUserId,
    inputBlocks,
    authoredInputBlocks,
    listSessionMetas,
    resolveUserDisplayName,
  } = args;

  const normalizedRequester = requesterUserId?.trim();
  if (!normalizedRequester) return undefined;

  const refs = extractBotMentionRefsFromInputBlocks(inputBlocks, authoredInputBlocks);
  if (refs.length === 0) return undefined;

  const ownMeta =
    args.ownMeta !== undefined
      ? (args.ownMeta ?? undefined)
      : await getAliveDocMeta<SessionMeta>({ repo }, getSessionRoomId(sessionId)).catch(
          () => undefined
        );
  if (isBotBackgroundContextSession(ownMeta)) {
    return undefined;
  }

  const flockSnapshot = await withWorkspaceFlockRead(
    repo,
    workspaceId,
    (flock) => {
      const callerBot = readWorkspaceBotForSessionFromFlock(flock, ownMeta);
      const mentionedBots = new Map<BotId, WorkspaceBot>();
      for (const ref of refs) {
        const bot = readWorkspaceBotFromFlock(flock, ref.botId);
        if (bot) mentionedBots.set(ref.botId, bot);
      }
      return { callerBot, mentionedBots };
    },
    null
  );
  if (!flockSnapshot) return undefined;
  const { callerBot, mentionedBots } = flockSnapshot;
  const isOwnPrimaryBot = Boolean(
    callerBot &&
    !callerBot.isArchived &&
    callerBot.kind === 'primary' &&
    callerBot.ownerUserId === normalizedRequester &&
    verifyWorkspaceBotOwnership(callerBot, workspaceId)
  );

  let cachedSessionMetas: readonly SessionMeta[] | undefined;
  const getSessionMetas = async (): Promise<readonly SessionMeta[]> => {
    if (!listSessionMetas) return [];
    cachedSessionMetas ??= await listSessionMetas().catch(() => []);
    return cachedSessionMetas;
  };

  const lines: string[] = [];
  for (const ref of refs) {
    const bot = mentionedBots.get(ref.botId);
    if (!bot || bot.isArchived) continue;
    if (!canReadWorkspaceBot(bot, normalizedRequester)) continue;
    if (!verifyWorkspaceBotOwnership(bot, workspaceId)) continue;

    const displayLabel = sanitizeInline(ref.label || bot.name);
    const botName = sanitizeInline(bot.name);
    const descPart = bot.description?.trim()
      ? ` (${sanitizeInline(bot.description.trim(), 120)})`
      : '';

    if (bot.ownerUserId === normalizedRequester) {
      if (bot.activeSessionId === sessionId) {
        lines.push(
          `- [Bot: ${displayLabel} (botId: ${bot.id})] — This Bot (current conversation).`
        );
      } else {
        const kindLabel = bot.kind === 'primary' ? 'Primary Bot' : 'Specialist Bot';
        lines.push(
          `- [Bot: ${displayLabel} (botId: ${bot.id})] — Your ${kindLabel}${descPart} (sessionId: "${bot.activeSessionId}"). Reach via \`lody_session_chat\` with \`sessionId: "${bot.activeSessionId}"\`.`
        );
      }
      continue;
    }

    if (bot.kind === 'primary') {
      if (!isOwnPrimaryBot) {
        continue;
      }
      const ownerName = resolveUserDisplayName
        ? await resolveUserDisplayName(bot.ownerUserId).catch(() => undefined)
        : undefined;
      const ownerPart = ownerName ? `, owner: "${sanitizeInline(ownerName)}"` : '';
      lines.push(
        `- [Bot: ${displayLabel} (botId: ${bot.id})] — Colleague's Primary Bot (bot name: "${botName}"${ownerPart}). Private conversation is not directly accessible. Reach via \`lody_bot_request\` with \`action: "send"\`, \`targetBotId: "${bot.id}"\`, \`prompt\`, and optional \`kind\` (\`"notify"\` delivers a notice without starting their assistant; \`"request"\` runs only after the owner allows it).`
      );
      continue;
    }

    const ownerName = resolveUserDisplayName
      ? await resolveUserDisplayName(bot.ownerUserId).catch(() => undefined)
      : undefined;
    const ownerPart = ownerName ? `, owner: "${sanitizeInline(ownerName)}"` : '';
    const memberSession = findBotMemberChatSession(
      await getSessionMetas(),
      bot,
      normalizedRequester
    );
    if (isOwnPrimaryBot) {
      const memberSessionPart = memberSession
        ? `; or \`lody_session_chat\` with \`sessionId: "${memberSession.id}"\``
        : '';
      lines.push(
        `- [Bot: ${displayLabel} (botId: ${bot.id})] — Shared Team Bot (name: "${botName}"${ownerPart})${descPart}. Reach via \`lody_bot_request\` with \`action: "send"\`, \`targetBotId: "${bot.id}"\`, \`prompt\`, and optional \`kind\` (\`"notify"\` or \`"request"\`)${memberSessionPart}.`
      );
    } else if (memberSession) {
      lines.push(
        `- [Bot: ${displayLabel} (botId: ${bot.id})] — Shared Team Bot (name: "${botName}"${ownerPart})${descPart} (sessionId: "${memberSession.id}"). Reach via \`lody_session_chat\` with \`sessionId: "${memberSession.id}"\`.`
      );
    } else {
      lines.push(
        `- [Bot: ${displayLabel} (botId: ${bot.id})] — Shared Team Bot (name: "${botName}"${ownerPart})${descPart}. No direct conversation exists yet; the user can open this Team Bot once to start one, or message it from their Primary Bot.`
      );
    }
  }

  if (lines.length === 0) return undefined;
  return ['<bot_mentions>', ...lines, '</bot_mentions>'].join('\n');
}
