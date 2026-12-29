import type { ComponentType } from 'react';
import type { TFunction } from 'i18next';
import {
  describeMcpServer,
  getAgentRoleEmoji,
  type AcpCommandSummary,
  type LodyMachinePresenceResources,
  type McpServerId,
} from '@lody/shared';
import {
  Bot,
  Box,
  Brain,
  CircleSlash2,
  Clock,
  Cloud,
  Ellipsis,
  Folder,
  Folders,
  Gauge,
  GitBranch,
  Github,
  Lightbulb,
  Monitor,
  Moon,
  Paperclip,
  Play,
  Plug,
  Power,
  RefreshCw,
  ScrollText,
  Shield,
  SlidersHorizontal,
  Terminal,
  User,
  Zap,
} from 'lucide-react';
import type {
  MentionCandidate,
  MentionCategorySources,
} from '@/components/mentions/mention-registry';
import type { AcpSessionSelectOption } from '@/components/shared/acp-session-select';
import { summarizeMachineResources } from '@/components/shared/machine-resource-summary';
import {
  canSleepCloudMachineDisplayState,
  canWakeCloudMachineDisplayState,
  formatCloudMachineDisplayStateLabel,
  formatCloudMachineDisplayStateShortLabel,
  formatCloudMachineShapeCompactLabel,
} from '@/lib/cloud-machines';
import {
  cleanSlashSearchTerm,
  compareSlashMatchRanks,
  normalizeSlashSearchTerm,
  rankSlashMatch,
  scoreSlashFuzzy,
  type SlashMatchRank,
} from '@/lib/command-slash-search';
import { GitLabIcon } from '@/lib/git-host-presentation';
import {
  buildAgentQuotaDisplayWindows,
  formatUsageSummaryLine,
  type AgentQuotaSummary,
  type QuotaTone,
} from '@/lib/session-usage';
import type { SlashHubScope, StaticSlashHubScope } from '@/lib/slash-hub-trigger';
import { getSlashHubUsageKey, type SlashHubUsageScores } from '@/lib/slash-hub-usage';
import { buildSessionActionCatalog, type SessionActionCatalog } from './slash-hub-session-actions';
import type {
  SlashHubAgentOption,
  SlashHubCloudMachinePower,
  SlashHubController,
  SlashHubMachineOption,
  SlashHubProjectOption,
  SlashHubRoleItem,
} from './slash-hub-types';

export type SlashHubIconComponent = ComponentType<{
  size?: number | string;
  strokeWidth?: number | string;
  'aria-hidden'?: boolean | 'true' | 'false';
}>;

type SlashHubMenuItemBase = {
  id: string;
  label: string;
  searchToken: string;
  keywords?: string | readonly string[];
  description?: string;
  searchDescription?: string;
  descriptionTone?: 'normal' | 'warning' | 'critical';
  selected?: boolean;
  trailingText?: string;
  weeklyQuota?: { usedPercent: number; tone: QuotaTone };
  reserveCheckSlot?: boolean;
};

export type SelectableSlashHubMenuItem =
  | (SlashHubMenuItemBase & {
      kind: 'scope';
      disabled?: false;
      icon: SlashHubIconComponent;
      targetScope: SlashHubScope;
    })
  | (SlashHubMenuItemBase & {
      kind: 'action';
      disabled?: false;
      icon: SlashHubIconComponent;
      keepOpenOnEnter?: boolean;
      isConfigMutation?: boolean;
      onExecute: () => void;
    })
  | (SlashHubMenuItemBase & {
      kind: 'role';
      disabled?: false;
      icon: SlashHubIconComponent;
      iconEmoji?: string;
      isConfigMutation: true;
      roleItem: SlashHubRoleItem;
    })
  | (SlashHubMenuItemBase & {
      kind: 'agent';
      disabled?: false;
      isConfigMutation: true;
      agentOption: SlashHubAgentOption;
      onExecute: () => void;
    })
  | (SlashHubMenuItemBase & {
      kind: 'machine';
      disabled?: false;
      icon: SlashHubIconComponent;
      isConfigMutation: true;
      machineOption: SlashHubMachineOption;
      onExecute: () => void;
    })
  | (SlashHubMenuItemBase & {
      kind: 'prompt';
      disabled?: false;
      icon: SlashHubIconComponent;
      promptCandidate: MentionCandidate;
    })
  | (SlashHubMenuItemBase & {
      kind: 'command';
      disabled?: false;
      icon: SlashHubIconComponent;
      commandSummary: AcpCommandSummary;
    });

export type DisabledSlashHubMenuItem =
  | (SlashHubMenuItemBase & {
      kind: 'scope';
      disabled: true;
      icon: SlashHubIconComponent;
      targetScope: SlashHubScope;
    })
  | (SlashHubMenuItemBase & {
      kind: 'action';
      disabled: true;
      icon: SlashHubIconComponent;
      keepOpenOnEnter?: boolean;
      isConfigMutation?: boolean;
      onExecute?: undefined;
    })
  | (SlashHubMenuItemBase & {
      kind: 'info';
      disabled: true;
      icon: SlashHubIconComponent;
    })
  | (SlashHubMenuItemBase & {
      kind: 'role';
      disabled: true;
      icon: SlashHubIconComponent;
      iconEmoji?: string;
      isConfigMutation: true;
      roleItem: SlashHubRoleItem;
    })
  | (SlashHubMenuItemBase & {
      kind: 'machine';
      disabled: true;
      icon: SlashHubIconComponent;
      isConfigMutation: true;
      machineOption: SlashHubMachineOption;
      onExecute?: undefined;
    })
  | (SlashHubMenuItemBase & {
      kind: 'prompt';
      disabled: true;
      icon: SlashHubIconComponent;
      promptCandidate: MentionCandidate;
    });

export type SlashHubMenuItem = SelectableSlashHubMenuItem | DisabledSlashHubMenuItem;

export function isSelectableSlashHubMenuItem(
  item: SlashHubMenuItem
): item is SelectableSlashHubMenuItem {
  return item.disabled !== true;
}

export type NonEmptyReadonlyArray<T> = readonly [T, ...T[]];

export type SelectableSlashHubEntry = {
  readonly index: number;
  readonly item: SelectableSlashHubMenuItem;
};

type SlashHubViewBase = {
  readonly scope: SlashHubScope | null;
  readonly title: string | null;
  readonly headerRight?: string | null;
};

export type SlashHubViewResult =
  | (SlashHubViewBase & {
      readonly hasSelectable: true;
      readonly items: NonEmptyReadonlyArray<SlashHubMenuItem>;
      readonly selectableEntries: NonEmptyReadonlyArray<SelectableSlashHubEntry>;
      /** Best match tier among selectable entries (0 = exact/unfiltered, 1 = prefix, 2 = word prefix, 3+ = substring/fuzzy). */
      readonly topMatchTier: number;
    })
  | (SlashHubViewBase & {
      readonly hasSelectable: false;
      readonly items: readonly DisabledSlashHubMenuItem[];
      readonly selectableEntries: readonly [];
      readonly topMatchTier: null;
    });

export function buildSlashHubViewResult(
  base: SlashHubViewBase,
  rawItems: readonly SlashHubMenuItem[],
  topMatchTier = 0
): SlashHubViewResult {
  const selectableEntries: SelectableSlashHubEntry[] = [];
  const disabledOnly: DisabledSlashHubMenuItem[] = [];
  for (let index = 0; index < rawItems.length; index += 1) {
    const item = rawItems[index]!;
    if (isSelectableSlashHubMenuItem(item)) {
      selectableEntries.push({ index, item });
    } else {
      disabledOnly.push(item);
    }
  }
  const [firstSelectable, ...restSelectable] = selectableEntries;
  const [firstItem, ...restItems] = rawItems;
  if (firstSelectable && firstItem) {
    return {
      ...base,
      hasSelectable: true,
      items: [firstItem, ...restItems],
      selectableEntries: [firstSelectable, ...restSelectable],
      topMatchTier,
    };
  }
  return {
    ...base,
    hasSelectable: false,
    items: disabledOnly,
    selectableEntries: [],
    topMatchTier: null,
  };
}

function resolveProjectOptionIcon(kind: SlashHubProjectOption['kind']): SlashHubIconComponent {
  switch (kind) {
    case 'github':
      return Github;
    case 'gitlab':
      return GitLabIcon;
    case 'group':
      return Folders;
    case 'none':
      return CircleSlash2;
    case 'local':
      return Folder;
  }
}

function formatCompactMachineHeaderResources(
  machineName: string | null | undefined,
  resources: LodyMachinePresenceResources | null | undefined,
  t: TFunction
): string | null {
  const parts: string[] = [];
  if (machineName) parts.push(machineName);
  if (resources) {
    const summary = summarizeMachineResources(resources);
    parts.push(`CPU ${summary.cpuPct}%`);
    if (resources.mt > 0) {
      parts.push(`RAM ${summary.memText}`);
    }
    if (summary.disk) {
      parts.push(
        `Disk ${summary.disk.freeText} ${t('chat.machineSelector.diskFreeSuffix', 'free')}`
      );
    }
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function formatMachineRowDesc(
  machine: SlashHubMachineOption,
  t: TFunction
): { text: string; tone?: 'normal' | 'warning' | 'critical' } {
  if (!machine.online) {
    return {
      text: machine.offlineLabel ?? t('chat.machineSelector.offline', 'Offline'),
      tone: 'normal',
    };
  }
  if (machine.resources) {
    const summary = summarizeMachineResources(machine.resources);
    if (summary.cpuTone !== 'normal' || summary.memTone !== 'normal') {
      return {
        text: t('slashHub.machine.highLoad', 'High load'),
        tone: 'warning',
      };
    }
  }
  const parts: string[] = [];
  if (machine.isLocal) {
    parts.push(t('chat.machineSelector.local', 'Local'));
  } else if (machine.cloud) {
    parts.push(formatCloudMachineShapeCompactLabel(machine.cloud.shape, t));
    parts.push(formatCloudMachineDisplayStateShortLabel(machine.cloud.displayState, t));
  }
  if (machine.agentQuotaSummaryText) {
    parts.push(machine.agentQuotaSummaryText);
  }
  return { text: parts.join(' · '), tone: 'normal' };
}

function formatAgentRowDesc(
  option: SlashHubAgentOption,
  t: TFunction
): { text?: string; tone?: 'normal' | 'warning' | 'critical' } {
  const weekly = option.quotaSummary?.weekly;
  if (weekly) {
    if (weekly.tone === 'critical') {
      return {
        text: t('slashHub.agent.lowWeeklyQuota', 'Near weekly limit'),
        tone: 'critical',
      };
    }
    if (weekly.tone === 'warning') {
      return {
        text: t('slashHub.agent.runningLow', 'High weekly usage'),
        tone: 'warning',
      };
    }
  }
  const plan = option.quotaSummary?.planName || option.quotaSummary?.limitName;
  return { text: plan ?? undefined, tone: 'normal' };
}

function formatMcpSummaryDesc(mcp: NonNullable<SlashHubController['mcp']>, t: TFunction): string {
  if (mcp.followDefault?.active) {
    return mcp.followDefault.detail
      ? `${t('slashHub.mcp.followDefault', 'Follow default')} · ${mcp.followDefault.detail}`
      : t('slashHub.mcp.followDefault', 'Follow default');
  }
  if (mcp.disableAll?.active) {
    return t('slashHub.mcp.disabledAll', 'All disabled');
  }
  const count = mcp.selectedIds.filter((id) => mcp.servers.some((s) => s.id === id)).length;
  if (count === 0) return t('session.mcp.selectedNone', 'No MCP servers selected');
  return t('session.mcp.selectedCount', '{{count}} selected', { count });
}

function buildRoleMenuItem(
  item: SlashHubRoleItem,
  controller: SlashHubController,
  t: TFunction
): SlashHubMenuItem {
  const descParts: string[] = [];
  if (item.selectable) {
    if (item.modelLabel) descParts.push(item.modelLabel);
    else if (item.agentConfig?.name) descParts.push(item.agentConfig.name);
    if (item.reasoningLabel) descParts.push(item.reasoningLabel);
    if (item.machineName) descParts.push(item.machineName);
  } else {
    if (item.machineName) descParts.push(item.machineName);
    descParts.push(
      item.unavailableReason ??
        (item.isCrossMachine
          ? t('slashHub.role.differentMachineUnavailable', 'Different machine (unavailable)')
          : t('slashHub.role.unavailable', 'Unavailable'))
    );
  }
  const weekly = item.selectable ? item.quotaSummary?.weekly : null;
  const activeRoleId = controller.roles?.activeRoleId ?? null;
  const common = {
    id: `role:${item.role.id}:${item.machineId}`,
    kind: 'role' as const,
    label: item.role.name,
    searchToken: item.role.name,
    keywords: [item.agentConfig?.name, item.modelLabel, item.machineName].filter(
      (entry): entry is string => Boolean(entry)
    ),
    description: descParts.join(' · '),
    icon: User,
    iconEmoji: getAgentRoleEmoji(item.role),
    selected: activeRoleId === item.role.id && item.machineId === controller.currentMachineId,
    weeklyQuota: weekly ? { usedPercent: weekly.usedPercent, tone: weekly.tone } : undefined,
    trailingText: !item.selectable ? '—' : undefined,
    isConfigMutation: true as const,
    roleItem: item,
  };
  return item.selectable ? common : { ...common, disabled: true };
}

function buildPromptMenuItem(candidate: MentionCandidate): SlashHubMenuItem {
  const common = {
    id: `prompt:${candidate.value}`,
    kind: 'prompt' as const,
    label: candidate.title,
    searchToken: candidate.label,
    description: candidate.hint,
    icon: ScrollText,
    promptCandidate: candidate,
  };
  return candidate.disabled ? { ...common, disabled: true } : common;
}

function buildCommandMenuItem(cmd: AcpCommandSummary): SlashHubMenuItem {
  const token = cmd.name.replace(/^\/+/, '');
  return {
    id: `command:${token}`,
    kind: 'command',
    label: `/${token}`,
    searchToken: token,
    description: cmd.description ?? undefined,
    icon: Terminal,
    commandSummary: cmd,
  };
}

function getPromptCandidates(
  source: MentionCategorySources['promptShortcut'] | undefined,
  term: string
): MentionCandidate[] {
  if (!source?.enabled) return [];
  return source.getCandidates(term, 50);
}

function rankKeywordCandidate(
  rawCandidate: string,
  rawQuery: string,
  normalizedTerm: string
): SlashMatchRank | null {
  const candidate = rawCandidate.trim();
  if (!candidate) return null;
  const lower = candidate.toLowerCase();
  const extraLength = lower.length - normalizedTerm.length;
  if (lower === normalizedTerm) {
    const fuzzy = scoreSlashFuzzy(candidate, rawQuery, normalizedTerm);
    return {
      tier: 1,
      field: 1,
      position: 0,
      gaps: 0,
      extraLength: 0,
      fuzzyScore: fuzzy?.fuzzyScore ?? 0,
    };
  }
  if (lower.startsWith(normalizedTerm)) {
    const fuzzy = scoreSlashFuzzy(candidate, rawQuery, normalizedTerm);
    return {
      tier: 2,
      field: 1,
      position: 0,
      gaps: 0,
      extraLength,
      fuzzyScore: fuzzy?.fuzzyScore ?? 0,
    };
  }
  const idx = lower.indexOf(normalizedTerm);
  if (idx !== -1) {
    const fuzzy = scoreSlashFuzzy(candidate, rawQuery, normalizedTerm);
    return {
      tier: 3,
      field: 1,
      position: idx,
      gaps: 0,
      extraLength,
      fuzzyScore: fuzzy?.fuzzyScore ?? 0,
    };
  }
  const fuzzy = scoreSlashFuzzy(candidate, rawQuery, normalizedTerm);
  return fuzzy ? { tier: 4, field: 1, ...fuzzy, extraLength } : null;
}

function rankKeywordAliases(
  keywords: string | readonly string[],
  rawTerm: string
): SlashMatchRank | null {
  const rawQuery = cleanSlashSearchTerm(rawTerm);
  const term = rawQuery.toLowerCase();
  if (!term) return null;
  let best: SlashMatchRank | null = null;
  const consider = (candidate: string) => {
    const rank = rankKeywordCandidate(candidate, rawQuery, term);
    if (rank && (!best || compareSlashMatchRanks(rank, best) < 0)) {
      best = rank;
    }
  };
  if (typeof keywords === 'string') {
    for (const token of keywords.split(/\s+/)) {
      consider(token);
    }
  } else {
    for (const phrase of keywords) {
      const trimmed = phrase.trim();
      if (!trimmed) continue;
      consider(trimmed);
      if (/\s/.test(trimmed)) {
        for (const token of trimmed.split(/\s+/)) {
          consider(token);
        }
      }
    }
  }
  return best;
}

function rankMenuItem(item: SlashHubMenuItem, rawQuery: string): SlashMatchRank | null {
  const base = rankSlashMatch(
    {
      token: item.searchToken,
      name: item.label,
      description: item.description,
    },
    rawQuery
  );
  const keywordRank = item.keywords ? rankKeywordAliases(item.keywords, rawQuery) : null;
  if (!base) return keywordRank;
  if (!keywordRank) return base;
  return compareSlashMatchRanks(base, keywordRank) <= 0 ? base : keywordRank;
}

/**
 * Pick frequency reorders rows only within one match tier, so the strict tier
 * order of `rankSlashMatch` (exact, prefix, word prefix, substring, fuzzy,
 * description) still holds. Among exact matches an ACP command leads however
 * often a same-named local item is picked: a typed `/status` stays the agent's.
 */
function compareRanksWithUsage(
  a: { item: SlashHubMenuItem; rank: SlashMatchRank },
  b: { item: SlashHubMenuItem; rank: SlashMatchRank },
  usageScores: SlashHubUsageScores | undefined
): number {
  if (a.rank.tier !== b.rank.tier) return a.rank.tier - b.rank.tier;
  if (a.rank.tier === 0) {
    const commandOrder = Number(b.item.kind === 'command') - Number(a.item.kind === 'command');
    if (commandOrder !== 0) return commandOrder;
  }
  if (usageScores) {
    const usageOrder =
      (usageScores.get(getSlashHubUsageKey(b.item.id)) ?? 0) -
      (usageScores.get(getSlashHubUsageKey(a.item.id)) ?? 0);
    if (usageOrder !== 0) return usageOrder;
  }
  return compareSlashMatchRanks(a.rank, b.rank);
}

function filterAndRankItems(
  items: readonly SlashHubMenuItem[],
  rawQuery: string,
  options?: { disabledLast?: 'always' | 'on-search'; usageScores?: SlashHubUsageScores }
): SlashHubMenuItem[] {
  const disabledLast = options?.disabledLast;
  const term = normalizeSlashSearchTerm(rawQuery);
  if (!term) {
    return disabledLast === 'always'
      ? [...items].sort((a, b) => Number(Boolean(a.disabled)) - Number(Boolean(b.disabled)))
      : [...items];
  }
  return items
    .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, rawQuery) }))
    .filter(
      (entry): entry is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } =>
        entry.rank !== null
    )
    .sort((a, b) => {
      if (disabledLast) {
        const disabledOrder = Number(Boolean(a.item.disabled)) - Number(Boolean(b.item.disabled));
        if (disabledOrder !== 0) return disabledOrder;
      }
      return compareRanksWithUsage(a, b, options?.usageScores) || a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

function buildScopeView(
  scope: SlashHubScope,
  title: string,
  rawItems: readonly SlashHubMenuItem[],
  rawQuery: string,
  options?: {
    headerRight?: string | null;
    disabledLast?: 'always' | 'on-search';
    skipFilter?: boolean;
    usageScores?: SlashHubUsageScores;
  }
): SlashHubViewResult {
  const items = options?.skipFilter
    ? [...rawItems]
    : filterAndRankItems(rawItems, rawQuery, {
        disabledLast: options?.disabledLast,
        usageScores: options?.usageScores,
      });
  return buildSlashHubViewResult(
    {
      scope,
      title,
      ...(options?.headerRight !== undefined ? { headerRight: options.headerRight } : {}),
    },
    items
  );
}

function buildAcpSelectOptionItems({
  idPrefix,
  icon,
  options,
  currentValue,
  locked = false,
  includeDescriptionAsKeywords = false,
  onSelect,
}: {
  idPrefix: string;
  icon: SlashHubIconComponent;
  options: readonly AcpSessionSelectOption[];
  currentValue: string | null;
  locked?: boolean;
  includeDescriptionAsKeywords?: boolean;
  onSelect: (value: string) => void;
}): SlashHubMenuItem[] {
  return options.map((opt) => {
    const common = {
      id: `${idPrefix}:${opt.value}`,
      kind: 'action' as const,
      label: opt.label,
      searchToken: opt.value,
      keywords: includeDescriptionAsKeywords ? opt.description : undefined,
      description: opt.description,
      icon,
      selected: opt.value === currentValue,
      reserveCheckSlot: true,
      isConfigMutation: true,
    };
    if (locked || opt.disabled) {
      return { ...common, disabled: true };
    }
    return { ...common, onExecute: () => onSelect(opt.value) };
  });
}

export function buildCloudMachinePowerItems(
  cloudMachine: SlashHubCloudMachinePower,
  t: TFunction
): SlashHubMenuItem[] {
  const { displayState, lifecycleState, machineName, onWake } = cloudMachine;
  const stateLabel = formatCloudMachineDisplayStateLabel(displayState, t);

  const canWakeNow = canWakeCloudMachineDisplayState(displayState, lifecycleState);
  const wakeDisabledReason = canWakeNow
    ? undefined
    : displayState === 'awake'
      ? t('slashHub.cloudMachine.alreadyRunning', 'Already running')
      : stateLabel;

  const isActivePower = canSleepCloudMachineDisplayState(displayState, lifecycleState);
  const sleepDisabledReason = !isActivePower
    ? displayState === 'asleep'
      ? t('slashHub.cloudMachine.alreadySleeping', 'Already sleeping')
      : stateLabel
    : !cloudMachine.canSleep
      ? t(
          'cloudMachines.errors.notAuthorized',
          'Only workspace admins can perform this cloud machine action.'
        )
      : undefined;

  const wakeCommon = {
    id: 'cloud:wake',
    kind: 'action' as const,
    label: t('slashHub.cloudMachine.wake', 'Wake cloud machine'),
    searchToken: 'wake',
    keywords: [
      ...'start boot resume power cloud machine wake 唤醒 启动 开机 huanxing qidong kaiji'.split(
        ' '
      ),
      machineName,
    ],
    description:
      wakeDisabledReason ??
      t('slashHub.cloudMachine.wakeDesc', 'Start {{machine}} now', { machine: machineName }),
    icon: Play,
  };

  const sleepCommon = {
    id: 'cloud:sleep',
    kind: 'action' as const,
    label: t('slashHub.cloudMachine.sleep', 'Sleep cloud machine'),
    searchToken: 'sleep',
    keywords: [
      ...'pause suspend sleep power cloud machine 休眠 暂停 挂起 xiumian zanting'.split(' '),
      machineName,
    ],
    description:
      sleepDisabledReason ??
      t('slashHub.cloudMachine.sleepDesc', 'Pause {{machine}} (disk preserved, auto-wakes)', {
        machine: machineName,
      }),
    icon: Moon,
  };

  const stopCommon = {
    id: 'cloud:stop',
    kind: 'action' as const,
    label: t('slashHub.cloudMachine.stop', 'Shut down cloud machine'),
    searchToken: 'shutdown',
    keywords: [
      ...'stop shutdown power off halt cloud machine 关机 停止 关闭 guanji tingzhi'.split(' '),
      machineName,
    ],
    description:
      sleepDisabledReason ??
      t('slashHub.cloudMachine.stopDesc', 'Stop {{machine}} compute instance (disk preserved)', {
        machine: machineName,
      }),
    icon: Power,
  };

  const canExecuteSleep = !sleepDisabledReason && cloudMachine.canSleep;
  return [
    canWakeNow
      ? { ...wakeCommon, onExecute: () => void onWake() }
      : { ...wakeCommon, disabled: true },
    canExecuteSleep
      ? { ...sleepCommon, onExecute: () => void cloudMachine.onSleep() }
      : { ...sleepCommon, disabled: true },
    canExecuteSleep
      ? { ...stopCommon, onExecute: () => void cloudMachine.onSleep() }
      : { ...stopCommon, disabled: true },
  ];
}

type ScopeResolverContext = {
  controller: SlashHubController;
  availableCommands?: readonly AcpCommandSummary[];
  promptShortcutSource?: MentionCategorySources['promptShortcut'];
  hasBodyText: boolean;
  term: string;
  rawQuery: string;
  sessionCatalog: SessionActionCatalog | null;
  t: TFunction;
};

type ScopeResolver = {
  title: (ctx: ScopeResolverContext) => string;
  headerRight?: (ctx: ScopeResolverContext) => string | null | undefined;
  disabledLast?: 'always' | 'on-search';
  skipFilter?: boolean;
  onEnter?: (controller: SlashHubController) => void;
  rootValueSearch?: {
    label: (ctx: ScopeResolverContext) => string;
    enabled?: (ctx: ScopeResolverContext) => boolean;
  };
  getItems: (ctx: ScopeResolverContext) => SlashHubMenuItem[];
};

const SCOPE_RESOLVERS: Record<StaticSlashHubScope, ScopeResolver> = {
  role: {
    title: ({ t }) => t('slashHub.root.role', 'Role'),
    headerRight: ({ t }) => t('slashHub.role.headerHint', 'Enter to switch · ⌥Enter to @mention'),
    disabledLast: 'always',
    getItems: ({ controller, t }) =>
      (controller.roles?.items ?? []).map((roleItem) => buildRoleMenuItem(roleItem, controller, t)),
  },
  agent: {
    title: ({ t }) => t('slashHub.root.agent', 'Agent'),
    headerRight: ({ controller, t }) =>
      formatCompactMachineHeaderResources(
        controller.currentMachineName,
        controller.currentMachineResources,
        t
      ),
    rootValueSearch: {
      label: ({ t }) => t('slashHub.root.agent', 'Agent'),
      enabled: ({ controller }) => Boolean(controller.agent && !controller.agent.locked),
    },
    getItems: ({ controller, t }) => {
      const opts = controller.agent?.options ?? [];
      const reserveCheckSlot =
        opts.some((opt) => opt.quotaSummary?.weekly != null) || opts.some((opt) => opt.selected);
      return opts.map((opt) => {
        const desc = formatAgentRowDesc(opt, t);
        const weekly = opt.quotaSummary?.weekly;
        return {
          id: `agent:${opt.config.id}:${opt.config.machineId}`,
          kind: 'agent',
          label: opt.config.name,
          searchToken: opt.config.name,
          keywords: `${opt.config.agentType} ${opt.config.cliType}`,
          description: desc.text,
          descriptionTone: desc.tone,
          selected: opt.selected,
          reserveCheckSlot,
          weeklyQuota: weekly ? { usedPercent: weekly.usedPercent, tone: weekly.tone } : undefined,
          isConfigMutation: true,
          agentOption: opt,
          onExecute: () =>
            controller.agent?.onSelect({
              agentId: opt.config.id,
              machineId: opt.config.machineId,
            }),
        };
      });
    },
  },
  machine: {
    title: ({ t }) => t('slashHub.root.machine', 'Machine'),
    disabledLast: 'always',
    headerRight: ({ controller, t }) => {
      const opts = controller.surface === 'new-chat' ? (controller.machines?.options ?? []) : [];
      const onlineCount = opts.filter((m) => m.online).length;
      const offlineCount = opts.length - onlineCount;
      return offlineCount > 0
        ? t('slashHub.machine.onlineOfflineCount', '{{online}} online · {{offline}} offline', {
            online: onlineCount,
            offline: offlineCount,
          })
        : t('slashHub.machine.onlineCount', '{{online}} online', { online: onlineCount });
    },
    rootValueSearch: {
      label: ({ t }) => t('slashHub.root.machine', 'Machine'),
      enabled: ({ controller }) =>
        controller.surface === 'new-chat' && Boolean(controller.machines),
    },
    getItems: ({ controller, t }) => {
      const opts = controller.surface === 'new-chat' ? (controller.machines?.options ?? []) : [];
      return opts.map((m) => {
        const desc = formatMachineRowDesc(m, t);
        const common = {
          id: `machine:${m.id}`,
          kind: 'machine' as const,
          label: m.name,
          searchToken: m.name,
          keywords: m.isLocal ? 'local' : m.cloud ? 'cloud' : '',
          description: desc.text,
          descriptionTone: desc.tone,
          icon: m.cloud ? Cloud : Monitor,
          selected: m.selected,
          reserveCheckSlot: true,
          isConfigMutation: true as const,
          machineOption: m,
        };
        if (!m.online || controller.surface !== 'new-chat') {
          return { ...common, disabled: true };
        }
        return { ...common, onExecute: () => controller.machines?.onSelect(m.id) };
      });
    },
  },
  model: {
    title: ({ t }) => t('slashHub.root.model', 'Model'),
    rootValueSearch: {
      label: ({ t }) => t('slashHub.root.model', 'Model'),
      enabled: ({ controller }) => Boolean(controller.model),
    },
    getItems: ({ controller }) =>
      buildAcpSelectOptionItems({
        idPrefix: 'model',
        icon: Box,
        options: controller.model?.options ?? [],
        currentValue: controller.model?.currentId ?? null,
        includeDescriptionAsKeywords: true,
        onSelect: (value) => controller.model?.onSelect(value),
      }),
  },
  reasoning: {
    title: ({ controller, t }) =>
      controller.reasoning?.label ?? t('slashHub.root.reasoning', 'Reasoning'),
    rootValueSearch: {
      label: ({ controller, t }) =>
        controller.reasoning?.label ?? t('slashHub.root.reasoning', 'Reasoning'),
      enabled: ({ controller }) => Boolean(controller.reasoning),
    },
    getItems: ({ controller }) =>
      buildAcpSelectOptionItems({
        idPrefix: 'reasoning',
        icon: Brain,
        options: controller.reasoning?.options ?? [],
        currentValue: controller.reasoning?.currentValue ?? null,
        onSelect: (value) => controller.reasoning?.onSelect(value),
      }),
  },
  project: {
    title: ({ t }) => t('slashHub.root.project', 'Project'),
    rootValueSearch: {
      label: ({ t }) => t('slashHub.root.project', 'Project'),
      enabled: ({ controller }) => controller.surface === 'new-chat' && Boolean(controller.project),
    },
    getItems: ({ controller }) => {
      if (controller.surface !== 'new-chat' || !controller.project) return [];
      const onSelect = controller.project.onSelect;
      return controller.project.options.map((opt) => ({
        id: `project:${opt.id}`,
        kind: 'action',
        label: opt.label,
        searchToken: opt.label,
        keywords: [
          opt.detail,
          opt.kind === 'github' ? 'github' : opt.kind === 'gitlab' ? 'gitlab' : undefined,
        ].filter((entry): entry is string => Boolean(entry)),
        description: opt.detail,
        icon: resolveProjectOptionIcon(opt.kind),
        selected: opt.selected,
        reserveCheckSlot: true,
        isConfigMutation: true,
        onExecute: () => onSelect(opt.id),
      }));
    },
  },
  branch: {
    title: ({ t }) => t('slashHub.root.branch', 'Branch'),
    rootValueSearch: {
      label: ({ t }) => t('slashHub.root.branch', 'Branch'),
      enabled: ({ controller }) => controller.surface === 'new-chat' && Boolean(controller.branch),
    },
    getItems: ({ controller }) => {
      if (controller.surface !== 'new-chat' || !controller.branch) return [];
      const onSelect = controller.branch.onSelect;
      return controller.branch.options.map((opt) => ({
        id: `branch:${opt.name}`,
        kind: 'action',
        label: opt.name,
        searchToken: opt.name,
        description: opt.detail,
        icon: GitBranch,
        selected: opt.selected,
        reserveCheckSlot: true,
        isConfigMutation: true,
        onExecute: () => onSelect(opt.name),
      }));
    },
  },
  permission: {
    title: ({ t }) => t('slashHub.root.permission', 'Permission'),
    rootValueSearch: {
      label: ({ t }) => t('slashHub.root.permission', 'Permission'),
      enabled: ({ controller }) =>
        Boolean(controller.permission && !controller.permission.lockedByRole),
    },
    getItems: ({ controller }) =>
      buildAcpSelectOptionItems({
        idPrefix: 'permission',
        icon: Shield,
        options: controller.permission?.options ?? [],
        currentValue: controller.permission?.currentValue ?? null,
        locked: Boolean(controller.permission?.lockedByRole),
        onSelect: (value) => controller.permission?.onSelect(value),
      }),
  },
  usage: {
    title: ({ t }) => t('slashHub.root.usage', 'Usage'),
    headerRight: ({ controller }) => {
      const summary = controller.usage?.summary ?? null;
      return summary?.planName ?? (summary?.isGemini ? 'Gemini' : null);
    },
    skipFilter: true,
    onEnter: (controller) => {
      void controller.usage?.onRefresh?.();
    },
    getItems: ({ controller, t }) => {
      const summary: AgentQuotaSummary | null = controller.usage?.summary ?? null;
      const items: SlashHubMenuItem[] = [];
      if (controller.usage?.onRefresh) {
        const onRefresh = controller.usage.onRefresh;
        items.push({
          id: 'usage:refresh',
          kind: 'action',
          label: t('slashHub.usage.refresh', 'Refresh quota'),
          searchToken: 'refresh',
          description: t('slashHub.usage.refreshDesc', 'Fetch latest usage from provider'),
          icon: RefreshCw,
          keepOpenOnEnter: true,
          onExecute: () => void onRefresh(),
        });
      }
      if (controller.usage?.contextUsedPercent != null) {
        items.push({
          id: 'usage:context',
          kind: 'info',
          label: t('sessions.usage.context', 'Context'),
          searchToken: 'context',
          description: t('sessions.usage.usedPercent', '{{percent}}% used', {
            percent: Math.round(controller.usage.contextUsedPercent),
          }),
          icon: Gauge,
          disabled: true,
        });
      }
      if (summary) {
        for (const row of buildAgentQuotaDisplayWindows(summary, t)) {
          items.push({
            id: `usage:${row.key}`,
            kind: 'info',
            label: row.label,
            searchToken: row.searchToken,
            description: t('sessions.usage.usedPercent', '{{percent}}% used', {
              percent: Math.round(row.window.usedPercent),
            }),
            descriptionTone: row.window.tone,
            icon: Gauge,
            weeklyQuota: {
              usedPercent: row.window.usedPercent,
              tone: row.window.tone,
            },
            disabled: true,
          });
        }
      }
      return items;
    },
  },
  'session-actions': {
    title: ({ t }) => t('slashHub.root.sessionActions', 'Conversation actions'),
    disabledLast: 'on-search',
    getItems: ({ sessionCatalog, term }) =>
      sessionCatalog ? (term ? sessionCatalog.searchableItems : sessionCatalog.menuItems) : [],
  },
  fork: {
    title: ({ t }) => t('sessions.forkSession', 'Fork session'),
    onEnter: (controller) => {
      if (
        controller.surface === 'session' &&
        controller.sessionActions &&
        !controller.sessionActions.isArchived
      ) {
        controller.sessionActions.fork?.onPrepare?.();
      }
    },
    getItems: ({ sessionCatalog }) => sessionCatalog?.byScope.fork ?? [],
  },
  automation: {
    title: ({ t }) => t('sessions.continuation.tweaks.title', '自动化设置'),
    getItems: ({ sessionCatalog }) => sessionCatalog?.byScope.automation ?? [],
  },
  share: {
    title: ({ t }) => t('sharing.manager.title', 'Share'),
    getItems: ({ sessionCatalog }) => sessionCatalog?.byScope.share ?? [],
  },
  copy: {
    title: ({ t }) => t('sessions.copy', 'Copy'),
    getItems: ({ sessionCatalog }) => sessionCatalog?.byScope.copy ?? [],
  },
  open: {
    title: ({ t }) => t('slashHub.session.openIn', 'Open in…'),
    getItems: ({ sessionCatalog }) => sessionCatalog?.byScope.open ?? [],
  },
  snooze: {
    title: ({ t }) => t('slashHub.session.snooze', 'Snooze'),
    getItems: ({ sessionCatalog }) => sessionCatalog?.byScope.snooze ?? [],
  },
  status: {
    title: ({ t }) => t('sessions.status.change', 'Change status'),
    getItems: ({ sessionCatalog }) => sessionCatalog?.byScope.status ?? [],
  },
  'cloud-machine': {
    title: ({ controller, t }) =>
      controller.cloudMachine?.machineName ?? t('slashHub.root.cloudMachine', 'Cloud machine'),
    headerRight: ({ controller, t }) =>
      controller.cloudMachine
        ? formatCloudMachineDisplayStateShortLabel(controller.cloudMachine.displayState, t)
        : null,
    disabledLast: 'on-search',
    getItems: ({ controller, t }) =>
      controller.cloudMachine ? buildCloudMachinePowerItems(controller.cloudMachine, t) : [],
  },
  mcp: {
    title: ({ t }) => t('slashHub.root.mcp', 'MCP'),
    headerRight: ({ controller, t }) => {
      const mcp = controller.mcp;
      const enabledCount = mcp
        ? mcp.selectedIds.filter((id) => mcp.servers.some((s) => s.id === id)).length
        : 0;
      return t('slashHub.mcp.headerHint', '{{count}} enabled · ⌘Enter done', {
        count: enabledCount,
      });
    },
    getItems: ({ controller, t }) => {
      const mcp = controller.mcp;
      if (!mcp) return [];
      const rawItems: SlashHubMenuItem[] = [];
      const selectedSet = new Set<McpServerId>(mcp.selectedIds);
      if (mcp.followDefault) {
        const followDefault = mcp.followDefault;
        rawItems.push({
          id: 'mcp:preset:follow-default',
          kind: 'action',
          label: t('slashHub.mcp.followDefault', 'Follow default'),
          searchToken: 'default',
          description: followDefault.detail,
          icon: Plug,
          selected: followDefault.active,
          trailingText: followDefault.active ? t('slashHub.toggle.on', 'On') : undefined,
          keepOpenOnEnter: true,
          isConfigMutation: true,
          onExecute: followDefault.onSelect,
        });
      }
      if (mcp.disableAll) {
        const disableAll = mcp.disableAll;
        rawItems.push({
          id: 'mcp:preset:disable-all',
          kind: 'action',
          label: disableAll.label ?? t('slashHub.mcp.disableAll', 'Disable all'),
          searchToken: 'disable-all',
          description: disableAll.hint,
          icon: Plug,
          selected: disableAll.active,
          trailingText: disableAll.active ? t('slashHub.toggle.on', 'On') : undefined,
          keepOpenOnEnter: true,
          isConfigMutation: true,
          onExecute: disableAll.onSelect,
        });
      }
      for (const server of mcp.servers) {
        const isSelected = selectedSet.has(server.id);
        const detail = describeMcpServer(server);
        rawItems.push({
          id: `mcp:server:${server.id}`,
          kind: 'action',
          label: server.name,
          searchToken: server.name,
          keywords: detail ? [detail] : undefined,
          description: detail || undefined,
          icon: Plug,
          selected: isSelected,
          trailingText: isSelected
            ? t('slashHub.toggle.on', 'On')
            : t('slashHub.toggle.off', 'Off'),
          keepOpenOnEnter: true,
          isConfigMutation: true,
          onExecute: () => {
            const next = isSelected
              ? mcp.selectedIds.filter((id) => id !== server.id)
              : [...mcp.selectedIds, server.id];
            mcp.onSelectedIdsChange(next);
          },
        });
      }
      return rawItems;
    },
  },
  prompts: {
    title: ({ t }) => t('slashHub.root.prompts', 'Prompts'),
    skipFilter: true,
    getItems: ({ promptShortcutSource, rawQuery }) =>
      getPromptCandidates(promptShortcutSource, rawQuery).map(buildPromptMenuItem),
  },
  commands: {
    title: ({ t }) => t('slashHub.root.commands', 'Commands'),
    getItems: ({ availableCommands, hasBodyText }) =>
      (hasBodyText ? [] : (availableCommands ?? [])).map(buildCommandMenuItem),
  },
};

const ROOT_VALUE_SEARCH_SCOPES: ReadonlyArray<StaticSlashHubScope> = [
  'agent',
  'model',
  'reasoning',
  'machine',
  'project',
  'branch',
  'permission',
];

export function invokeSlashHubScopeEnter(
  scope: SlashHubScope,
  controller: SlashHubController
): void {
  if (scope.startsWith('config:')) return;
  SCOPE_RESOLVERS[scope as StaticSlashHubScope].onEnter?.(controller);
}

function buildRootItems({
  controller,
  availableCommands,
  promptShortcutSource,
  hasBodyText,
  sessionCatalog,
  t,
}: {
  controller: SlashHubController;
  availableCommands?: readonly AcpCommandSummary[];
  promptShortcutSource?: MentionCategorySources['promptShortcut'];
  hasBodyText: boolean;
  sessionCatalog: SessionActionCatalog | null;
  t: TFunction;
}): SlashHubMenuItem[] {
  const items: SlashHubMenuItem[] = [];

  const pushRoleItem = () => {
    if (controller.roles && controller.roles.items.length > 0) {
      items.push({
        id: 'cat:role',
        kind: 'scope',
        label: t('slashHub.root.role', 'Role'),
        searchToken: 'role',
        keywords: 'roles agent role preset 角色 智能体角色 juese',
        description:
          controller.roles.activeRoleName ?? t('slashHub.root.roleDesc', 'Switch to an Agent Role'),
        icon: User,
        targetScope: 'role',
      });
    }
  };

  const pushAgentItem = () => {
    if (
      controller.agent &&
      (controller.agent.options.length > 0 || controller.agent.currentConfig)
    ) {
      const selectedAgentOpt = controller.agent.options.find((opt) => opt.selected);
      const weekly = selectedAgentOpt?.quotaSummary?.weekly ?? controller.usage?.summary?.weekly;
      const agentCommon = {
        id: 'cat:agent',
        kind: 'scope' as const,
        label: t('slashHub.root.agent', 'Agent'),
        searchToken: 'agent',
        keywords: 'harness provider cli 智能体 代理 zhinengti daili',
        description:
          controller.agent.currentConfig?.name ?? t('slashHub.root.agentDesc', 'Choose an agent'),
        icon: Bot,
        targetScope: 'agent' as const,
        weeklyQuota: weekly ? { usedPercent: weekly.usedPercent, tone: weekly.tone } : undefined,
      };
      items.push(controller.agent.locked ? { ...agentCommon, disabled: true } : agentCommon);
    }
  };

  const pushCloudMachineItem = () => {
    if (controller.cloudMachine) {
      const cm = controller.cloudMachine;
      items.push({
        id: 'cat:cloud-machine',
        kind: 'scope',
        label: t('slashHub.root.cloudMachine', 'Cloud machine'),
        searchToken: 'cloud',
        keywords: [
          ...'cloud machine power wake start sleep pause stop shutdown 云端机器 云机器 唤醒 休眠 关机 yunduan yunduanjiqi huanxing xiumian guanji'.split(
            ' '
          ),
          cm.machineName,
        ],
        description: `${cm.machineName} · ${formatCloudMachineDisplayStateShortLabel(cm.displayState, t)}`,
        icon: Cloud,
        targetScope: 'cloud-machine',
      });
    }
  };

  if (controller.surface === 'new-chat') {
    pushRoleItem();
    pushAgentItem();
  }

  if (controller.model && controller.model.options.length > 0) {
    items.push({
      id: 'cat:model',
      kind: 'scope',
      label: t('slashHub.root.model', 'Model'),
      searchToken: 'model',
      keywords: 'llm 模型 moxing',
      description: controller.model.currentLabel ?? t('slashHub.root.modelDesc', 'Choose a model'),
      icon: Box,
      targetScope: 'model',
    });
  }

  if (controller.reasoning && controller.reasoning.options.length > 0) {
    items.push({
      id: 'cat:reasoning',
      kind: 'scope',
      label: t('slashHub.root.reasoning', 'Reasoning'),
      searchToken: 'reasoning',
      keywords: 'effort thinking 推理 思考 tuili sikao',
      description: controller.reasoning.currentLabel ?? undefined,
      icon: Brain,
      targetScope: 'reasoning',
    });
  }

  if (controller.surface === 'session') {
    pushAgentItem();
  }

  if (
    controller.usage &&
    (controller.usage.summary ||
      controller.usage.onRefresh ||
      controller.usage.contextUsedPercent != null)
  ) {
    const summaryLine = formatUsageSummaryLine(controller.usage.summary, t);
    items.push({
      id: 'cat:usage',
      kind: 'scope',
      label: t('slashHub.root.usage', 'Usage'),
      searchToken: 'usage',
      keywords: 'quota limits rate 用量 额度 配额 yongliang edu peie',
      description: summaryLine ?? t('slashHub.root.usageDesc', 'View & refresh quota'),
      icon: Gauge,
      targetScope: 'usage',
    });
  }

  if (controller.surface === 'new-chat') {
    if (controller.machines && controller.machines.options.length > 0) {
      const desc = formatCompactMachineHeaderResources(
        controller.currentMachineName,
        controller.currentMachineResources,
        t
      );
      items.push({
        id: 'cat:machine',
        kind: 'scope',
        label: t('slashHub.root.machine', 'Machine'),
        searchToken: 'machine',
        keywords: 'host computer cloud 机器 设备 主机 jiqi shebei',
        description: desc ?? t('slashHub.root.machineDesc', 'Choose a machine'),
        icon: Monitor,
        targetScope: 'machine',
      });
    }

    pushCloudMachineItem();

    if (controller.project && controller.project.options.length > 0) {
      const selectedProject = controller.project.options.find((p) => p.selected);
      const projectDescParts = [
        controller.project.currentLabel ?? t('slashHub.project.none', 'No project'),
        controller.project.currentBranchLabel,
      ].filter(Boolean);
      items.push({
        id: 'cat:project',
        kind: 'scope',
        label: t('slashHub.root.project', 'Project'),
        searchToken: 'project',
        keywords: 'folder repo repository directory workdir 项目 仓库 目录 xiangmu cangku',
        description: projectDescParts.join(' · '),
        icon:
          selectedProject && selectedProject.kind !== 'none'
            ? resolveProjectOptionIcon(selectedProject.kind)
            : Folder,
        targetScope: 'project',
      });
    }

    if (controller.branch && controller.branch.options.length > 0) {
      items.push({
        id: 'cat:branch',
        kind: 'scope',
        label: t('slashHub.root.branch', 'Branch'),
        searchToken: 'branch',
        keywords: 'git worktree 分支 fenzhi',
        description: controller.branch.currentLabel ?? undefined,
        icon: GitBranch,
        targetScope: 'branch',
      });
    }
  }

  if (controller.permission && controller.permission.options.length > 0) {
    const permissionCommon = {
      id: 'cat:permission',
      kind: 'scope' as const,
      label: t('slashHub.root.permission', 'Permission'),
      searchToken: 'permission',
      keywords: 'mode approval sandbox 权限 审批 quanxian shenpi',
      description: controller.permission.lockedByRole
        ? `${controller.permission.currentLabel ?? ''} · ${t('slashHub.permission.lockedByRole', 'Pinned by Role')}`
        : (controller.permission.currentLabel ?? undefined),
      icon: Shield,
      targetScope: 'permission' as const,
    };
    items.push(
      controller.permission.lockedByRole
        ? { ...permissionCommon, disabled: true }
        : permissionCommon
    );
  }

  if (
    controller.mcp &&
    !controller.mcp.disabled &&
    (controller.mcp.servers.length > 0 ||
      Boolean(controller.mcp.followDefault && !controller.mcp.followDefault.active))
  ) {
    items.push({
      id: 'cat:mcp',
      kind: 'scope',
      label: t('slashHub.root.mcp', 'MCP'),
      searchToken: 'mcp',
      keywords: 'servers tools',
      description: formatMcpSummaryDesc(controller.mcp, t),
      icon: Plug,
      targetScope: 'mcp',
    });
  }

  if (controller.onAttach) {
    items.push({
      id: 'action:attach',
      kind: 'action',
      label: t('slashHub.root.attach', 'Attach'),
      searchToken: 'attach',
      keywords: 'file image upload photo 附件 上传 文件 图片 fujian shangchuan',
      description: t('slashHub.root.attachDesc', 'Add files or images'),
      icon: Paperclip,
      onExecute: controller.onAttach,
    });
  }

  const pushConfigToggle = (
    toggle: NonNullable<SlashHubController['plan']>,
    fields: {
      id: string;
      label: string;
      searchToken: string;
      keywords: string;
      detail?: string;
      icon: SlashHubIconComponent;
    }
  ) => {
    const stateLabel = toggle.enabled
      ? t('slashHub.toggle.on', 'On')
      : t('slashHub.toggle.off', 'Off');
    items.push({
      id: fields.id,
      kind: 'action',
      label: fields.label,
      searchToken: fields.searchToken,
      keywords: fields.keywords,
      description: fields.detail ? `${stateLabel} · ${fields.detail}` : stateLabel,
      searchDescription: toggle.enabled
        ? t('slashHub.toggle.onToOff', 'On → Off')
        : t('slashHub.toggle.offToOn', 'Off → On'),
      icon: fields.icon,
      isConfigMutation: true,
      onExecute: () => void toggle.onToggle(),
    });
  };

  if (controller.plan) {
    pushConfigToggle(controller.plan, {
      id: 'toggle:plan',
      label: t('slashHub.root.plan', 'Plan'),
      searchToken: 'plan',
      keywords: 'plan mode 计划 规划 jihua guihua',
      detail: t('slashHub.root.planDesc', 'Toggle plan mode'),
      icon: Lightbulb,
    });
  }

  if (controller.fast) {
    pushConfigToggle(controller.fast, {
      id: 'toggle:fast',
      label: t('slashHub.root.fast', 'Fast'),
      searchToken: 'fast',
      keywords: 'speed mode',
      detail: t('slashHub.root.fastDesc', 'Toggle fast mode'),
      icon: Zap,
    });
  }

  for (const dynSelect of controller.dynamicSelects ?? []) {
    if (dynSelect.options.length === 0) continue;
    const dynSelectCommon = {
      id: `cat:config:${dynSelect.configId}`,
      kind: 'scope' as const,
      label: dynSelect.label,
      searchToken: dynSelect.configId,
      keywords: dynSelect.label,
      description: dynSelect.currentLabel ?? undefined,
      icon: dynSelect.configId.toLowerCase().includes('speed') ? Zap : SlidersHorizontal,
      targetScope: `config:${dynSelect.configId}` as const,
    };
    items.push(dynSelect.locked ? { ...dynSelectCommon, disabled: true } : dynSelectCommon);
  }

  for (const dynToggle of controller.dynamicToggles ?? []) {
    pushConfigToggle(dynToggle, {
      id: `toggle:config:${dynToggle.configId}`,
      label: dynToggle.label,
      searchToken: dynToggle.configId,
      keywords: dynToggle.label,
      icon: SlidersHorizontal,
    });
  }

  if (controller.schedule) {
    const schedule = controller.schedule;
    const common = {
      id: 'action:schedule',
      kind: 'action' as const,
      label: t('slashHub.root.schedule', 'Schedule'),
      searchToken: 'schedule',
      keywords: 'timer later cron delay 定时 定时任务 dingshi',
      icon: Clock,
    };
    items.push(
      schedule.status === 'unavailable'
        ? { ...common, description: schedule.reason, disabled: true }
        : {
            ...common,
            description: t('slashHub.root.scheduleDesc', 'Schedule this message'),
            onExecute: () => void schedule.onRun(),
          }
    );
  }

  if (controller.surface === 'session') {
    if (sessionCatalog && sessionCatalog.menuItems.length > 0) {
      items.push({
        id: 'cat:session-actions',
        kind: 'scope',
        label: t('slashHub.root.sessionActions', 'Conversation actions'),
        searchToken: 'session-actions',
        keywords:
          'session conversation actions more menu 会话操作 对话操作 更多 操作 huihuacaozuo duihuacaozuo gengduo caozuo',
        description: t(
          'slashHub.root.sessionActionsDesc',
          'Status, rename, fork, share, copy & more'
        ),
        icon: Ellipsis,
        targetScope: 'session-actions',
      });
    }
    pushCloudMachineItem();
    pushRoleItem();
  }

  const allPrompts = getPromptCandidates(promptShortcutSource, '');
  if (allPrompts.length > 0) {
    items.push({
      id: 'cat:prompts',
      kind: 'scope',
      label: t('slashHub.root.prompts', 'Prompts'),
      searchToken: 'prompts',
      keywords: 'shortcuts templates',
      description: t('slashHub.root.promptsCount', '{{count}} saved', {
        count: allPrompts.length,
      }),
      icon: ScrollText,
      targetScope: 'prompts',
    });
  }

  const cmds = availableCommands ?? [];
  if (!hasBodyText && cmds.length > 0) {
    items.push({
      id: 'cat:commands',
      kind: 'scope',
      label: t('slashHub.root.commands', 'Commands'),
      searchToken: 'commands',
      keywords: 'cli slash',
      description: t('slashHub.root.commandsCount', '{{count}} available', {
        count: cmds.length,
      }),
      icon: Terminal,
      targetScope: 'commands',
    });
  }

  return items;
}

export function resolveSlashHubView({
  scope,
  query,
  controller,
  availableCommands,
  promptShortcutSource,
  hasBodyText,
  usageScores,
  t,
}: {
  scope: SlashHubScope | null;
  query: string;
  controller: SlashHubController;
  availableCommands?: readonly AcpCommandSummary[];
  promptShortcutSource?: MentionCategorySources['promptShortcut'];
  hasBodyText: boolean;
  /** Decayed pick counts from `lib/slash-hub-usage.ts`; typed queries rank by them within a match tier. */
  usageScores?: SlashHubUsageScores;
  t: TFunction;
}): SlashHubViewResult {
  const term = normalizeSlashSearchTerm(query);
  const sessionCatalog =
    controller.surface === 'session' && controller.sessionActions
      ? buildSessionActionCatalog(controller.sessionActions, t)
      : null;

  const ctx: ScopeResolverContext = {
    controller,
    availableCommands,
    promptShortcutSource,
    hasBodyText,
    term,
    rawQuery: query,
    sessionCatalog,
    t,
  };

  if (scope !== null) {
    if (scope.startsWith('config:')) {
      const configId = scope.slice('config:'.length);
      const dyn = controller.dynamicSelects?.find((s) => s.configId === configId);
      const rawItems = buildAcpSelectOptionItems({
        idPrefix: `config:${configId}`,
        icon: SlidersHorizontal,
        options: dyn?.options ?? [],
        currentValue: dyn?.currentValue ?? null,
        locked: Boolean(dyn?.locked),
        onSelect: (value) => dyn?.onSelect(value),
      });
      return buildScopeView(scope, dyn?.label ?? configId, rawItems, query, { usageScores });
    }

    const resolver = SCOPE_RESOLVERS[scope as StaticSlashHubScope];
    return buildScopeView(scope, resolver.title(ctx), resolver.getItems(ctx), query, {
      headerRight: resolver.headerRight?.(ctx),
      disabledLast: resolver.disabledLast,
      skipFilter: resolver.skipFilter,
      usageScores,
    });
  }

  const rootItems = buildRootItems(ctx);
  if (!term) {
    return buildSlashHubViewResult({ scope: null, title: null }, rootItems);
  }

  const scored: Array<{ item: SlashHubMenuItem; rank: SlashMatchRank; order: number }> = [];
  let order = 0;

  const pushScored = (item: SlashHubMenuItem, rank: SlashMatchRank | null) => {
    if (!rank) return;
    scored.push({ item, rank, order: order++ });
  };

  if (!hasBodyText) {
    for (const cmd of availableCommands ?? []) {
      const item = buildCommandMenuItem(cmd);
      pushScored(item, rankMenuItem(item, query));
    }
  }

  for (const item of rootItems) {
    if (item.id === 'cat:prompts' || item.id === 'cat:commands') continue;
    const adjusted: SlashHubMenuItem = item.searchDescription
      ? { ...item, description: item.searchDescription }
      : item;
    pushScored(adjusted, rankMenuItem(adjusted, query));
  }

  for (const roleItem of controller.roles?.items ?? []) {
    const item = buildRoleMenuItem(roleItem, controller, t);
    pushScored(item, rankMenuItem(item, query));
  }

  for (const candidate of getPromptCandidates(promptShortcutSource, query)) {
    const item = buildPromptMenuItem(candidate);
    pushScored(item, candidate.slashRank ?? rankMenuItem(item, query));
  }

  if (sessionCatalog) {
    for (const actionItem of sessionCatalog.searchableItems) {
      pushScored(actionItem, rankMenuItem(actionItem, query));
    }
  }

  if (controller.cloudMachine) {
    for (const powerItem of buildCloudMachinePowerItems(controller.cloudMachine, t)) {
      pushScored(powerItem, rankMenuItem(powerItem, query));
    }
  }

  if (term.length >= 2) {
    for (const valueScope of ROOT_VALUE_SEARCH_SCOPES) {
      const resolver = SCOPE_RESOLVERS[valueScope];
      const valueSearch = resolver.rootValueSearch;
      if (!valueSearch || (valueSearch.enabled && !valueSearch.enabled(ctx))) continue;
      const scopeLabel = valueSearch.label(ctx);
      for (const raw of resolver.getItems(ctx)) {
        if (!isSelectableSlashHubMenuItem(raw)) continue;
        const candidate: SelectableSlashHubMenuItem = {
          ...raw,
          id: `val:${raw.id}`,
          description: scopeLabel,
          reserveCheckSlot: undefined,
        };
        const rank = rankMenuItem(candidate, query);
        if (rank && rank.tier <= 4) {
          pushScored(candidate, rank);
        }
      }
    }
  }

  scored.sort(
    (a, b) =>
      Number(Boolean(a.item.disabled)) - Number(Boolean(b.item.disabled)) ||
      compareRanksWithUsage(a, b, usageScores) ||
      a.order - b.order
  );

  const limited = scored.slice(0, 30);
  const firstSelectableEntry = limited.find((entry) => isSelectableSlashHubMenuItem(entry.item));

  return buildSlashHubViewResult(
    { scope: null, title: null },
    limited.map((entry) => entry.item),
    firstSelectableEntry?.rank.tier ?? 0
  );
}
