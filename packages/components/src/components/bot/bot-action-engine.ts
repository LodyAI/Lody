import {
  BOT_CARD_DISMISSED_ACTION_ID,
  BOT_CLIENT_COMMANDS,
  computeBotActionDedupKey,
  extractActionLinkedSessionIds,
  extractLinkedSessionIdsFromText,
  formatBotAnchorId,
  isBotCardStaleFromChildActivity,
  isHumanOrLegacyMessageAuthor,
  matchUserMessageToOpenBotCards,
  normalizeBotActionResolutions,
  normalizeBotProactiveCard,
  normalizeSessionTurnInputConfig,
  parseBotCollabResultWakePrompt,
  parseBotTriggerWakePrompt,
  parseBotWatchdogWakePrompt,
  type ChildSessionActivityCursorSnapshot,
  type BotActionResolution,
  type BotActionSpec,
  type BotCardKind,
  type BotReplyRef,
  type MessageContent,
  type OpenBotCardCandidate,
  type SessionHistory,
  type SessionHistoryParsed,
  type SessionId,
  type SessionPullRequestView,
} from '@lody/shared';
import { parseHistoryItemsForRender } from '@/components/ai-gui/build-chat-stream-items';
import type { ChatStreamItem } from '@/components/ai-gui/view';
import type { BotTaskBoardRow } from './bot-task-board-model';

type BotTranslateFn = (key: string, fallback: string, options?: Record<string, unknown>) => string;

type BotActionLiveState = 'ready' | 'running' | 'completed' | 'disabled' | 'dismissed';

export type ResolvedBotAction = {
  readonly spec: BotActionSpec;
  readonly dedupKey: string;
  readonly liveState: BotActionLiveState;
  readonly displayLabel: string;
  readonly wasChosen?: boolean;
  readonly statusBadgeLabel?: string;
};

export const BOT_CUSTOM_FEEDBACK_ACTION_ID = '__custom_feedback__';
export { BOT_CARD_DISMISSED_ACTION_ID };

export type ResolvedBotProactiveCard = {
  readonly kind: BotCardKind;
  readonly title: string;
  readonly summary?: string;
  readonly linkedTasks: readonly BotTaskBoardRow[];
  readonly actions: readonly ResolvedBotAction[];
  readonly chosenAction?: ResolvedBotAction;
  readonly customFeedbackSummary?: string;
  readonly isDismissed?: boolean;
};

export type BotActionCommandContext = {
  readonly coordinatorSessionId: SessionId;
  readonly turnId: string;
  readonly bubbleId: string;
  readonly bubbleBody: string;
  readonly bubbleReplyTo?: BotReplyRef;
  readonly activeThreadRootId?: string | null;
  readonly cardKind?: BotCardKind;
  readonly action: BotActionSpec;
  readonly tasks: ReadonlyMap<string, BotTaskBoardRow>;
};

type BotActionCommandResult = {
  readonly persistResolution?: boolean;
  readonly summary?: string;
} | void;

type BotActionCommandHandler = (
  params: Record<string, unknown> | undefined,
  ctx: BotActionCommandContext
) => Promise<BotActionCommandResult> | BotActionCommandResult;

export type BotActionCommandRegistry = {
  register(command: string, handler: BotActionCommandHandler): void;
  has(command: string): boolean;
  commands(): ReadonlySet<string>;
  execute(
    command: string,
    params: Record<string, unknown> | undefined,
    ctx: BotActionCommandContext
  ): Promise<BotActionCommandResult>;
};

export function createBotActionCommandRegistry(
  initial?: Record<string, BotActionCommandHandler>
): BotActionCommandRegistry {
  const map = new Map<string, BotActionCommandHandler>(Object.entries(initial ?? {}));
  return {
    register(command, handler) {
      map.set(command.trim(), handler);
    },
    has(command) {
      return map.has(command.trim());
    },
    commands() {
      return new Set(map.keys());
    },
    async execute(command, params, ctx) {
      const handler = map.get(command.trim());
      if (!handler) {
        throw new Error(`Unsupported coordinator action command: ${command}`);
      }
      return await handler(params, ctx);
    },
  };
}

export const BUILTIN_SUPPORTED_CLIENT_COMMANDS: ReadonlySet<string> = new Set(
  Object.values(BOT_CLIENT_COMMANDS)
);

export function formatBotBubbleKey(turnId: string, bubbleId: string): string {
  return `${turnId}\0${bubbleId}`;
}

export function extractBubbleLinkedSessionIds(
  entry: Pick<Extract<MessageContent, { type: 'bot_message' }>, 'card' | 'linkedSessionIds'> & {
    readonly body?: string;
  }
): SessionId[] {
  const out: SessionId[] = [];
  const seen = new Set<string>();
  const push = (id: SessionId | undefined) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  for (const id of entry.linkedSessionIds ?? []) push(id);
  if (entry.body) {
    for (const id of extractLinkedSessionIdsFromText(entry.body)) push(id);
  }
  if (entry.card?.summary) {
    for (const id of extractLinkedSessionIdsFromText(entry.card.summary)) push(id);
  }
  for (const id of extractActionLinkedSessionIds(entry.card?.actions)) push(id);
  return out;
}

export function readParamString(
  params: Record<string, unknown> | undefined,
  key: string
): string | undefined {
  const value = params?.[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (key === 'sessionId') {
    return extractLinkedSessionIdsFromText(trimmed)[0] ?? trimmed;
  }
  return trimmed;
}

export function findMatchedPr(
  task: BotTaskBoardRow | undefined,
  explicitUrl: string | undefined
): SessionPullRequestView | undefined {
  if (!explicitUrl) return undefined;
  const target = explicitUrl.toLowerCase();
  return task?.pullRequests?.find((candidate) => candidate.url.trim().toLowerCase() === target);
}

function resolveSingleActionLiveStatus(args: {
  spec: BotActionSpec;
  dedupKey: string;
  cardKind?: BotCardKind;
  resolution: BotActionResolution | undefined;
  tasksById: ReadonlyMap<string, BotTaskBoardRow>;
  translate: BotTranslateFn;
}): { liveState: BotActionLiveState; displayLabel: string } {
  const { spec, dedupKey, cardKind, resolution, tasksById, translate } = args;
  if (resolution?.status === 'dismissed') {
    return { liveState: 'dismissed', displayLabel: spec.label };
  }

  const { intent } = spec;
  if (intent.kind === 'client_command') {
    const sid = readParamString(intent.params, 'sessionId');
    const explicitUrl =
      readParamString(intent.params, 'prUrl') ?? readParamString(intent.params, 'url');
    const task = sid ? tasksById.get(sid) : undefined;
    const matchedPr = findMatchedPr(task, explicitUrl);
    const pr = matchedPr ?? task?.pullRequest ?? null;
    const prLabel = pr && pr.number !== null ? `#${pr.number}` : 'PR';

    if (intent.command === BOT_CLIENT_COMMANDS.taskAccept) {
      if (task?.bucket === 'accepted' || task?.session?.isArchived) {
        return {
          liveState: 'completed',
          displayLabel: translate('bot.board.accepted', 'Accepted'),
        };
      }
    } else if (intent.command === BOT_CLIENT_COMMANDS.githubPrMerge) {
      if (pr?.status === 'merged') {
        return {
          liveState: 'completed',
          displayLabel: translate('bot.actions.state.prMerged', '{{pr}} merged', {
            pr: prLabel,
          }),
        };
      }
      if (pr?.status === 'closed') {
        return {
          liveState: 'disabled',
          displayLabel: translate('bot.actions.state.closed', 'Closed'),
        };
      }
      if (pr?.status === 'draft') {
        return { liveState: 'disabled', displayLabel: spec.label };
      }
    } else if (intent.command === BOT_CLIENT_COMMANDS.githubPrReady) {
      if (pr && pr.status !== 'draft') {
        return {
          liveState: 'completed',
          displayLabel:
            pr.status === 'merged'
              ? translate('bot.actions.state.prMerged', '{{pr}} merged', { pr: prLabel })
              : translate('bot.actions.state.ready', 'Ready for review'),
        };
      }
    } else if (intent.command === BOT_CLIENT_COMMANDS.githubPrClose) {
      if (pr?.status === 'closed') {
        return {
          liveState: 'completed',
          displayLabel: translate('bot.actions.state.closed', 'Closed'),
        };
      }
      if (pr?.status === 'merged') {
        return {
          liveState: 'completed',
          displayLabel: translate('bot.actions.state.prMerged', '{{pr}} merged', {
            pr: prLabel,
          }),
        };
      }
    }

    const isHandoffOpen =
      intent.command === BOT_CLIENT_COMMANDS.panelOpen &&
      (intent.params?.handoff === true || cardKind === 'handoff');
    if (
      (intent.command !== BOT_CLIENT_COMMANDS.panelOpen || isHandoffOpen) &&
      resolution?.status === 'executed'
    ) {
      return {
        liveState: 'completed',
        displayLabel: resolution.summary || spec.label,
      };
    }

    return { liveState: 'ready', displayLabel: spec.label };
  }

  if (intent.kind === 'session_dispatch') {
    const task = tasksById.get(intent.sessionId);
    const pr = task?.pullRequest ?? null;
    if (dedupKey === `pr.create:${intent.sessionId}` && pr) {
      const prLabel = pr.number !== null ? `#${pr.number}` : 'PR';
      return {
        liveState: 'completed',
        displayLabel: translate('bot.actions.state.prCreatedNum', '{{pr}} created', {
          pr: prLabel,
        }),
      };
    }
    if (intent.mode !== 'prefill' && resolution?.status === 'executed') {
      if (task?.bucket === 'working') {
        return {
          liveState: 'running',
          displayLabel: translate('bot.board.working', 'In progress'),
        };
      }
      return {
        liveState: 'completed',
        displayLabel: resolution.summary || spec.label,
      };
    }
    return { liveState: 'ready', displayLabel: spec.label };
  }

  if (intent.mode !== 'prefill' && resolution?.status === 'executed') {
    return {
      liveState: 'completed',
      displayLabel: resolution.summary || spec.label,
    };
  }
  return { liveState: 'ready', displayLabel: spec.label };
}

/**
 * Resolves a standalone proactive next-step or decision card authored by the
 * coordinator (`entry.card`), reconciling linked task
 * badges, live PR/diff state, and option execution status without attaching
 * fallback buttons onto plain chat bubbles.
 */
export function resolveBotProactiveCard(args: {
  entry: Pick<
    Extract<MessageContent, { type: 'bot_message' }>,
    'card' | 'actionResolutions' | 'linkedSessionIds'
  > & { readonly body?: string };
  tasksById: ReadonlyMap<string, BotTaskBoardRow>;
  supportedCommands?: ReadonlySet<string>;
  translate: BotTranslateFn;
}): ResolvedBotProactiveCard | null {
  const {
    entry,
    tasksById,
    supportedCommands = BUILTIN_SUPPORTED_CLIENT_COMMANDS,
    translate,
  } = args;

  const normalizedCard = normalizeBotProactiveCard(entry.card);
  if (!normalizedCard) return null;

  const rawActions = normalizedCard.actions;
  const resolutions = normalizeBotActionResolutions(entry.actionResolutions);
  const seenDedupKeys = new Set<string>();
  const resolvedActions: ResolvedBotAction[] = [];

  for (const spec of rawActions) {
    if (
      spec.intent.kind === 'client_command' &&
      !supportedCommands.has(spec.intent.command.trim())
    ) {
      continue;
    }
    const dedupKey = computeBotActionDedupKey(spec);
    if (seenDedupKeys.has(dedupKey)) continue;
    seenDedupKeys.add(dedupKey);

    const resolution = resolutions[spec.id];
    const { liveState, displayLabel } = resolveSingleActionLiveStatus({
      spec,
      dedupKey,
      cardKind: normalizedCard.kind,
      resolution,
      tasksById,
      translate,
    });
    if (liveState === 'dismissed') continue;

    const wasChosen = resolution?.status === 'executed';
    const statusBadgeLabel =
      liveState === 'running'
        ? translate('bot.board.working', 'In progress')
        : liveState === 'completed'
          ? displayLabel !== spec.label
            ? displayLabel
            : translate('bot.card.statusSelected', 'Selected')
          : undefined;

    resolvedActions.push({
      spec,
      dedupKey,
      liveState,
      displayLabel,
      wasChosen,
      statusBadgeLabel,
    });
  }

  const customFeedback = resolutions[BOT_CUSTOM_FEEDBACK_ACTION_ID];
  const isDismissed = resolutions[BOT_CARD_DISMISSED_ACTION_ID]?.status === 'dismissed';
  if (resolvedActions.length === 0 && !customFeedback) return null;

  const chosenAction =
    resolvedActions.find((item) => item.wasChosen) ??
    (resolvedActions.length > 0 && resolvedActions.every((item) => item.liveState === 'completed')
      ? resolvedActions[0]
      : undefined);

  const linkedIds = [
    ...(normalizedCard.workItemId ? [normalizedCard.workItemId as SessionId] : []),
    ...extractBubbleLinkedSessionIds(entry),
  ];
  const linkedTasks: BotTaskBoardRow[] = [];
  const seenWorkItemIds = new Set<string>();
  for (const sid of linkedIds) {
    const task = tasksById.get(sid);
    if (!task) continue;
    const groupKey = task.workItemId || task.session?.id || sid;
    if (seenWorkItemIds.has(groupKey)) continue;
    seenWorkItemIds.add(groupKey);
    linkedTasks.push(task);
  }

  return {
    kind: normalizedCard.kind ?? 'next_step',
    title: normalizedCard.title,
    summary: normalizedCard.summary,
    linkedTasks,
    actions: resolvedActions,
    chosenAction,
    customFeedbackSummary:
      customFeedback?.status === 'executed' ? customFeedback.summary : undefined,
    isDismissed,
  };
}

/**
 * Identifies unchosen proactive cards (`turnId\0bubbleId`) that have been
 * superseded by a subsequent user message in the composer or by newer
 * coordinator delegation to the same task, so outdated open cards hide
 * automatically once the user gives new instructions.
 */
export function buildSupersededBotCardKeys(args: {
  items: readonly ChatStreamItem[];
  tasksById?: ReadonlyMap<string, BotTaskBoardRow>;
  hasPendingLocalUserMessage?: boolean;
}): ReadonlySet<string> {
  const { items, tasksById, hasPendingLocalUserMessage = false } = args;
  const superseded = new Set<string>();
  let openCards: OpenBotCardCandidate[] = [];
  let lastAssistantTurnId: string | undefined;

  for (const streamItem of items) {
    if (streamItem.type !== 'message') continue;
    const msg = streamItem.message;

    if (msg.role === 'assistant') {
      lastAssistantTurnId = msg.id;
      for (const entry of msg.items) {
        if (entry.type !== 'bot_message') continue;
        const normalizedCard = normalizeBotProactiveCard(entry.card);
        if (!normalizedCard) continue;

        const actions = normalizedCard.actions;
        const resolutions = normalizeBotActionResolutions(entry.actionResolutions);
        const alreadyChosen =
          resolutions[BOT_CARD_DISMISSED_ACTION_ID]?.status === 'dismissed' ||
          Boolean(resolutions[BOT_CUSTOM_FEEDBACK_ACTION_ID]?.status === 'executed') ||
          actions.some((act) => {
            const st = resolutions[act.id]?.status;
            return st === 'executed' || st === 'dismissed';
          });
        if (alreadyChosen) continue;

        const bubbleKey = formatBotBubbleKey(msg.id, entry.id);
        const linkedIds = [
          ...(normalizedCard.workItemId ? [normalizedCard.workItemId as SessionId] : []),
          ...extractBubbleLinkedSessionIds(entry),
        ];
        const taskNumbers: number[] = [];
        const taskTitles: string[] = [];
        const prNumbers: number[] = [];
        const sessionCursors: ChildSessionActivityCursorSnapshot[] = [];
        const seenCursorIds = new Set<string>();
        if (tasksById) {
          for (const sid of linkedIds) {
            const task = tasksById.get(sid);
            if (!task) continue;
            if (task.taskNumber !== null && !taskNumbers.includes(task.taskNumber)) {
              taskNumbers.push(task.taskNumber);
            }
            const groupTitle = task.workItemTitle?.trim() || task.session?.title?.trim();
            if (groupTitle && !taskTitles.includes(groupTitle)) {
              taskTitles.push(groupTitle);
            }
            const prs =
              task.pullRequests && task.pullRequests.length > 0
                ? task.pullRequests
                : task.pullRequest
                  ? [task.pullRequest]
                  : [];
            for (const pr of prs) {
              if (pr.number !== null && pr.number !== undefined && !prNumbers.includes(pr.number)) {
                prNumbers.push(pr.number);
              }
            }
            const members =
              task.members && task.members.length > 0
                ? task.members
                : task.session
                  ? [{ session: task.session, latestMessageAt: task.latestMessageAt }]
                  : [];
            for (const member of members) {
              if (seenCursorIds.has(member.session.id)) continue;
              seenCursorIds.add(member.session.id);
              sessionCursors.push({
                id: member.session.id,
                latestUserMsgId: member.session.latestUserMsgId,
                latestMessageAt: member.latestMessageAt,
              });
            }
          }
          if (normalizedCard?.snapshotTurnBySession) {
            for (const snapSid of Object.keys(normalizedCard.snapshotTurnBySession)) {
              if (seenCursorIds.has(snapSid)) continue;
              const snapTask = tasksById.get(snapSid);
              if (!snapTask) continue;
              const matchedMember = snapTask.members?.find((m) => m.session.id === snapSid);
              const targetSession = matchedMember?.session ?? snapTask.session;
              if (!targetSession) continue;
              seenCursorIds.add(snapSid);
              sessionCursors.push({
                id: snapSid,
                latestUserMsgId: targetSession.latestUserMsgId,
                latestMessageAt: matchedMember?.latestMessageAt ?? snapTask.latestMessageAt,
              });
            }
          }
          if (
            isBotCardStaleFromChildActivity({
              snapshotTurnBySession: normalizedCard?.snapshotTurnBySession,
              cardCreatedAt: entry.createdAt,
              linkedSessions: sessionCursors,
              isAlreadyChosen: false,
            })
          ) {
            superseded.add(bubbleKey);
            continue;
          }
        }

        openCards.push({
          key: bubbleKey,
          turnId: msg.id,
          bubbleId: entry.id,
          threadRootId: entry.replyTo?.threadRootId,
          cardTitle: normalizedCard?.title ?? '',
          cardSummary: normalizedCard?.summary,
          bubbleBody: entry.body,
          actionTexts: actions.flatMap((a) =>
            a.description ? [a.label, a.description] : [a.label]
          ),
          linkedSessionIds: linkedIds,
          taskNumbers,
          taskTitles,
          prNumbers,
        });
      }
      continue;
    }

    if (msg.role === 'user' && openCards.length > 0) {
      if (!isHumanOrLegacyMessageAuthor(msg.author)) {
        continue;
      }
      const textParts: string[] = [];
      for (const part of msg.items) {
        if (part.type === 'text' && part.text.trim()) {
          textParts.push(part.text.trim());
        }
      }
      const config = normalizeSessionTurnInputConfig(msg.inputConfig);
      const userText = textParts.join('\n\n') || config?.prompt?.trim() || '';
      if (
        parseBotWatchdogWakePrompt(userText) ||
        parseBotCollabResultWakePrompt(userText) ||
        parseBotTriggerWakePrompt(userText)
      ) {
        continue;
      }
      const replyTo = config?.replyTo;
      const markedOpenCards = openCards.map((c) => ({
        ...c,
        isImmediatelyPrecedingTurn: c.turnId === lastAssistantTurnId,
      }));
      const matched = new Set(
        matchUserMessageToOpenBotCards({
          text: userText,
          replyToTargetTurnId: replyTo?.target.turnId,
          replyToTargetBubbleId:
            replyTo?.target.kind === 'bot_bubble' ? replyTo.target.bubbleId : undefined,
          replyToThreadRootId: replyTo?.threadRootId,
          openCards: markedOpenCards,
        })
      );
      if (matched.size > 0) {
        for (const key of matched) superseded.add(key);
        openCards = openCards.filter((c) => !matched.has(c.key));
      }
      lastAssistantTurnId = undefined;
      continue;
    }

    if (msg.role === 'system' && openCards.length > 0) {
      const progressedSessions = new Set<string>();
      for (const sysItem of msg.items) {
        if (sysItem.type === 'operation_progress') {
          for (const targetItem of sysItem.items) {
            progressedSessions.add(targetItem.target.sessionId);
          }
        }
      }
      if (progressedSessions.size > 0) {
        openCards = openCards.filter((c) => {
          const sids = c.linkedSessionIds ?? [];
          if (sids.length > 0 && sids.every((sid) => progressedSessions.has(sid))) {
            superseded.add(c.key);
            return false;
          }
          return true;
        });
      }
    }
  }

  if (hasPendingLocalUserMessage && openCards.length > 0) {
    const preceding = openCards.filter((c) => c.turnId === lastAssistantTurnId);
    if (preceding.length === 1) {
      superseded.add(preceding[0]!.key);
    } else if (openCards.length === 1) {
      superseded.add(openCards[0]!.key);
    }
  }

  return superseded;
}

export type PendingBotDecisionItem = {
  readonly key: string;
  readonly turnId: string;
  readonly bubbleId: string;
  readonly anchorId: string;
  readonly bubbleBody: string;
  readonly bubbleReplyTo?: BotReplyRef;
  readonly createdAt?: number;
  readonly card: ResolvedBotProactiveCard;
};

export function streamItemsFromBotHistory(
  sessionId: SessionId,
  history: readonly (SessionHistory | SessionHistoryParsed)[]
): ChatStreamItem[] {
  return history.map((raw, index) => {
    const parsedItems = parseHistoryItemsForRender(raw.items);
    const message: SessionHistoryParsed = {
      ...(raw as SessionHistoryParsed),
      items: parsedItems,
      read: raw.read ?? false,
    };
    return {
      type: 'message' as const,
      sessionId,
      message,
      turnIndex: index,
    };
  });
}

/**
 * Collects all unresolved coordinator conversation decisions across `items`,
 * including standalone coordinator questions/proposals that have zero child
 * conversations, while excluding already-chosen, dismissed, custom-replied,
 * or causally superseded items.
 */
export function collectPendingBotDecisions(args: {
  items: readonly ChatStreamItem[];
  supersededCardKeys: ReadonlySet<string>;
  tasksById: ReadonlyMap<string, BotTaskBoardRow>;
  supportedCommands?: ReadonlySet<string>;
  activeThreadRootId?: string | null;
  translate: BotTranslateFn;
}): PendingBotDecisionItem[] {
  const {
    items,
    supersededCardKeys,
    tasksById,
    supportedCommands,
    activeThreadRootId = null,
    translate,
  } = args;
  const out: PendingBotDecisionItem[] = [];

  for (const streamItem of items) {
    if (streamItem.type !== 'message' || streamItem.message.role !== 'assistant') continue;
    const msg = streamItem.message;
    for (const entry of msg.items) {
      if (entry.type !== 'bot_message') continue;
      if (activeThreadRootId) {
        const anchor = formatBotAnchorId({
          kind: 'bot_bubble',
          turnId: msg.id,
          bubbleId: entry.id,
        });
        if (anchor !== activeThreadRootId && entry.replyTo?.threadRootId !== activeThreadRootId) {
          continue;
        }
      }
      const key = formatBotBubbleKey(msg.id, entry.id);
      if (supersededCardKeys.has(key)) continue;

      const card = resolveBotProactiveCard({
        entry,
        tasksById,
        supportedCommands,
        translate,
      });
      if (!card) continue;
      if (card.isDismissed || card.chosenAction || card.customFeedbackSummary) continue;
      const actionable = card.actions.some(
        (act) => act.liveState === 'ready' || act.liveState === 'running'
      );
      if (!actionable) continue;

      const trimmedBody = entry.body.trim();
      const fallbackBody = [card.title, card.summary].filter(Boolean).join('\n\n');

      out.push({
        key,
        turnId: msg.id,
        bubbleId: entry.id,
        anchorId: formatBotAnchorId({
          kind: 'bot_bubble',
          turnId: msg.id,
          bubbleId: entry.id,
        }),
        bubbleBody: trimmedBody || fallbackBody,
        bubbleReplyTo: entry.replyTo,
        createdAt: entry.createdAt,
        card,
      });
    }
  }

  return out;
}
