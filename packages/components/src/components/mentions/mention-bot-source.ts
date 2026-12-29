import * as React from 'react';
import { useAtomValue } from 'jotai';
import {
  listMentionableWorkspaceBots,
  type BotId,
  type BotMentionScope,
  type TextRewrite,
  type WorkspaceBot,
} from '@lody/shared';
import { botModeFeatureEnabledAtom } from '@/atoms/settings';
import { resolveWorkspaceMemberDisplayName } from '@/components/bot/bot-collab-request-send';
import {
  hydrateSlugMentionsFromText,
  type HydratedMentions,
} from '@/components/mentions/mention-hydration';
import { rankMentionCandidates } from '@/components/mentions/mention-rank';
import { useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';

/**
 * Bot `@` mentions.
 *
 * Follows the exact same committed-range contract as Agent Role and Session mentions:
 * - The composer displays a readable `@<slug>` token (for a colleague's Primary Bot,
 *   derived from the colleague's display name so teammates never need to memorize a
 *   personal Bot's custom name).
 * - The committed range carries the immutable `BotId` (`value`), so renaming a Bot
 *   or colleague can never hijack delivery.
 * - Before send, `buildBotMentionRewrites` expands the token to
 *   `[Bot: <label> (botId: <id>)]` and records a frozen `MessageTextSpan` (`kind: 'bot'`)
 *   so the transcript paints the user's chip cleanly and direct `@Colleague` send paths
 *   can deterministically inspect the exact target `BotId`.
 */
export type BotMentionItem = {
  /** Whitespace-free token written after `@`. */
  slug: string;
  /** Committed range payload: immutable `BotId`. */
  value: BotId;
  /** Primary display label in the menu (colleague's name for Primary Bots, Bot name for Specialist Bots). */
  label: string;
  /** Colleague or owner display name when resolved from the workspace member directory. */
  ownerName?: string;
  /** True for another member's Primary Bot (discoverable + `@` request with approval, never direct chat). */
  isColleaguePrimary: boolean;
  /** True for another member's workspace-shared Team Bot. */
  isSharedSpecialist: boolean;
  bot: WorkspaceBot;
};

/**
 * Converts a display name (including CJK or ASCII names) into a whitespace-free
 * `@` mention token without stripping non-ASCII letters.
 */
export const toBotMentionSlug = (raw: string): string => {
  const cleaned = raw
    .trim()
    .replace(/^@+/, '')
    .replace(/[\s/\\:?#[\]()'"`<>]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || 'bot';
};

export const buildBotMentionItems = (
  bots: readonly WorkspaceBot[],
  currentUserId: string | null | undefined,
  memberNameByUserId?: ReadonlyMap<string, string>,
  options?: { excludeBotId?: BotId | null; scope?: BotMentionScope }
): BotMentionItem[] => {
  const scope = options?.scope ?? 'all';
  if (scope === 'none') return [];
  const mentionable = listMentionableWorkspaceBots(bots, currentUserId, {
    excludeBotId: options?.excludeBotId,
    includeOwnPrimary: scope === 'direct',
    includeColleaguePrimary: scope === 'all',
  });
  const usedSlugs = new Set<string>();
  const items: BotMentionItem[] = [];

  for (const bot of mentionable) {
    const isOwner = Boolean(currentUserId && bot.ownerUserId === currentUserId);
    const isColleaguePrimary = !isOwner && bot.kind === 'primary';
    const isSharedSpecialist = !isOwner && bot.kind === 'specialist';
    const ownerName = memberNameByUserId?.get(bot.ownerUserId)?.trim() || undefined;
    const label = isColleaguePrimary ? ownerName || bot.name : bot.name;

    const baseSlug = toBotMentionSlug(label);
    let slug = baseSlug;
    let suffix = 2;
    while (usedSlugs.has(slug.toLowerCase())) {
      slug = `${baseSlug}-${suffix}`;
      suffix += 1;
    }
    usedSlugs.add(slug.toLowerCase());

    items.push({
      slug,
      value: bot.id,
      label,
      ...(ownerName ? { ownerName } : {}),
      isColleaguePrimary,
      isSharedSpecialist,
      bot,
    });
  }

  return items;
};

export const selectBotMentionCandidates = (
  items: readonly BotMentionItem[],
  term: string,
  limit = items.length
): BotMentionItem[] =>
  rankMentionCandidates(items, term, {
    limit,
    fields: (item) =>
      [item.slug, item.label, item.bot.name, item.ownerName].filter((s): s is string => Boolean(s)),
  });

const EMPTY_BOT_MENTION_ITEMS: BotMentionItem[] = [];

export function useBotMentionItems(
  options?:
    | BotId
    | null
    | {
        readonly enabled?: boolean;
        readonly scope?: BotMentionScope;
        readonly excludeBotId?: BotId | null;
      }
): BotMentionItem[] {
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const { allBots } = useWorkspaceBotsCatalog();
  const { members } = useWorkspaceMembers();
  const currentUserId = useWorkspaceLocalAccountId();
  const scope: BotMentionScope =
    typeof options === 'object' && options !== null
      ? (options.scope ?? (options.enabled === false ? 'none' : 'all'))
      : 'all';
  const excludeBotId =
    typeof options === 'object' && options !== null
      ? (options.excludeBotId ?? null)
      : (options ?? null);

  return React.useMemo(() => {
    if (!botModeEnabled || scope === 'none') return EMPTY_BOT_MENTION_ITEMS;
    const memberNameByUserId = new Map<string, string>();
    for (const member of members) {
      const display = resolveWorkspaceMemberDisplayName([member], member.userId);
      if (member.userId && display) {
        memberNameByUserId.set(member.userId, display);
      }
    }
    return buildBotMentionItems(allBots, currentUserId, memberNameByUserId, {
      excludeBotId,
      scope,
    });
  }, [allBots, botModeEnabled, currentUserId, excludeBotId, members, scope]);
}

export const buildBotMentionPrompt = (bot: { id: BotId; name: string }, label: string): string => {
  const safeLabel = (label || bot.name).replace(/[\r\n[\]()]+/g, ' ').trim() || bot.name;
  return `[Bot: ${safeLabel} (botId: ${bot.id})]`;
};

export const buildBotMentionRewrites = (
  text: string,
  mentions: readonly { start: number; end: number; kind?: string; value: string }[],
  items: readonly BotMentionItem[]
): TextRewrite[] => {
  const rewrites: TextRewrite[] = [];
  for (const mention of mentions) {
    if (mention.kind !== 'bot' || !mention.value) continue;
    const item = items.find((candidate) => candidate.value === mention.value);
    const label = text.slice(mention.start, mention.end).replace(/^@/, '');
    if (!item || !label) continue;
    rewrites.push({
      start: mention.start,
      end: mention.end,
      replacement: buildBotMentionPrompt(item.bot, item.label),
      span: {
        kind: 'bot',
        label,
        target: item.value,
      },
    });
  }
  return rewrites;
};

export const hydrateBotMentionsFromText = (
  text: string,
  items: readonly BotMentionItem[],
  knownFileTokens?: ReadonlySet<string>
): HydratedMentions =>
  hydrateSlugMentionsFromText({
    text,
    slugToValue: new Map(items.map((item) => [item.slug, item.value])),
    kind: 'bot',
    knownFileTokens,
  });
