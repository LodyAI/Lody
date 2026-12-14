import {
  BOT_CARD_DISMISSED_ACTION_ID,
  BOT_CLIENT_COMMANDS,
  computeBotActionDedupKey,
  extractActionLinkedSessionIds,
  extractLinkedSessionIdsFromText,
  formatBotAnchorId,
  hasWorkspaceChanges,
  isBotCardStaleFromChildActivity,
  matchUserMessageToOpenBotCards,
  normalizeBotActionResolutions,
  normalizeBotActionSpecs,
  normalizeBotProactiveCard,
  normalizeSessionTurnInputConfig,
  type ChildSessionActivityCursorSnapshot,
  type BotActionResolution,
  type BotActionSpec,
  type BotCardKind,
  type BotReplyRef,
  type GitHubMergeMethod,
  type MessageContent,
  type OpenBotCardCandidate,
  type SessionHistory,
  type SessionHistoryParsed,
  type SessionId,
  type SessionPullRequestView,
} from '@lody/shared';
import { parseHistoryItemsForRender } from '@/components/ai-gui/build-chat-stream-items';
import type { ChatStreamItem } from '@/components/ai-gui/view';
import {
  hasMultiplePullRequestRepos,
  resolveOwnerSessionForPullRequest,
  type BotTaskBoardRow,
} from './bot-task-board-model';

export type BotTranslateFn = (
  key: string,
  fallback: string,
  options?: Record<string, unknown>
) => string;

export type BotActionRuleContext = {
  readonly turnId: string;
  readonly bubbleId: string;
  readonly body: string;
  readonly eligibleTasks: readonly BotTaskBoardRow[];
  readonly preferredMergeMethod: GitHubMergeMethod;
  readonly translate: BotTranslateFn;
};

export type BotActionRuleProvider = {
  readonly id: string;
  produce(ctx: BotActionRuleContext): readonly BotActionSpec[];
};

export type BotActionLiveState = 'ready' | 'running' | 'completed' | 'disabled' | 'dismissed';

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

export type BotActionCommandResult = {
  readonly persistResolution?: boolean;
  readonly summary?: string;
} | void;

export type BotActionCommandHandler = (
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
  entry: Extract<MessageContent, { type: 'bot_message' }>
): SessionId[] {
  const out: SessionId[] = [];
  const seen = new Set<string>();
  const push = (id: SessionId | undefined) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  for (const id of entry.linkedSessionIds ?? []) push(id);
  for (const id of extractLinkedSessionIdsFromText(entry.body)) push(id);
  if (entry.card?.summary) {
    for (const id of extractLinkedSessionIdsFromText(entry.card.summary)) push(id);
  }
  for (const id of extractActionLinkedSessionIds(entry.card?.actions)) push(id);
  for (const id of extractActionLinkedSessionIds(entry.actions)) push(id);
  return out;
}

/**
 * Computes for each linked child `sessionId` the latest `bot_message`
 * bubble key (`turnId\0bubbleId`) in the stream that mentions it, so built-in
 * deterministic rules attach only to the freshest bubble per task rather than
 * repeating on every historical scrollback bubble.
 */
export function buildLatestBotBubbleByTaskId(
  items: readonly ChatStreamItem[]
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const item of items) {
    if (item.type !== 'message' || item.message.role !== 'assistant') continue;
    for (const entry of item.message.items) {
      if (entry.type !== 'bot_message') continue;
      const bubbleKey = formatBotBubbleKey(item.message.id, entry.id);
      for (const sessionId of extractBubbleLinkedSessionIds(entry)) {
        map.set(sessionId, bubbleKey);
      }
    }
  }
  return map;
}

function formatTaskTag(row: BotTaskBoardRow): string | null {
  return row.taskNumber !== null ? `T${row.taskNumber}` : null;
}

function readParamString(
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

function formatPrRuleLabel(pr: SessionPullRequestView, showRepoPrefix: boolean): string {
  const numPart = pr.number !== null ? `#${pr.number}` : 'PR';
  if (!showRepoPrefix || !pr.repoFullName) return numPart;
  const shortRepo = pr.repoFullName.split('/')[1]?.trim() || pr.repoFullName.trim();
  return shortRepo ? `${shortRepo} ${numPart}` : numPart;
}

export const prWorkflowRuleProvider: BotActionRuleProvider = {
  id: 'pr-workflow',
  produce(ctx) {
    const actions: BotActionSpec[] = [];
    for (const task of ctx.eligibleTasks) {
      if (!task.session) continue;
      const sid = task.session.id;
      const taskTag = formatTaskTag(task);
      const prs =
        task.pullRequests && task.pullRequests.length > 0
          ? task.pullRequests
          : task.pullRequest
            ? [task.pullRequest]
            : [];
      if (prs.length > 0) {
        const showRepo = hasMultiplePullRequestRepos(prs);
        const multiPr = prs.length > 1;
        for (const pr of prs) {
          const ownerSid = resolveOwnerSessionForPullRequest(task, pr.url);
          const keySuffix = multiPr ? `${ownerSid}:${pr.url}` : sid;
          const prLabel = formatPrRuleLabel(pr, showRepo);
          if (pr.status === 'draft') {
            actions.push({
              id: `rule:pr-ready:${keySuffix}`,
              label: ctx.translate('bot.actions.markPrReady', 'Mark {{pr}} ready', {
                pr: prLabel,
              }),
              tone: 'primary',
              icon: 'git-pull-request',
              dedupKey: `pr.ready:${keySuffix}`,
              source: 'rule',
              intent: {
                kind: 'client_command',
                command: BOT_CLIENT_COMMANDS.githubPrReady,
                params: { sessionId: ownerSid, prUrl: pr.url },
              },
            });
            actions.push({
              id: `rule:pr-open:${keySuffix}`,
              label: ctx.translate('bot.actions.viewPr', 'View {{pr}}', { pr: prLabel }),
              tone: 'default',
              icon: 'external-link',
              dedupKey: `panel.open:pr:${keySuffix}`,
              source: 'rule',
              intent: {
                kind: 'client_command',
                command: BOT_CLIENT_COMMANDS.panelOpen,
                params: { target: 'pr', sessionId: ownerSid, url: pr.url },
              },
            });
          } else if (pr.status === 'open') {
            if (pr.state?.m === 'd') {
              actions.push({
                id: `rule:pr-conflicts:${keySuffix}`,
                label: ctx.translate('bot.actions.resolveConflicts', 'Resolve {{pr}} conflicts', {
                  pr: prLabel,
                }),
                tone: 'primary',
                icon: 'play',
                dedupKey: `pr.resolve_conflicts:${keySuffix}`,
                source: 'rule',
                intent: {
                  kind: 'session_dispatch',
                  sessionId: ownerSid as SessionId,
                  mode: 'send',
                  prompt: ctx.translate(
                    'bot.actions.prompts.resolveConflicts',
                    'Resolve the merge conflicts on this pull request, verify checks pass, and push the updated branch.'
                  ),
                },
              });
            } else if (pr.state?.s === 'f' || pr.state?.s === 'e' || pr.state?.m === 'u') {
              actions.push({
                id: `rule:pr-fix-ci:${keySuffix}`,
                label: ctx.translate('bot.actions.fixCi', 'Fix {{pr}} CI', { pr: prLabel }),
                tone: 'primary',
                icon: 'play',
                dedupKey: `pr.fix_ci:${keySuffix}`,
                source: 'rule',
                intent: {
                  kind: 'session_dispatch',
                  sessionId: ownerSid as SessionId,
                  mode: 'send',
                  prompt: ctx.translate(
                    'bot.actions.prompts.fixCi',
                    'Investigate and fix the failing CI checks on this pull request, then push the fix.'
                  ),
                },
              });
            } else if (pr.readiness === 'y') {
              actions.push({
                id: `rule:pr-merge:${keySuffix}`,
                label: ctx.translate('bot.actions.mergePr', 'Merge {{pr}}', {
                  pr: prLabel,
                }),
                tone: 'primary',
                icon: 'git-merge',
                dedupKey: `pr.merge:${keySuffix}`,
                source: 'rule',
                intent: {
                  kind: 'client_command',
                  command: BOT_CLIENT_COMMANDS.githubPrMerge,
                  params: {
                    sessionId: ownerSid,
                    prUrl: pr.url,
                    method: ctx.preferredMergeMethod,
                  },
                },
              });
            }
            actions.push({
              id: `rule:pr-open:${keySuffix}`,
              label: ctx.translate('bot.actions.viewPr', 'View {{pr}}', { pr: prLabel }),
              tone: 'default',
              icon: 'git-pull-request',
              dedupKey: `panel.open:pr:${keySuffix}`,
              source: 'rule',
              intent: {
                kind: 'client_command',
                command: BOT_CLIENT_COMMANDS.panelOpen,
                params: { target: 'pr', sessionId: ownerSid, url: pr.url },
              },
            });
          }
        }
      } else if (
        task.bucket === 'review' &&
        hasWorkspaceChanges(task.session.diffStats?.allChange) &&
        (task.session.project?.kind === 'github' || Boolean(task.session.repoFullName?.trim()))
      ) {
        actions.push({
          id: `rule:pr-create:${sid}`,
          label: taskTag
            ? ctx.translate('bot.actions.createPrForTask', 'Create PR ({{task}})', {
                task: taskTag,
              })
            : ctx.translate('bot.actions.createPr', 'Create PR'),
          tone: 'primary',
          icon: 'git-pull-request',
          dedupKey: `pr.create:${sid}`,
          source: 'rule',
          intent: {
            kind: 'session_dispatch',
            sessionId: sid,
            mode: 'send',
            prompt: ctx.translate(
              'bot.actions.prompts.createPr',
              'Commit any remaining changes if needed, push the branch, and create a pull request summarizing the changes.'
            ),
          },
        });
      }
    }
    return actions;
  },
};

export const needsYouRuleProvider: BotActionRuleProvider = {
  id: 'needs-you',
  produce(ctx) {
    const actions: BotActionSpec[] = [];
    for (const task of ctx.eligibleTasks) {
      if (task.bucket !== 'needsYou' || !task.session) continue;
      const sid = task.session.id;
      const taskTag = formatTaskTag(task);
      actions.push({
        id: `rule:needs-you:${sid}`,
        label: taskTag
          ? ctx.translate('bot.actions.respondInTask', 'Respond in {{task}}', {
              task: taskTag,
            })
          : ctx.translate('bot.actions.openTask', 'Open conversation'),
        tone: 'primary',
        icon: 'message-square',
        dedupKey: `panel.open:session:${sid}`,
        source: 'rule',
        intent: {
          kind: 'client_command',
          command: BOT_CLIENT_COMMANDS.panelOpen,
          params: { target: 'session', sessionId: sid },
        },
      });
    }
    return actions;
  },
};

export const taskReviewAcceptRuleProvider: BotActionRuleProvider = {
  id: 'task-review-accept',
  produce(ctx) {
    const actions: BotActionSpec[] = [];
    for (const task of ctx.eligibleTasks) {
      if (task.bucket !== 'review' || !task.session) continue;
      const sid = task.session.id;
      const taskTag = formatTaskTag(task);
      actions.push({
        id: `rule:task-accept:${sid}`,
        label: taskTag
          ? ctx.translate('bot.actions.acceptTask', 'Accept {{task}}', { task: taskTag })
          : ctx.translate('bot.board.accept', 'Accept'),
        tone: 'default',
        icon: 'check',
        dedupKey: `task.accept:${sid}`,
        source: 'rule',
        intent: {
          kind: 'client_command',
          command: BOT_CLIENT_COMMANDS.taskAccept,
          params:
            task.members && task.members.length > 1
              ? { sessionId: sid, sessionIds: task.members.map((m) => m.session.id) }
              : { sessionId: sid },
        },
      });
      if (!task.pullRequest) {
        actions.push({
          id: `rule:task-open:${sid}`,
          label: taskTag
            ? ctx.translate('bot.actions.reviewTask', 'Review {{task}}', { task: taskTag })
            : ctx.translate('bot.actions.openTask', 'Open conversation'),
          tone: 'default',
          icon: 'external-link',
          dedupKey: `panel.open:session:${sid}`,
          source: 'rule',
          intent: {
            kind: 'client_command',
            command: BOT_CLIENT_COMMANDS.panelOpen,
            params: { target: 'session', sessionId: sid },
          },
        });
      }
    }
    return actions;
  },
};

export const DEFAULT_BOT_RULE_PROVIDERS: readonly BotActionRuleProvider[] = [
  prWorkflowRuleProvider,
  needsYouRuleProvider,
  taskReviewAcceptRuleProvider,
];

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
    const matchedPr = explicitUrl
      ? task?.pullRequests?.find(
          (candidate) => candidate.url.trim().toLowerCase() === explicitUrl.toLowerCase()
        )
      : undefined;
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
 * Merges agent-authored actions with deterministic rule-provider actions using
 * semantic deduplication (`agent` wins over `rule`), filters unsupported future
 * client commands, and reconciles every button against live `SessionMeta` state.
 */
export function resolveBotBubbleActions(args: {
  turnId: string;
  entry: Extract<MessageContent, { type: 'bot_message' }>;
  tasksById: ReadonlyMap<string, BotTaskBoardRow>;
  latestBubbleByTaskId?: ReadonlyMap<string, string>;
  preferredMergeMethod?: GitHubMergeMethod;
  ruleProviders?: readonly BotActionRuleProvider[];
  supportedCommands?: ReadonlySet<string>;
  translate: BotTranslateFn;
  maxActions?: number;
}): ResolvedBotAction[] {
  const {
    turnId,
    entry,
    tasksById,
    latestBubbleByTaskId,
    preferredMergeMethod = 'squash',
    ruleProviders = DEFAULT_BOT_RULE_PROVIDERS,
    supportedCommands = BUILTIN_SUPPORTED_CLIENT_COMMANDS,
    translate,
    maxActions = 5,
  } = args;

  const bubbleKey = formatBotBubbleKey(turnId, entry.id);
  const linkedIds = extractBubbleLinkedSessionIds(entry);
  const eligibleTasks: BotTaskBoardRow[] = [];
  for (const sid of linkedIds) {
    if (latestBubbleByTaskId && latestBubbleByTaskId.get(sid) !== bubbleKey) continue;
    const task = tasksById.get(sid);
    if (task) eligibleTasks.push(task);
  }

  const agentSpecs = normalizeBotActionSpecs(entry.actions);
  const ruleSpecs: BotActionSpec[] = [];
  if (eligibleTasks.length > 0) {
    const ruleCtx: BotActionRuleContext = {
      turnId,
      bubbleId: entry.id,
      body: entry.body,
      eligibleTasks,
      preferredMergeMethod,
      translate,
    };
    for (const provider of ruleProviders) {
      for (const spec of provider.produce(ruleCtx)) {
        ruleSpecs.push(spec);
      }
    }
  }

  if (agentSpecs.length === 0 && ruleSpecs.length === 0) return [];

  const resolutions = normalizeBotActionResolutions(entry.actionResolutions);
  const seenDedupKeys = new Set<string>();
  const resolved: ResolvedBotAction[] = [];

  for (const spec of [...agentSpecs, ...ruleSpecs]) {
    if (resolved.length >= maxActions) break;
    if (
      spec.intent.kind === 'client_command' &&
      !supportedCommands.has(spec.intent.command.trim())
    ) {
      continue;
    }
    const dedupKey = computeBotActionDedupKey(spec);
    if (seenDedupKeys.has(dedupKey)) continue;
    seenDedupKeys.add(dedupKey);

    const { liveState, displayLabel } = resolveSingleActionLiveStatus({
      spec,
      dedupKey,
      resolution: resolutions[spec.id],
      tasksById,
      translate,
    });
    if (liveState === 'dismissed') continue;

    resolved.push({
      spec,
      dedupKey,
      liveState,
      displayLabel,
    });
  }

  return resolved;
}

/**
 * Resolves a standalone proactive next-step or decision card authored by the
 * coordinator (`entry.card` or legacy `entry.actions`), reconciling linked task
 * badges, live PR/diff state, and option execution status without attaching
 * fallback buttons onto plain chat bubbles.
 */
export function resolveBotProactiveCard(args: {
  entry: Extract<MessageContent, { type: 'bot_message' }>;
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
  const legacyActions = normalizedCard ? [] : normalizeBotActionSpecs(entry.actions);
  if (!normalizedCard && legacyActions.length === 0) return null;

  const rawActions = normalizedCard ? normalizedCard.actions : legacyActions;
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
      cardKind: normalizedCard?.kind,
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
    ...(normalizedCard?.workItemId ? [normalizedCard.workItemId as SessionId] : []),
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
    kind: normalizedCard?.kind ?? 'next_step',
    title: normalizedCard?.title ?? translate('bot.card.defaultTitle', 'Suggested next steps'),
    summary: normalizedCard?.summary,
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
        const legacyActions = normalizedCard ? [] : normalizeBotActionSpecs(entry.actions);
        if (!normalizedCard && legacyActions.length === 0) continue;

        const actions = normalizedCard ? normalizedCard.actions : legacyActions;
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
          ...(normalizedCard?.workItemId ? [normalizedCard.workItemId as SessionId] : []),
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
      const textParts: string[] = [];
      for (const part of msg.items) {
        if (part.type === 'text' && part.text.trim()) {
          textParts.push(part.text.trim());
        }
      }
      const config = normalizeSessionTurnInputConfig(msg.inputConfig);
      const userText = textParts.join('\n\n') || config?.prompt?.trim() || '';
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
