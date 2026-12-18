import type { TFunction } from 'i18next';
import {
  describeMcpServer,
  getAgentRoleEmoji,
  getServerNow,
  type AcpCommandSummary,
  type LodyMachinePresenceResources,
  type McpServerId,
} from '@lody/shared';
import type { MentionCandidate, MentionCategorySources } from '@/components/mentions/mention-registry';
import type { AcpSessionSelectOption } from '@/components/shared/acp-session-select';
import { formatUsageSummaryLine } from '@/components/sessions/agent-quota-indicator';
import {
  canSleepCloudMachineDisplayState,
  canWakeCloudMachineDisplayState,
  formatCloudMachineDisplayStateLabel,
  formatCloudMachineDisplayStateShortLabel,
  formatCloudMachineShapeCompactLabel,
} from '@/lib/cloud-machines';
import {
  compareSlashMatchRanks,
  normalizeSlashSearchTerm,
  rankSlashMatch,
  type SlashMatchRank,
} from '@/lib/command-slash-search';
import {
  buildAgentQuotaDisplayWindows,
  type AgentQuotaSummary,
  type QuotaTone,
} from '@/lib/session-usage';
import {
  buildLocalizedSnoozePresets,
  formatStatusGroupLabel,
} from '@/lib/sidebar-status-group';
import type { SlashHubScope } from '@/lib/slash-hub-trigger';
import {
  SLASH_HUB_WHATS_NEW_ENABLED,
  WHATS_NEW_CURRENT_BATCH,
  type SlashHubWhatsNewEntry,
} from '@/lib/slash-hub-whats-new';
import type {
  SlashHubAgentOption,
  SlashHubCloudMachinePower,
  SlashHubController,
  SlashHubMachineOption,
  SlashHubProjectOption,
  SlashHubRoleItem,
  SlashHubSessionActions,
} from './slash-hub-types';

export type SlashHubItemIcon =
  | 'sparkle'
  | 'role'
  | 'agent'
  | 'model'
  | 'reasoning'
  | 'usage'
  | 'machine'
  | 'cloud'
  | 'project'
  | 'github'
  | 'gitlab'
  | 'project-group'
  | 'project-none'
  | 'branch'
  | 'permission'
  | 'mcp'
  | 'attach'
  | 'plan'
  | 'fast'
  | 'schedule'
  | 'prompt'
  | 'command'
  | 'refresh'
  | 'config'
  | 'actions'
  | 'info'
  | 'full-width'
  | 'pin'
  | 'unpin'
  | 'unread'
  | 'search'
  | 'fork'
  | 'share'
  | 'image'
  | 'link'
  | 'external-open'
  | 'relation'
  | 'trash'
  | 'settle'
  | 'focus'
  | 'snooze'
  | 'status'
  | 'parent'
  | 'unlink'
  | 'copy'
  | 'archive'
  | 'unarchive'
  | 'rename'
  | 'ai-rename'
  | 'auto-delivery'
  | 'power-wake'
  | 'power-sleep'
  | 'power-stop';

type SlashHubMenuItemBase = {
  id: string;
  label: string;
  searchToken: string;
  keywords?: string;
  description?: string;
  descriptionTone?: 'normal' | 'warning' | 'critical';
  icon: SlashHubItemIcon;
  selected?: boolean;
  disabled?: boolean;
  trailingText?: string;
  weeklyQuota?: { usedPercent: number; tone: QuotaTone };
  reserveCheckSlot?: boolean;
};

export type SlashHubMenuItem =
  | (SlashHubMenuItemBase & {
      kind: 'scope';
      targetScope?: SlashHubScope;
      unreadDot?: boolean;
      dismissibleWhatsNew?: boolean;
    })
  | (SlashHubMenuItemBase & {
      kind: 'whats-new-entry';
      entry: SlashHubWhatsNewEntry;
    })
  | (SlashHubMenuItemBase & {
      kind: 'role';
      iconEmoji?: string;
      roleItem: SlashHubRoleItem;
      isConfigMutation: true;
    })
  | (SlashHubMenuItemBase & {
      kind: 'agent';
      agentOption: SlashHubAgentOption;
      isConfigMutation: true;
      onExecute: () => void;
    })
  | (SlashHubMenuItemBase & {
      kind: 'machine';
      machineOption: SlashHubMachineOption;
      isConfigMutation: true;
      onExecute?: () => void;
    })
  | (SlashHubMenuItemBase & {
      kind: 'prompt';
      promptCandidate: MentionCandidate;
    })
  | (SlashHubMenuItemBase & {
      kind: 'command';
      commandSummary: AcpCommandSummary;
    })
  | (SlashHubMenuItemBase & {
      kind: 'toggle';
      enabled: boolean;
      isConfigMutation?: boolean;
      keepOpenOnEnter?: boolean;
      onExecute?: () => void;
    })
  | (SlashHubMenuItemBase & {
      kind: 'action' | 'option' | 'mcp-server' | 'mcp-preset';
      isConfigMutation?: boolean;
      keepOpenOnEnter?: boolean;
      onExecute?: () => void;
    });

export type SlashHubViewResult = {
  scope: SlashHubScope | null;
  title: string | null;
  headerRight?: string | null;
  items: SlashHubMenuItem[];
  topMatchTier: number | null;
};

function resolveProjectOptionIcon(kind: SlashHubProjectOption['kind']): SlashHubItemIcon {
  switch (kind) {
    case 'github':
      return 'github';
    case 'gitlab':
      return 'gitlab';
    case 'group':
      return 'project-group';
    case 'none':
      return 'project-none';
    case 'local':
      return 'project';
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
    const cpuCores = Math.max(1, Math.round(resources.cc));
    const cpuPct = Math.round(
      Math.min(100, Math.max(0, (Math.max(0, resources.cp) / (cpuCores * 100)) * 100))
    );
    parts.push(`CPU ${cpuPct}%`);
    if (resources.mt > 0) {
      const usedG = (Math.max(0, resources.mu) / 10).toFixed(1).replace(/\.0$/, '');
      const totalG = (Math.max(0, resources.mt) / 10).toFixed(1).replace(/\.0$/, '');
      parts.push(`RAM ${usedG}/${totalG}G`);
    }
    if (typeof resources.df === 'number' && typeof resources.dt === 'number' && resources.dt > 0) {
      const freeG = Math.round(Math.max(0, resources.df) / 10);
      parts.push(`Disk ${freeG}G ${t('chat.machineSelector.diskFreeSuffix', 'free')}`);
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
  const resources = machine.resources;
  if (resources) {
    const cpuCores = Math.max(1, Math.round(resources.cc));
    const cpuRatio = Math.max(0, resources.cp) / (cpuCores * 100);
    const memRatio = resources.mt > 0 ? resources.mu / resources.mt : 0;
    if (cpuRatio >= 0.85 || memRatio >= 0.85) {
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

function formatMcpSummaryDesc(
  mcp: NonNullable<SlashHubController['mcp']>,
  t: TFunction
): string {
  if (mcp.followDefault?.active) {
    return mcp.followDefault.detail
      ? `${t('slashHub.mcp.followDefault', 'Follow default')} · ${mcp.followDefault.detail}`
      : t('slashHub.mcp.followDefault', 'Follow default');
  }
  if (mcp.disableAll?.active) {
    return t('slashHub.mcp.disabledAll', 'All disabled');
  }
  const count = mcp.selectedIds.filter((id) => mcp.servers.some((s) => s.id === id)).length;
  if (count === 0) return t('session.mcp.loadNone', 'No servers enabled');
  return t('slashHub.mcp.enabledCount', '{{count}} servers enabled', { count });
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
  return {
    id: `role:${item.role.id}:${item.machineId}`,
    kind: 'role',
    label: item.role.name,
    searchToken: item.role.name,
    keywords: [item.agentConfig?.name, item.modelLabel, item.machineName].filter(Boolean).join(' '),
    description: descParts.join(' · '),
    icon: 'role',
    iconEmoji: getAgentRoleEmoji(item.role),
    selected: activeRoleId === item.role.id && item.machineId === controller.currentMachineId,
    disabled: !item.selectable,
    weeklyQuota: weekly ? { usedPercent: weekly.usedPercent, tone: weekly.tone } : undefined,
    trailingText: !item.selectable ? '—' : undefined,
    isConfigMutation: true,
    roleItem: item,
  };
}

function buildPromptMenuItem(candidate: MentionCandidate): SlashHubMenuItem {
  return {
    id: `prompt:${candidate.value}`,
    kind: 'prompt',
    label: candidate.title,
    searchToken: candidate.label,
    description: candidate.hint,
    icon: 'prompt',
    disabled: candidate.disabled,
    promptCandidate: candidate,
  };
}

function buildCommandMenuItem(cmd: AcpCommandSummary): SlashHubMenuItem {
  const token = cmd.name.replace(/^\/+/, '');
  return {
    id: `command:${token}`,
    kind: 'command',
    label: `/${token}`,
    searchToken: token,
    description: cmd.description ?? undefined,
    icon: 'command',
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

function rankKeywordAliases(keywords: string, rawTerm: string): SlashMatchRank | null {
  const term = normalizeSlashSearchTerm(rawTerm);
  if (!term) return null;
  let best: SlashMatchRank | null = null;
  for (const token of keywords.toLowerCase().split(/\s+/)) {
    if (!token) continue;
    let rank: SlashMatchRank | null = null;
    if (token === term) {
      rank = { tier: 1, field: 1, position: 0, gaps: 0, extraLength: 0 };
    } else if (token.startsWith(term)) {
      rank = { tier: 2, field: 1, position: 0, gaps: 0, extraLength: token.length - term.length };
    } else {
      const idx = token.indexOf(term);
      if (idx !== -1) {
        rank = {
          tier: 3,
          field: 1,
          position: idx,
          gaps: 0,
          extraLength: token.length - term.length,
        };
      }
    }
    if (rank && (!best || compareSlashMatchRanks(rank, best) < 0)) {
      best = rank;
    }
  }
  return best;
}

function rankMenuItem(item: SlashHubMenuItem, term: string): SlashMatchRank | null {
  const base = rankSlashMatch(
    {
      token: item.searchToken,
      name: item.label,
      description: item.description,
    },
    term
  );
  const keywordRank = item.keywords ? rankKeywordAliases(item.keywords, term) : null;
  if (!base) return keywordRank;
  if (!keywordRank) return base;
  return compareSlashMatchRanks(base, keywordRank) <= 0 ? base : keywordRank;
}

function filterAndRankItems(
  items: readonly SlashHubMenuItem[],
  term: string,
  options?: { disabledLast?: 'always' | 'on-search' }
): SlashHubMenuItem[] {
  const disabledLast = options?.disabledLast;
  if (!term) {
    return disabledLast === 'always'
      ? [...items].sort((a, b) => Number(Boolean(a.disabled)) - Number(Boolean(b.disabled)))
      : [...items];
  }
  return items
    .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
    .filter(
      (entry): entry is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } =>
        entry.rank !== null
    )
    .sort((a, b) => {
      if (disabledLast) {
        const disabledOrder = Number(Boolean(a.item.disabled)) - Number(Boolean(b.item.disabled));
        if (disabledOrder !== 0) return disabledOrder;
      }
      return compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

function buildScopeView(
  scope: SlashHubScope,
  title: string,
  rawItems: readonly SlashHubMenuItem[],
  term: string,
  options?: {
    headerRight?: string | null;
    disabledLast?: 'always' | 'on-search';
  }
): SlashHubViewResult {
  const items = filterAndRankItems(rawItems, term, { disabledLast: options?.disabledLast });
  return {
    scope,
    title,
    ...(options?.headerRight !== undefined ? { headerRight: options.headerRight } : {}),
    items,
    topMatchTier: items.some((item) => !item.disabled) ? 0 : null,
  };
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
  icon: SlashHubItemIcon;
  options: readonly AcpSessionSelectOption[];
  currentValue: string | null;
  locked?: boolean;
  includeDescriptionAsKeywords?: boolean;
  onSelect: (value: string) => void;
}): SlashHubMenuItem[] {
  return options.map((opt) => {
    const isDisabled = locked || opt.disabled;
    return {
      id: `${idPrefix}:${opt.value}`,
      kind: 'option',
      label: opt.label,
      searchToken: opt.value,
      keywords: includeDescriptionAsKeywords ? opt.description : undefined,
      description: opt.description,
      icon,
      selected: opt.value === currentValue,
      disabled: isDisabled,
      reserveCheckSlot: true,
      isConfigMutation: true,
      onExecute: isDisabled ? undefined : () => onSelect(opt.value),
    };
  });
}

export function buildCloudMachinePowerItems(
  cloudMachine: SlashHubCloudMachinePower,
  t: TFunction
): SlashHubMenuItem[] {
  const { displayState, lifecycleState, canSleep, machineName, onWake, onSleep } = cloudMachine;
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
    : !canSleep
      ? t(
          'cloudMachines.errors.notAuthorized',
          'Only workspace admins can perform this cloud machine action.'
        )
      : undefined;
  const canSleepNow = !sleepDisabledReason;

  return [
    {
      id: 'cloud:wake',
      kind: 'action',
      label: t('slashHub.cloudMachine.wake', 'Wake cloud machine'),
      searchToken: 'wake',
      keywords: `start boot resume power cloud machine wake 唤醒 启动 开机 huanxing qidong kaiji ${machineName}`,
      description:
        wakeDisabledReason ??
        t('slashHub.cloudMachine.wakeDesc', 'Start {{machine}} now', { machine: machineName }),
      icon: 'power-wake',
      disabled: !canWakeNow,
      onExecute: canWakeNow ? () => void onWake() : undefined,
    },
    {
      id: 'cloud:sleep',
      kind: 'action',
      label: t('slashHub.cloudMachine.sleep', 'Sleep cloud machine'),
      searchToken: 'sleep',
      keywords: `pause suspend sleep power cloud machine 休眠 暂停 挂起 xiumian zanting ${machineName}`,
      description:
        sleepDisabledReason ??
        t('slashHub.cloudMachine.sleepDesc', 'Pause {{machine}} (disk preserved, auto-wakes)', {
          machine: machineName,
        }),
      icon: 'power-sleep',
      disabled: !canSleepNow,
      onExecute: canSleepNow ? () => void onSleep() : undefined,
    },
    {
      id: 'cloud:stop',
      kind: 'action',
      label: t('slashHub.cloudMachine.stop', 'Shut down cloud machine'),
      searchToken: 'shutdown',
      keywords: `stop shutdown power off halt cloud machine 关机 停止 关闭 guanji tingzhi ${machineName}`,
      description:
        sleepDisabledReason ??
        t('slashHub.cloudMachine.stopDesc', 'Stop {{machine}} compute instance (disk preserved)', {
          machine: machineName,
        }),
      icon: 'power-stop',
      disabled: !canSleepNow,
      onExecute: canSleepNow ? () => void onSleep() : undefined,
    },
  ];
}

function buildSessionForkItems(
  actions: Extract<SlashHubSessionActions, { isArchived: false }>
): SlashHubMenuItem[] {
  const fork = actions.fork;
  if (!fork) return [];
  return fork.options.map((opt) => {
    const disabled = Boolean(opt.disabled || fork.isForking);
    return {
      id: `fork:${opt.id}`,
      kind: 'action',
      label: opt.label,
      searchToken: opt.id,
      keywords:
        opt.id === 'new-worktree'
          ? 'fork worktree branch 分叉 新工作树 派生 fencha worktree'
          : 'fork workspace current branch 分叉 当前工作区 派生 fencha',
      description: opt.description,
      trailingText: opt.status,
      icon: 'fork',
      disabled,
      onExecute: disabled ? undefined : () => void fork.onFork(opt.id),
    };
  });
}

function buildSessionAutomationItems(
  actions: Extract<SlashHubSessionActions, { isArchived: false }>,
  t: TFunction
): SlashHubMenuItem[] {
  const items: SlashHubMenuItem[] = [];
  const auto = actions.automation;
  if (auto) {
    for (const row of auto.items) {
      const disabled = Boolean(auto.disabled || auto.unavailable || row.disabledReason);
      const stateLabel = row.enabled
        ? t('slashHub.toggle.on', 'On')
        : t('slashHub.toggle.off', 'Off');
      const kw =
        row.key === 'recoverCapacity'
          ? 'recover capacity quota retry continuation automation 容量恢复 额度恢复 自动重试 自动化 ronglianghuifu zidongchongshi'
          : row.key === 'archiveAfterMerge'
            ? 'archive merge pr automation 合并后自动归档 自动归档 自动化 hebingguidang zidongguidang'
            : 'compact idle context automation 空闲自动压缩 自动压缩 自动化 zidongyasuo kongxianyasuo';
      items.push({
        id: `automation:${row.key}`,
        kind: 'toggle',
        enabled: row.enabled,
        label: row.label,
        searchToken: row.key,
        keywords: kw,
        description: row.disabledReason ?? `${stateLabel} · ${row.description}`,
        icon: 'config',
        disabled,
        keepOpenOnEnter: true,
        onExecute: disabled ? undefined : () => row.onToggle(!row.enabled),
      });
    }
  }
  if (actions.autoDelivery) {
    const ad = actions.autoDelivery;
    const isEnabled = ad.status === 'on' || (ad.status === 'disabled' && ad.enabled);
    const stateLabel = isEnabled ? t('slashHub.toggle.on', 'On') : t('slashHub.toggle.off', 'Off');
    items.push({
      id: 'action:session-auto-delivery',
      kind: 'action',
      label: t('sessions.autoDelivery.title', 'Auto delivery'),
      searchToken: 'auto-delivery',
      keywords:
        'autodeliver auto delivery ci merge pr automation 自动交付 自动合并 自动化 zidongjiaofu zidonghebing jiaofu',
      description:
        ad.status === 'disabled'
          ? ad.reason ?? t('slashHub.session.autoDeliveryUnavailable', 'Unavailable')
          : ad.status === 'on'
            ? `${stateLabel} · ${t('slashHub.session.autoDeliveryDisableDesc', 'Turn off auto delivery')}`
            : `${stateLabel} · ${t('slashHub.session.autoDeliveryStartDesc', 'Fix CI, resolve conflicts & merge')}`,
      icon: 'auto-delivery',
      disabled: ad.status === 'disabled',
      onExecute:
        ad.status === 'disabled'
          ? undefined
          : ad.status === 'on'
            ? () => void ad.onDisable()
            : ad.onStart,
    });
  }
  return items;
}

function buildSessionShareItems(
  actions: Extract<SlashHubSessionActions, { isArchived: false }>,
  t: TFunction
): SlashHubMenuItem[] {
  const share = actions.share;
  if (!share) return [];
  const items: SlashHubMenuItem[] = [];
  if (share.onPublicLink && !share.sharingDisabledReason) {
    items.push({
      id: 'share:public-link',
      kind: 'action',
      label: t('sessions.share.publicLink', 'Public link…'),
      searchToken: 'public-link',
      keywords: 'share public link web 公开链接 分享链接 分享 gongkailianjie fenxiang',
      icon: 'link',
      onExecute: share.onPublicLink,
    });
  }
  if (share.team && !share.sharingDisabledReason) {
    items.push({
      id: 'share:team',
      kind: 'action',
      label: share.team.label,
      searchToken: 'share-team',
      keywords: 'share team workspace 分享给团队 团队分享 分享 tuanduifenxiang fenxiang',
      icon: 'share',
      disabled: share.team.disabled,
      onExecute: share.team.disabled ? undefined : () => void share.team?.onShare(),
    });
  }
  if (share.onShareAsImage || share.exportDisabledReason) {
    const disabled = Boolean(share.exportDisabledReason || !share.onShareAsImage);
    items.push({
      id: 'share:image',
      kind: 'action',
      label: t('sessions.shareAsImage', 'Share as image…'),
      searchToken: 'share-image',
      keywords:
        'share image screenshot png export 分享图片 生成图片 截图 分享 fenxiangtupian shengchengtupian jietu',
      description: share.exportDisabledReason,
      icon: 'image',
      disabled,
      onExecute: disabled ? undefined : share.onShareAsImage,
    });
  }
  return items;
}

function buildSessionCopyItems(
  actions: Extract<SlashHubSessionActions, { isArchived: false }>,
  t: TFunction
): SlashHubMenuItem[] {
  const copy = actions.copy;
  if (!copy) return [];
  const items: SlashHubMenuItem[] = [];
  if (copy.onCopyMarkdown) {
    items.push({
      id: 'action:session-copy-markdown',
      kind: 'action',
      label: t('slashHub.session.copyMarkdown', 'Copy as Markdown'),
      searchToken: 'copy-markdown',
      keywords:
        'copy markdown export transcript history md 复制 导出 记录 fuzhi daochu fuzhimarkdown',
      description: t('slashHub.session.copyMarkdownDesc', 'Copy conversation history as Markdown'),
      icon: 'copy',
      onExecute: () => void copy.onCopyMarkdown?.(),
    });
  }
  if (copy.onCopyPath || copy.pathUnavailableReason) {
    const disabled = !copy.onCopyPath;
    items.push({
      id: 'copy:path',
      kind: 'action',
      label: t('sessions.copyPath', 'Copy path'),
      searchToken: 'copy-path',
      keywords: 'copy path workspace directory folder 复制路径 工作区路径 目录 fuzhilujing lujing',
      description: copy.pathUnavailableReason,
      icon: 'project',
      disabled,
      onExecute: copy.onCopyPath,
    });
  }
  if (copy.onCopyBaseBranch) {
    items.push({
      id: 'copy:base-branch',
      kind: 'action',
      label: t('sessions.copyBaseBranch', 'Copy base branch'),
      searchToken: 'copy-base-branch',
      keywords: 'copy base branch git 复制分支 基准分支 fuzhifenzhi fenzhi',
      icon: 'branch',
      onExecute: copy.onCopyBaseBranch,
    });
  }
  if (copy.onCopyUrl) {
    items.push({
      id: 'copy:url',
      kind: 'action',
      label: t('sessions.copyUrl', 'Copy URL'),
      searchToken: 'copy-url',
      keywords: 'copy url link 复制链接 网址 fuzhilianjie lianjie',
      icon: 'link',
      onExecute: () => void copy.onCopyUrl?.(),
    });
  }
  if (copy.onCopyDeepLink) {
    items.push({
      id: 'copy:deeplink',
      kind: 'action',
      label: t('sessions.copyDeepLink', 'Copy deeplink'),
      searchToken: 'copy-deeplink',
      keywords: 'copy deeplink deep link lody 复制深度链接 深度链接 shendulianjie fuzhishendulianjie',
      icon: 'link',
      onExecute: () => void copy.onCopyDeepLink?.(),
    });
  }
  return items;
}

function buildSessionOpenInItems(
  actions: Extract<SlashHubSessionActions, { isArchived: false }>
): SlashHubMenuItem[] {
  const openIn = actions.openIn;
  if (!openIn) return [];
  const items: SlashHubMenuItem[] = [];
  for (const ide of openIn.ideOptions ?? []) {
    items.push({
      id: `open:ide:${ide.id}`,
      kind: 'action',
      label: ide.label,
      searchToken: `open-${ide.id}`,
      keywords: `open ide editor vscode cursor zed 打开 编辑器 dakai bianjiqi ${ide.label}`,
      icon: 'external-open',
      onExecute: ide.onOpen,
    });
  }
  if (openIn.fileManager) {
    const fm = openIn.fileManager;
    items.push({
      id: 'open:file-manager',
      kind: 'action',
      label: fm.label,
      searchToken: 'open-folder',
      keywords:
        'open folder finder explorer reveal directory 打开文件夹 访达 资源管理器 目录 dakaiwenjianjia fangda mulu',
      icon: 'external-open',
      onExecute: fm.onOpen,
    });
  }
  return items;
}

function buildSessionActionsMenuItems(
  actions: SlashHubSessionActions,
  t: TFunction
): SlashHubMenuItem[] {
  const items: SlashHubMenuItem[] = [];

  if (actions.isArchived) {
    if (actions.onCopyMarkdown) {
      items.push({
        id: 'action:session-copy-markdown',
        kind: 'action',
        label: t('slashHub.session.copyMarkdown', 'Copy as Markdown'),
        searchToken: 'copy-markdown',
        keywords: 'copy markdown export transcript history md 复制 导出 fuzhi daochu',
        description: t('slashHub.session.copyMarkdownDesc', 'Copy conversation history as Markdown'),
        icon: 'copy',
        onExecute: () => void actions.onCopyMarkdown?.(),
      });
    }
    if (actions.onUnarchive) {
      items.push({
        id: 'action:session-unarchive',
        kind: 'action',
        label: t('slashHub.session.unarchive', 'Unarchive conversation'),
        searchToken: 'unarchive',
        keywords: 'unarchive restore conversation 取消归档 恢复对话 quxiaoguidang huifu',
        description: t('slashHub.session.unarchiveDesc', 'Restore this conversation from Archive'),
        icon: 'unarchive',
        onExecute: () => void actions.onUnarchive?.(),
      });
    }
    if (actions.onDelete) {
      items.push({
        id: 'action:session-delete',
        kind: 'action',
        label: t('archive.delete', 'Delete permanently'),
        searchToken: 'delete',
        keywords: 'delete remove permanently 永久删除 删除 shanchu yongjiushanchu',
        description: t(
          'slashHub.session.deleteDesc',
          'Permanently delete this archived conversation'
        ),
        icon: 'trash',
        onExecute: () => void actions.onDelete?.(),
      });
    }
    return items;
  }

  const statusGroup = actions.getStatusGroup();
  const canChangeStatus = Boolean(
    actions.onSnooze ||
      (statusGroup !== 'settled' && actions.onSettle) ||
      (statusGroup !== 'focus' && actions.onMoveToFocus)
  );

  if (statusGroup !== 'settled' && actions.onSettle) {
    items.push({
      id: 'action:session-settle',
      kind: 'action',
      label: t('slashHub.session.settle', 'Settle conversation'),
      searchToken: 'settle',
      keywords: 'done complete finish status 完成 结束 移出焦点 结算 wancheng jieshu settle',
      description: t('slashHub.session.settleDesc', 'Move this conversation out of Focus'),
      icon: 'settle',
      onExecute: () => void actions.onSettle?.(),
    });
  }

  if (statusGroup !== 'focus' && actions.onMoveToFocus) {
    items.push({
      id: 'action:session-focus',
      kind: 'action',
      label: t('slashHub.session.moveToFocus', 'Move to Focus'),
      searchToken: 'focus',
      keywords:
        'unsettle unsnooze focus return active status 焦点 回到焦点 取消稍后 取消完成 jiaodian quxiaoshaohou',
      description:
        statusGroup === 'later'
          ? t('slashHub.session.cancelSnoozeDesc', 'Cancel snooze and return to Focus')
          : t('slashHub.session.unsettleDesc', 'Return settled conversation to Focus'),
      icon: 'focus',
      onExecute: () => void actions.onMoveToFocus?.(),
    });
  }

  if (actions.onSnooze) {
    items.push({
      id: 'cat:session-snooze',
      kind: 'scope',
      label: t('slashHub.session.snooze', 'Snooze'),
      searchToken: 'snooze',
      keywords: 'later defer remind tomorrow timer 稍后 推迟 提醒 延后 shaohou tuichi tixing',
      description:
        statusGroup === 'later'
          ? t('slashHub.session.snoozeActiveDesc', 'Snoozed · change duration or cancel')
          : t('slashHub.session.snoozeDesc', 'Snooze until later'),
      icon: 'snooze',
      targetScope: 'snooze',
    });
  }

  if (canChangeStatus) {
    items.push({
      id: 'cat:session-status',
      kind: 'scope',
      label: t('sessions.status.change', 'Change status'),
      searchToken: 'status',
      keywords: 'focus later snooze settled state 状态 修改状态 切换状态 zhuangtai xiugaizhuangtai',
      description: formatStatusGroupLabel(statusGroup, t),
      icon: 'status',
      targetScope: 'status',
    });
  }

  if (actions.pin) {
    const pin = actions.pin;
    items.push({
      id: 'action:session-pin',
      kind: 'action',
      label: pin.pinned
        ? t('sessions.contextMenu.unpin', 'Unpin Session')
        : t('sessions.contextMenu.pin', 'Pin Session'),
      searchToken: pin.pinned ? 'unpin' : 'pin',
      keywords: 'pin unpin top 置顶 取消置顶 zhiding quxiaozhiding',
      description: pin.pinned
        ? t('slashHub.session.unpinDesc', 'Remove this conversation from Pinned')
        : t('slashHub.session.pinDesc', 'Keep this conversation at the top'),
      icon: pin.pinned ? 'unpin' : 'pin',
      onExecute: () => void pin.onToggle(),
    });
  }

  if (actions.onMarkUnread) {
    items.push({
      id: 'action:session-unread',
      kind: 'action',
      label: t('sessions.contextMenu.markUnread', 'Mark as unread'),
      searchToken: 'unread',
      keywords: 'unread mark read 标为未读 未读 weidu biaoweiweidu',
      description: t('slashHub.session.markUnreadDesc', 'Mark this conversation as unread'),
      icon: 'unread',
      onExecute: () => void actions.onMarkUnread?.(),
    });
  }

  if (actions.onRename) {
    items.push({
      id: 'action:session-rename',
      kind: 'action',
      label: t('sidebar.renameChat.title', 'Rename Chat'),
      searchToken: 'rename',
      keywords: 'title edit name rename conversation 重命名 改名 标题 chongmingming gaiming biaoti',
      description: t('slashHub.session.renameDesc', 'Edit conversation title'),
      icon: 'rename',
      onExecute: actions.onRename,
    });
  }

  if (actions.aiRename) {
    const aiRename = actions.aiRename;
    items.push({
      id: 'action:session-ai-rename',
      kind: 'action',
      label: t('slashHub.session.aiRename', 'Auto-rename with AI'),
      searchToken: 'ai-rename',
      keywords:
        'auto rename generate title ai agent smart 自动重命名 生成标题 智能命名 zidongchongmingming shengchengbiaoti',
      description:
        aiRename.status === 'unavailable'
          ? aiRename.reason
          : t('slashHub.session.aiRenameDesc', 'Let the agent generate a title for this conversation'),
      icon: 'ai-rename',
      disabled: aiRename.status === 'unavailable',
      onExecute: aiRename.status === 'available' ? () => void aiRename.onGenerate() : undefined,
    });
  }

  if (actions.onOpenSearch) {
    items.push({
      id: 'action:session-search',
      kind: 'action',
      label: t('sessions.findInConversation', 'Find in session'),
      searchToken: 'find',
      keywords: 'find search ctrl+f 搜索 查找 会话内搜索 sousuo chazhao',
      description: t('slashHub.session.findDesc', 'Search messages in this conversation'),
      icon: 'search',
      onExecute: () => void actions.onOpenSearch?.(),
    });
  }

  if (actions.fullWidth) {
    const fw = actions.fullWidth;
    const stateLabel = fw.enabled
      ? t('slashHub.toggle.on', 'On')
      : t('slashHub.toggle.off', 'Off');
    items.push({
      id: 'toggle:session-full-width',
      kind: 'toggle',
      enabled: fw.enabled,
      label: t('sessions.fullWidth', 'Full width'),
      searchToken: 'full-width',
      keywords: 'full width wide layout 宽屏 全宽 宽屏模式 kuanping quankuan',
      description: `${stateLabel} · ${t('slashHub.session.fullWidthDesc', 'Toggle wide conversation layout')}`,
      icon: 'full-width',
      keepOpenOnEnter: true,
      onExecute: fw.onToggle,
    });
  }

  if (actions.onOpenInfo) {
    items.push({
      id: 'action:session-info',
      kind: 'action',
      label: t('sessions.info.menu', 'Session info…'),
      searchToken: 'info',
      keywords: 'info details metadata 会话信息 详情 信息 xinxi xiangqing huihuaxinxi',
      description: t('slashHub.session.infoDesc', 'View repository, branch, machine & access'),
      icon: 'info',
      onExecute: actions.onOpenInfo,
    });
  }

  if (actions.fork && actions.fork.options.length > 0) {
    items.push({
      id: 'cat:session-fork',
      kind: 'scope',
      label: t('sessions.forkSession', 'Fork session'),
      searchToken: 'fork',
      keywords: 'fork branch worktree clone 分叉 派生 复制会话 fencha paisheng',
      description: t('slashHub.session.forkDesc', 'Branch this conversation into a new session'),
      icon: 'fork',
      targetScope: 'fork',
    });
  }

  if (actions.autoDelivery) {
    const ad = actions.autoDelivery;
    const isEnabled = ad.status === 'on' || (ad.status === 'disabled' && ad.enabled);
    const stateLabel = isEnabled ? t('slashHub.toggle.on', 'On') : t('slashHub.toggle.off', 'Off');
    items.push({
      id: 'action:session-auto-delivery',
      kind: 'action',
      label: t('sessions.autoDelivery.title', 'Auto delivery'),
      searchToken: 'auto-delivery',
      keywords:
        'autodeliver auto delivery ci merge pr automation 自动交付 自动合并 自动化 zidongjiaofu zidonghebing jiaofu',
      description:
        ad.status === 'disabled'
          ? ad.reason ?? t('slashHub.session.autoDeliveryUnavailable', 'Unavailable')
          : ad.status === 'on'
            ? `${stateLabel} · ${t('slashHub.session.autoDeliveryDisableDesc', 'Turn off auto delivery')}`
            : `${stateLabel} · ${t('slashHub.session.autoDeliveryStartDesc', 'Fix CI, resolve conflicts & merge')}`,
      icon: 'auto-delivery',
      disabled: ad.status === 'disabled',
      onExecute:
        ad.status === 'disabled'
          ? undefined
          : ad.status === 'on'
            ? () => void ad.onDisable()
            : ad.onStart,
    });
  }

  if (actions.automation && actions.automation.items.length > 0) {
    items.push({
      id: 'cat:session-automation',
      kind: 'scope',
      label: t('sessions.continuation.tweaks.title', '自动化设置'),
      searchToken: 'automation',
      keywords:
        'automation continuation tweaks recover capacity idle compact 自动化设置 自动化 自动续跑 容量恢复 zidonghuashezhi zidonghua',
      description: t(
        'slashHub.session.automationDesc',
        'Per-conversation continuation & idle settings'
      ),
      icon: 'config',
      targetScope: 'automation',
    });
  }

  if (actions.parent) {
    items.push({
      id: 'action:session-parent',
      kind: 'action',
      label: actions.parent.onDetach
        ? t('sessions.contextMenu.changeParentConversation', 'Change parent conversation…')
        : t('sessions.contextMenu.setParentConversation', 'Set parent conversation…'),
      searchToken: 'parent',
      keywords:
        'parent relation reparent attach hierarchy 父对话 修改父对话 设置父对话 fuduihua xiugaifuduihua',
      description: actions.parent.onDetach
        ? t('slashHub.session.parentChangeDesc', 'Change or detach logical parent conversation')
        : t('slashHub.session.parentSetDesc', 'Attach under a parent conversation'),
      icon: 'parent',
      onExecute: actions.parent.onOpenPicker,
    });
    if (actions.parent.onDetach) {
      const onDetach = actions.parent.onDetach;
      items.push({
        id: 'action:session-detach-parent',
        kind: 'action',
        label: t('sessions.contextMenu.detachFromParent', 'Detach as standalone'),
        searchToken: 'detach',
        keywords:
          'unlink parent detach standalone 解除父对话 独立对话 取消关联 jiechufuduihua duli',
        description: t('slashHub.session.detachParentDesc', 'Remove parent conversation link'),
        icon: 'unlink',
        onExecute: () => void onDetach(),
      });
    }
  }

  if (actions.relations?.openedBy) {
    const openedBy = actions.relations.openedBy;
    items.push({
      id: 'relation:opened-by',
      kind: 'action',
      label: t('slashHub.session.openedBy', 'Opened by {{title}}', { title: openedBy.title }),
      searchToken: 'opened-by',
      keywords: `opened by parent related source 来源对话 关联对话 laiyuanduihua guanlianduihua ${openedBy.title}`,
      icon: 'relation',
      disabled: !openedBy.onOpen,
      onExecute: openedBy.onOpen,
    });
  }

  for (const child of actions.relations?.opened ?? []) {
    items.push({
      id: `relation:opened:${child.id}`,
      kind: 'action',
      label: t('slashHub.session.openedSession', 'Opened {{title}}', { title: child.title }),
      searchToken: 'opened-session',
      keywords: `opened child related 子对话 关联对话 ziduihua guanlianduihua ${child.title}`,
      icon: 'relation',
      disabled: !child.onOpen,
      onExecute: child.onOpen,
    });
  }

  const openInItems = buildSessionOpenInItems(actions);
  if (openInItems.length > 0) {
    items.push({
      id: 'cat:session-open',
      kind: 'scope',
      label: t('slashHub.session.openIn', 'Open in…'),
      searchToken: 'open',
      keywords:
        'open ide editor finder explorer folder vscode cursor 打开 编辑器 访达 目录 dakai bianjiqi fangda',
      description: t(
        'slashHub.session.openInDesc',
        'Open workspace in an editor or file manager'
      ),
      icon: 'external-open',
      targetScope: 'open',
    });
  }

  const shareItems = buildSessionShareItems(actions, t);
  if (shareItems.length > 0) {
    items.push({
      id: 'cat:session-share',
      kind: 'scope',
      label: t('sharing.manager.title', 'Share'),
      searchToken: 'share',
      keywords:
        'share public link team image export 分享 公开链接 团队分享 图片 fenxiang gongkailianjie tupian',
      description: t('slashHub.session.shareDesc', 'Public link, team access & image export'),
      icon: 'share',
      targetScope: 'share',
    });
  }

  const copyItems = buildSessionCopyItems(actions, t);
  if (copyItems.length > 0) {
    items.push({
      id: 'cat:session-copy',
      kind: 'scope',
      label: t('sessions.copy', 'Copy'),
      searchToken: 'copy',
      keywords:
        'copy markdown path branch url deeplink 复制 路径 链接 分支 fuzhi lujing lianjie markdown',
      description: t('slashHub.session.copyDesc', 'Markdown, path, branch, URL & deeplink'),
      icon: 'copy',
      targetScope: 'copy',
    });
  }

  if (actions.onArchive) {
    items.push({
      id: 'action:session-archive',
      kind: 'action',
      label: t('slashHub.session.archive', 'Archive conversation'),
      searchToken: 'archive',
      keywords: 'archive hide close conversation 归档 归档对话 guidang',
      description: t('slashHub.session.archiveDesc', 'Move this conversation to Archive'),
      icon: 'archive',
      onExecute: () => void actions.onArchive?.(),
    });
  }

  return items;
}

function buildSearchableSessionActionItems(
  actions: SlashHubSessionActions,
  t: TFunction
): SlashHubMenuItem[] {
  const menuItems = buildSessionActionsMenuItems(actions, t);
  if (actions.isArchived) return menuItems;
  const seen = new Set(menuItems.map((item) => item.id));
  const extra: SlashHubMenuItem[] = [
    ...buildSessionForkItems(actions),
    ...buildSessionAutomationItems(actions, t),
    ...buildSessionShareItems(actions, t),
    ...buildSessionCopyItems(actions, t),
    ...buildSessionOpenInItems(actions),
  ];
  const merged = [...menuItems];
  for (const item of extra) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

export function buildSlashHubRootItems({
  controller,
  availableCommands,
  promptShortcutSource,
  hasBodyText,
  whatsNewUnread,
  t,
}: {
  controller: SlashHubController;
  availableCommands?: readonly AcpCommandSummary[];
  promptShortcutSource?: MentionCategorySources['promptShortcut'];
  hasBodyText: boolean;
  whatsNewUnread: boolean;
  t: TFunction;
}): SlashHubMenuItem[] {
  const items: SlashHubMenuItem[] = [];

  const whatsNewItem: SlashHubMenuItem | null = SLASH_HUB_WHATS_NEW_ENABLED
    ? {
        id: 'cat:whats-new',
        kind: 'scope',
        label: t('slashHub.root.whatsNew', "What's New"),
        searchToken: 'whats-new',
        keywords: 'new changelog updates features',
        description: t(
          'slashHub.root.whatsNewDesc',
          'Slash config hub, live quota & machine metrics'
        ),
        icon: 'sparkle',
        targetScope: 'whats-new',
        unreadDot: whatsNewUnread,
        dismissibleWhatsNew: whatsNewUnread,
      }
    : null;

  if (whatsNewItem && whatsNewUnread) {
    items.push(whatsNewItem);
  }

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
        icon: 'role',
        targetScope: 'role',
      });
    }
  };

  const pushAgentItem = () => {
    if (controller.agent && (controller.agent.options.length > 0 || controller.agent.currentConfig)) {
      const selectedAgentOpt = controller.agent.options.find((opt) => opt.selected);
      const weekly = selectedAgentOpt?.quotaSummary?.weekly ?? controller.usage?.summary?.weekly;
      items.push({
        id: 'cat:agent',
        kind: 'scope',
        label: t('slashHub.root.agent', 'Agent'),
        searchToken: 'agent',
        keywords: 'harness provider cli 智能体 代理 zhinengti daili',
        description:
          controller.agent.currentConfig?.name ?? t('slashHub.root.agentDesc', 'Choose an agent'),
        icon: 'agent',
        targetScope: controller.agent.locked ? undefined : 'agent',
        disabled: controller.agent.locked,
        weeklyQuota: weekly ? { usedPercent: weekly.usedPercent, tone: weekly.tone } : undefined,
      });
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
        keywords: `cloud machine power wake start sleep pause stop shutdown 云端机器 云机器 唤醒 休眠 关机 yunduan yunduanjiqi huanxing xiumian guanji ${cm.machineName}`,
        description: `${cm.machineName} · ${formatCloudMachineDisplayStateShortLabel(cm.displayState, t)}`,
        icon: 'cloud',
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
      icon: 'model',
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
      icon: 'reasoning',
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
      icon: 'usage',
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
        icon: 'machine',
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
            : 'project',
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
        icon: 'branch',
        targetScope: 'branch',
      });
    }
  }

  if (controller.permission && controller.permission.options.length > 0) {
    items.push({
      id: 'cat:permission',
      kind: 'scope',
      label: t('slashHub.root.permission', 'Permission'),
      searchToken: 'permission',
      keywords: 'mode approval sandbox 权限 审批 quanxian shenpi',
      description: controller.permission.lockedByRole
        ? `${controller.permission.currentLabel ?? ''} · ${t('slashHub.permission.lockedByRole', 'Pinned by Role')}`
        : (controller.permission.currentLabel ?? undefined),
      icon: 'permission',
      targetScope: controller.permission.lockedByRole ? undefined : 'permission',
      disabled: controller.permission.lockedByRole,
    });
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
      icon: 'mcp',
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
      icon: 'attach',
      onExecute: controller.onAttach,
    });
  }

  if (controller.plan) {
    const stateLabel = controller.plan.enabled
      ? t('slashHub.toggle.on', 'On')
      : t('slashHub.toggle.off', 'Off');
    items.push({
      id: 'toggle:plan',
      kind: 'toggle',
      enabled: controller.plan.enabled,
      label: t('slashHub.root.plan', 'Plan'),
      searchToken: 'plan',
      keywords: 'plan mode 计划 规划 jihua guihua',
      description: `${stateLabel} · ${t('slashHub.root.planDesc', 'Toggle plan mode')}`,
      icon: 'plan',
      isConfigMutation: true,
      onExecute: controller.plan.onToggle,
    });
  }

  if (controller.fast) {
    const stateLabel = controller.fast.enabled
      ? t('slashHub.toggle.on', 'On')
      : t('slashHub.toggle.off', 'Off');
    items.push({
      id: 'toggle:fast',
      kind: 'toggle',
      enabled: controller.fast.enabled,
      label: t('slashHub.root.fast', 'Fast'),
      searchToken: 'fast',
      keywords: 'speed mode',
      description: `${stateLabel} · ${t('slashHub.root.fastDesc', 'Toggle fast mode')}`,
      icon: 'fast',
      isConfigMutation: true,
      onExecute: controller.fast.onToggle,
    });
  }

  for (const dynSelect of controller.dynamicSelects ?? []) {
    if (dynSelect.options.length === 0) continue;
    items.push({
      id: `cat:config:${dynSelect.configId}`,
      kind: 'scope',
      label: dynSelect.label,
      searchToken: dynSelect.configId,
      keywords: dynSelect.label,
      description: dynSelect.currentLabel ?? undefined,
      icon: dynSelect.configId.toLowerCase().includes('speed') ? 'fast' : 'config',
      targetScope: dynSelect.locked ? undefined : `config:${dynSelect.configId}`,
      disabled: dynSelect.locked,
    });
  }

  for (const dynToggle of controller.dynamicToggles ?? []) {
    const stateLabel = dynToggle.enabled
      ? t('slashHub.toggle.on', 'On')
      : t('slashHub.toggle.off', 'Off');
    items.push({
      id: `toggle:config:${dynToggle.configId}`,
      kind: 'toggle',
      enabled: dynToggle.enabled,
      label: dynToggle.label,
      searchToken: dynToggle.configId,
      keywords: dynToggle.label,
      description: stateLabel,
      icon: 'config',
      isConfigMutation: true,
      onExecute: dynToggle.onToggle,
    });
  }

  if (controller.onSchedule) {
    items.push({
      id: 'action:schedule',
      kind: 'action',
      label: t('slashHub.root.schedule', 'Schedule'),
      searchToken: 'schedule',
      keywords: 'timer later cron delay 定时 定时任务 dingshi',
      description:
        controller.scheduleDisabledReason ??
        t('slashHub.root.scheduleDesc', 'Schedule this message'),
      icon: 'schedule',
      disabled: Boolean(controller.scheduleDisabledReason),
      onExecute: controller.scheduleDisabledReason ? undefined : controller.onSchedule,
    });
  }

  if (controller.surface === 'session') {
    if (
      controller.sessionActions &&
      buildSessionActionsMenuItems(controller.sessionActions, t).length > 0
    ) {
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
        icon: 'actions',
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
      icon: 'prompt',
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
      icon: 'command',
      targetScope: 'commands',
    });
  }

  if (whatsNewItem && !whatsNewUnread) {
    items.push(whatsNewItem);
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
  whatsNewUnread,
  t,
}: {
  scope: SlashHubScope | null;
  query: string;
  controller: SlashHubController;
  availableCommands?: readonly AcpCommandSummary[];
  promptShortcutSource?: MentionCategorySources['promptShortcut'];
  hasBodyText: boolean;
  whatsNewUnread: boolean;
  t: TFunction;
}): SlashHubViewResult {
  const term = normalizeSlashSearchTerm(query);

  if (SLASH_HUB_WHATS_NEW_ENABLED && scope === 'whats-new') {
    const rawItems: SlashHubMenuItem[] = WHATS_NEW_CURRENT_BATCH.entries.map((entry) => ({
      id: `whats-new:${entry.id}`,
      kind: 'whats-new-entry',
      label: t(entry.titleKey, entry.defaultTitle),
      searchToken: entry.id,
      description: t(entry.descriptionKey, entry.defaultDescription),
      icon: 'sparkle',
      trailingText:
        entry.ctaScope && entry.ctaLabelKey
          ? t(entry.ctaLabelKey, entry.defaultCtaLabel ?? '')
          : undefined,
      entry,
    }));
    return buildScopeView(scope, t('slashHub.root.whatsNew', "What's New"), rawItems, term, {
      headerRight: WHATS_NEW_CURRENT_BATCH.publishedDate,
    });
  }

  if (scope === 'role') {
    const rawItems = (controller.roles?.items ?? []).map((roleItem) =>
      buildRoleMenuItem(roleItem, controller, t)
    );
    return buildScopeView(scope, t('slashHub.root.role', 'Role'), rawItems, term, {
      headerRight: t('slashHub.role.headerHint', 'Enter to switch · ⌥Enter to @mention'),
      disabledLast: 'always',
    });
  }

  if (scope === 'agent') {
    const opts = controller.agent?.options ?? [];
    const reserveCheckSlot =
      opts.some((opt) => opt.quotaSummary?.weekly != null) || opts.some((opt) => opt.selected);
    const rawItems: SlashHubMenuItem[] = opts.map((opt) => {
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
        icon: 'agent',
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
    return buildScopeView(scope, t('slashHub.root.agent', 'Agent'), rawItems, term, {
      headerRight: formatCompactMachineHeaderResources(
        controller.currentMachineName,
        controller.currentMachineResources,
        t
      ),
    });
  }

  if (scope === 'machine') {
    const opts = controller.surface === 'new-chat' ? (controller.machines?.options ?? []) : [];
    const onlineCount = opts.filter((m) => m.online).length;
    const offlineCount = opts.length - onlineCount;
    const headerRight =
      offlineCount > 0
        ? t('slashHub.machine.onlineOfflineCount', '{{online}} online · {{offline}} offline', {
            online: onlineCount,
            offline: offlineCount,
          })
        : t('slashHub.machine.onlineCount', '{{online}} online', { online: onlineCount });
    const rawItems: SlashHubMenuItem[] = opts.map((m) => {
      const desc = formatMachineRowDesc(m, t);
      return {
        id: `machine:${m.id}`,
        kind: 'machine',
        label: m.name,
        searchToken: m.name,
        keywords: m.isLocal ? 'local' : m.cloud ? 'cloud' : '',
        description: desc.text,
        descriptionTone: desc.tone,
        icon: m.cloud ? 'cloud' : 'machine',
        selected: m.selected,
        disabled: !m.online,
        reserveCheckSlot: true,
        isConfigMutation: true,
        machineOption: m,
        onExecute:
          m.online && controller.surface === 'new-chat'
            ? () => controller.machines?.onSelect(m.id)
            : undefined,
      };
    });
    return buildScopeView(scope, t('slashHub.root.machine', 'Machine'), rawItems, term, {
      headerRight,
      disabledLast: 'always',
    });
  }

  if (scope === 'model') {
    const rawItems = buildAcpSelectOptionItems({
      idPrefix: 'model',
      icon: 'model',
      options: controller.model?.options ?? [],
      currentValue: controller.model?.currentId ?? null,
      includeDescriptionAsKeywords: true,
      onSelect: (value) => controller.model?.onSelect(value),
    });
    return buildScopeView(scope, t('slashHub.root.model', 'Model'), rawItems, term);
  }

  if (scope === 'reasoning') {
    const rawItems = buildAcpSelectOptionItems({
      idPrefix: 'reasoning',
      icon: 'reasoning',
      options: controller.reasoning?.options ?? [],
      currentValue: controller.reasoning?.currentValue ?? null,
      onSelect: (value) => controller.reasoning?.onSelect(value),
    });
    return buildScopeView(
      scope,
      controller.reasoning?.label ?? t('slashHub.root.reasoning', 'Reasoning'),
      rawItems,
      term
    );
  }

  if (scope === 'project') {
    const opts = controller.surface === 'new-chat' ? (controller.project?.options ?? []) : [];
    const rawItems: SlashHubMenuItem[] = opts.map((opt) => ({
      id: `project:${opt.id}`,
      kind: 'option',
      label: opt.label,
      searchToken: opt.label,
      keywords:
        [
          opt.detail,
          opt.kind === 'github' ? 'github' : opt.kind === 'gitlab' ? 'gitlab' : undefined,
        ]
          .filter(Boolean)
          .join(' ') || undefined,
      description: opt.detail,
      icon: resolveProjectOptionIcon(opt.kind),
      selected: opt.selected,
      reserveCheckSlot: true,
      isConfigMutation: true,
      onExecute:
        controller.surface === 'new-chat'
          ? () => controller.project?.onSelect(opt.id)
          : undefined,
    }));
    return buildScopeView(scope, t('slashHub.root.project', 'Project'), rawItems, term);
  }

  if (scope === 'branch') {
    const opts = controller.surface === 'new-chat' ? (controller.branch?.options ?? []) : [];
    const rawItems: SlashHubMenuItem[] = opts.map((opt) => ({
      id: `branch:${opt.name}`,
      kind: 'option',
      label: opt.name,
      searchToken: opt.name,
      description: opt.detail,
      icon: 'branch',
      selected: opt.selected,
      reserveCheckSlot: true,
      isConfigMutation: true,
      onExecute:
        controller.surface === 'new-chat'
          ? () => controller.branch?.onSelect(opt.name)
          : undefined,
    }));
    return buildScopeView(scope, t('slashHub.root.branch', 'Branch'), rawItems, term);
  }

  if (scope === 'permission') {
    const rawItems = buildAcpSelectOptionItems({
      idPrefix: 'permission',
      icon: 'permission',
      options: controller.permission?.options ?? [],
      currentValue: controller.permission?.currentValue ?? null,
      locked: Boolean(controller.permission?.lockedByRole),
      onSelect: (value) => controller.permission?.onSelect(value),
    });
    return buildScopeView(scope, t('slashHub.root.permission', 'Permission'), rawItems, term);
  }

  if (scope === 'usage') {
    const summary: AgentQuotaSummary | null = controller.usage?.summary ?? null;
    const items: SlashHubMenuItem[] = [];
    if (controller.usage?.onRefresh) {
      items.push({
        id: 'usage:refresh',
        kind: 'action',
        label: t('slashHub.usage.refresh', 'Refresh quota'),
        searchToken: 'refresh',
        description: t('slashHub.usage.refreshDesc', 'Fetch latest usage from provider'),
        icon: 'refresh',
        keepOpenOnEnter: true,
        onExecute: () => {
          void controller.usage?.onRefresh?.();
        },
      });
    }
    if (controller.usage?.contextUsedPercent != null) {
      const ctxPct = Math.round(controller.usage.contextUsedPercent);
      items.push({
        id: 'usage:context',
        kind: 'option',
        label: t('sessions.usage.context', 'Context'),
        searchToken: 'context',
        description: t('sessions.usage.usedPercent', '{{percent}}% used', { percent: ctxPct }),
        icon: 'usage',
        disabled: true,
      });
    }
    if (summary) {
      for (const row of buildAgentQuotaDisplayWindows(summary, t)) {
        const pct = Math.round(row.window.usedPercent);
        items.push({
          id: `usage:${row.key}`,
          kind: 'option',
          label: row.label,
          searchToken: row.searchToken,
          description: t('sessions.usage.usedPercent', '{{percent}}% used', { percent: pct }),
          descriptionTone: row.window.tone,
          icon: 'usage',
          weeklyQuota: {
            usedPercent: row.window.usedPercent,
            tone: row.window.tone,
          },
          disabled: true,
        });
      }
    }
    return {
      scope,
      title: t('slashHub.root.usage', 'Usage'),
      headerRight: summary?.planName ?? (summary?.isGemini ? 'Gemini' : null),
      items,
      topMatchTier: items.some((i) => !i.disabled) ? 0 : null,
    };
  }

  if (scope === 'session-actions') {
    const actions = controller.surface === 'session' ? controller.sessionActions : undefined;
    const rawItems = actions
      ? term
        ? buildSearchableSessionActionItems(actions, t)
        : buildSessionActionsMenuItems(actions, t)
      : [];
    return buildScopeView(
      scope,
      t('slashHub.root.sessionActions', 'Conversation actions'),
      rawItems,
      term,
      { disabledLast: 'on-search' }
    );
  }

  if (scope === 'fork') {
    const actions = controller.surface === 'session' ? controller.sessionActions : undefined;
    const rawItems = actions && !actions.isArchived ? buildSessionForkItems(actions) : [];
    return buildScopeView(scope, t('sessions.forkSession', 'Fork session'), rawItems, term);
  }

  if (scope === 'automation') {
    const actions = controller.surface === 'session' ? controller.sessionActions : undefined;
    const rawItems = actions && !actions.isArchived ? buildSessionAutomationItems(actions, t) : [];
    return buildScopeView(
      scope,
      t('sessions.continuation.tweaks.title', '自动化设置'),
      rawItems,
      term
    );
  }

  if (scope === 'share') {
    const actions = controller.surface === 'session' ? controller.sessionActions : undefined;
    const rawItems = actions && !actions.isArchived ? buildSessionShareItems(actions, t) : [];
    return buildScopeView(scope, t('sharing.manager.title', 'Share'), rawItems, term);
  }

  if (scope === 'copy') {
    const actions = controller.surface === 'session' ? controller.sessionActions : undefined;
    const rawItems = actions && !actions.isArchived ? buildSessionCopyItems(actions, t) : [];
    return buildScopeView(scope, t('sessions.copy', 'Copy'), rawItems, term);
  }

  if (scope === 'open') {
    const actions = controller.surface === 'session' ? controller.sessionActions : undefined;
    const rawItems = actions && !actions.isArchived ? buildSessionOpenInItems(actions) : [];
    return buildScopeView(scope, t('slashHub.session.openIn', 'Open in…'), rawItems, term);
  }

  if (scope === 'snooze') {
    const actions = controller.surface === 'session' ? controller.sessionActions : undefined;
    const rawItems: SlashHubMenuItem[] = [];
    if (actions && !actions.isArchived) {
      const statusGroup = actions.getStatusGroup();
      if (statusGroup === 'later' && actions.onMoveToFocus) {
        rawItems.push({
          id: 'snooze:cancel',
          kind: 'action',
          label: t('slashHub.session.cancelSnooze', 'Cancel snooze'),
          searchToken: 'cancel',
          keywords: 'unsnooze focus return',
          description: t('slashHub.session.cancelSnoozeDesc', 'Cancel snooze and return to Focus'),
          icon: 'focus',
          onExecute: () => void actions.onMoveToFocus?.(),
        });
      }
      if (actions.onSnooze) {
        for (const preset of buildLocalizedSnoozePresets(new Date(getServerNow()), t)) {
          rawItems.push({
            id: `snooze:preset:${preset.id}`,
            kind: 'action',
            label: preset.label,
            searchToken: preset.id,
            keywords: `${preset.label} ${preset.countdown}`,
            trailingText: preset.countdown,
            icon: 'snooze',
            onExecute: () => void actions.onSnooze?.(preset.timestamp),
          });
        }
        if (actions.onOpenCustomSnooze) {
          rawItems.push({
            id: 'snooze:custom',
            kind: 'action',
            label: t('sessions.contextMenu.snoozeCustom', 'Custom time…'),
            searchToken: 'custom',
            keywords: 'pick date time custom',
            icon: 'snooze',
            onExecute: actions.onOpenCustomSnooze,
          });
        }
      }
    }
    return buildScopeView(scope, t('slashHub.session.snooze', 'Snooze'), rawItems, term);
  }

  if (scope === 'status') {
    const actions = controller.surface === 'session' ? controller.sessionActions : undefined;
    const rawItems: SlashHubMenuItem[] = [];
    if (actions && !actions.isArchived) {
      const statusGroup = actions.getStatusGroup();
      if (actions.onMoveToFocus || statusGroup === 'focus') {
        rawItems.push({
          id: 'status:focus',
          kind: 'option',
          label: t('sidebar.status.focus', 'Focus'),
          searchToken: 'focus',
          keywords: 'active unsettle unsnooze',
          description: t('slashHub.session.statusFocusDesc', 'Keep in active Focus list'),
          icon: 'focus',
          selected: statusGroup === 'focus',
          reserveCheckSlot: true,
          onExecute: statusGroup === 'focus' ? undefined : () => void actions.onMoveToFocus?.(),
        });
      }
      if (actions.onSnooze) {
        rawItems.push({
          id: 'status:snooze',
          kind: 'scope',
          label: t('sessions.contextMenu.snooze', 'Later'),
          searchToken: 'snooze',
          keywords: 'later defer snooze',
          description: t('slashHub.session.snoozeDesc', 'Snooze until later'),
          icon: 'snooze',
          targetScope: 'snooze',
          selected: statusGroup === 'later',
        });
      }
      if (actions.onSettle || statusGroup === 'settled') {
        rawItems.push({
          id: 'status:settled',
          kind: 'option',
          label: t('sidebar.status.settled', 'Settled'),
          searchToken: 'settled',
          keywords: 'settle done complete',
          description: t('slashHub.session.settleDesc', 'Move this conversation out of Focus'),
          icon: 'settle',
          selected: statusGroup === 'settled',
          reserveCheckSlot: true,
          onExecute: statusGroup === 'settled' ? undefined : () => void actions.onSettle?.(),
        });
      }
    }
    return buildScopeView(scope, t('sessions.status.change', 'Change status'), rawItems, term);
  }

  if (scope === 'cloud-machine') {
    const cm = controller.cloudMachine;
    const rawItems = cm ? buildCloudMachinePowerItems(cm, t) : [];
    return buildScopeView(
      scope,
      cm?.machineName ?? t('slashHub.root.cloudMachine', 'Cloud machine'),
      rawItems,
      term,
      {
        headerRight: cm ? formatCloudMachineDisplayStateShortLabel(cm.displayState, t) : null,
        disabledLast: 'on-search',
      }
    );
  }

  if (scope === 'mcp') {
    const mcp = controller.mcp;
    const rawItems: SlashHubMenuItem[] = [];
    if (mcp) {
      const selectedSet = new Set<McpServerId>(mcp.selectedIds);
      if (mcp.followDefault) {
        const followDefault = mcp.followDefault;
        rawItems.push({
          id: 'mcp:preset:follow-default',
          kind: 'mcp-preset',
          label: t('slashHub.mcp.followDefault', 'Follow default'),
          searchToken: 'default',
          description: followDefault.detail,
          icon: 'mcp',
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
          kind: 'mcp-preset',
          label: disableAll.label ?? t('slashHub.mcp.disableAll', 'Disable all'),
          searchToken: 'disable-all',
          description: disableAll.hint,
          icon: 'mcp',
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
          kind: 'mcp-server',
          label: server.name,
          searchToken: server.name,
          keywords: detail,
          description: detail || undefined,
          icon: 'mcp',
          selected: isSelected,
          trailingText: isSelected ? t('slashHub.toggle.on', 'On') : t('slashHub.toggle.off', 'Off'),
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
    }
    const enabledCount = mcp
      ? mcp.selectedIds.filter((id) => mcp.servers.some((s) => s.id === id)).length
      : 0;
    return buildScopeView(scope, t('slashHub.root.mcp', 'MCP'), rawItems, term, {
      headerRight: t('slashHub.mcp.headerHint', '{{count}} enabled · ⌘Enter done', {
        count: enabledCount,
      }),
    });
  }

  if (scope === 'prompts') {
    const items = getPromptCandidates(promptShortcutSource, term).map(buildPromptMenuItem);
    return {
      scope,
      title: t('slashHub.root.prompts', 'Prompts'),
      items,
      topMatchTier: items.some((i) => !i.disabled) ? 0 : null,
    };
  }

  if (scope === 'commands') {
    const cmds = hasBodyText ? [] : (availableCommands ?? []);
    return buildScopeView(
      scope,
      t('slashHub.root.commands', 'Commands'),
      cmds.map(buildCommandMenuItem),
      term
    );
  }

  if (scope && scope.startsWith('config:')) {
    const configId = scope.slice('config:'.length);
    const dyn = controller.dynamicSelects?.find((s) => s.configId === configId);
    const rawItems = buildAcpSelectOptionItems({
      idPrefix: `config:${configId}`,
      icon: 'config',
      options: dyn?.options ?? [],
      currentValue: dyn?.currentValue ?? null,
      locked: Boolean(dyn?.locked),
      onSelect: (value) => dyn?.onSelect(value),
    });
    return buildScopeView(scope, dyn?.label ?? configId, rawItems, term);
  }

  const rootItems = buildSlashHubRootItems({
    controller,
    availableCommands,
    promptShortcutSource,
    hasBodyText,
    whatsNewUnread,
    t,
  });

  if (!term) {
    return {
      scope: null,
      title: null,
      items: rootItems,
      topMatchTier: rootItems.some((i) => !i.disabled) ? 0 : null,
    };
  }

  const scored: Array<{ item: SlashHubMenuItem; rank: SlashMatchRank; order: number }> = [];
  let order = 0;

  const pushScored = (item: SlashHubMenuItem, rank: SlashMatchRank | null) => {
    if (!rank) return;
    scored.push({ item, rank, order: order++ });
  };

  for (const item of rootItems) {
    if (item.id === 'cat:prompts' || item.id === 'cat:commands') continue;
    const adjusted: SlashHubMenuItem =
      item.kind === 'toggle'
        ? {
            ...item,
            description: item.enabled
              ? t('slashHub.toggle.onToOff', 'On → Off')
              : t('slashHub.toggle.offToOn', 'Off → On'),
          }
        : item;
    pushScored(adjusted, rankMenuItem(adjusted, term));
  }

  for (const roleItem of controller.roles?.items ?? []) {
    const item = buildRoleMenuItem(roleItem, controller, t);
    pushScored(item, rankMenuItem(item, term));
  }

  if (controller.surface === 'session' && controller.sessionActions) {
    for (const actionItem of buildSearchableSessionActionItems(controller.sessionActions, t)) {
      pushScored(actionItem, rankMenuItem(actionItem, term));
    }
  }

  if (controller.cloudMachine) {
    for (const powerItem of buildCloudMachinePowerItems(controller.cloudMachine, t)) {
      pushScored(powerItem, rankMenuItem(powerItem, term));
    }
  }

  for (const candidate of getPromptCandidates(promptShortcutSource, term)) {
    const item = buildPromptMenuItem(candidate);
    pushScored(item, candidate.slashRank ?? rankMenuItem(item, term));
  }

  if (!hasBodyText) {
    for (const cmd of availableCommands ?? []) {
      const item = buildCommandMenuItem(cmd);
      pushScored(item, rankMenuItem(item, term));
    }
  }

  if (term.length >= 2) {
    const pushValueIfPrefix = (item: SlashHubMenuItem) => {
      const rank = rankMenuItem(item, term);
      if (rank && rank.tier <= 2) {
        pushScored(item, rank);
      }
    };

    if (controller.agent && !controller.agent.locked) {
      for (const opt of controller.agent.options) {
        const weekly = opt.quotaSummary?.weekly;
        pushValueIfPrefix({
          id: `val:agent:${opt.config.id}:${opt.config.machineId}`,
          kind: 'agent',
          label: opt.config.name,
          searchToken: opt.config.name,
          description: t('slashHub.root.agent', 'Agent'),
          icon: 'agent',
          selected: opt.selected,
          weeklyQuota: weekly ? { usedPercent: weekly.usedPercent, tone: weekly.tone } : undefined,
          isConfigMutation: true,
          agentOption: opt,
          onExecute: () =>
            controller.agent?.onSelect({
              agentId: opt.config.id,
              machineId: opt.config.machineId,
            }),
        });
      }
    }

    if (controller.model) {
      for (const opt of controller.model.options) {
        if (opt.disabled) continue;
        pushValueIfPrefix({
          id: `val:model:${opt.value}`,
          kind: 'option',
          label: opt.label,
          searchToken: opt.value,
          description: t('slashHub.root.model', 'Model'),
          icon: 'model',
          selected: opt.value === controller.model.currentId,
          isConfigMutation: true,
          onExecute: () => controller.model?.onSelect(opt.value),
        });
      }
    }

    if (controller.reasoning) {
      for (const opt of controller.reasoning.options) {
        if (opt.disabled) continue;
        pushValueIfPrefix({
          id: `val:reasoning:${opt.value}`,
          kind: 'option',
          label: opt.label,
          searchToken: opt.value,
          description: controller.reasoning.label,
          icon: 'reasoning',
          selected: opt.value === controller.reasoning.currentValue,
          isConfigMutation: true,
          onExecute: () => controller.reasoning?.onSelect(opt.value),
        });
      }
    }

    if (controller.surface === 'new-chat') {
      if (controller.machines) {
        for (const m of controller.machines.options) {
          if (!m.online) continue;
          pushValueIfPrefix({
            id: `val:machine:${m.id}`,
            kind: 'machine',
            label: m.name,
            searchToken: m.name,
            description: t('slashHub.root.machine', 'Machine'),
            icon: m.cloud ? 'cloud' : 'machine',
            selected: m.selected,
            isConfigMutation: true,
            machineOption: m,
            onExecute: () => controller.machines?.onSelect(m.id),
          });
        }
      }

      if (controller.project) {
        for (const p of controller.project.options) {
          pushValueIfPrefix({
            id: `val:project:${p.id}`,
            kind: 'option',
            label: p.label,
            searchToken: p.label,
            description: t('slashHub.root.project', 'Project'),
            icon: resolveProjectOptionIcon(p.kind),
            selected: p.selected,
            isConfigMutation: true,
            onExecute: () => controller.project?.onSelect(p.id),
          });
        }
      }

      if (controller.branch) {
        for (const b of controller.branch.options) {
          pushValueIfPrefix({
            id: `val:branch:${b.name}`,
            kind: 'option',
            label: b.name,
            searchToken: b.name,
            description: t('slashHub.root.branch', 'Branch'),
            icon: 'branch',
            selected: b.selected,
            isConfigMutation: true,
            onExecute: () => controller.branch?.onSelect(b.name),
          });
        }
      }
    }

    if (controller.permission && !controller.permission.lockedByRole) {
      for (const opt of controller.permission.options) {
        if (opt.disabled) continue;
        pushValueIfPrefix({
          id: `val:permission:${opt.value}`,
          kind: 'option',
          label: opt.label,
          searchToken: opt.value,
          description: t('slashHub.root.permission', 'Permission'),
          icon: 'permission',
          selected: opt.value === controller.permission.currentValue,
          isConfigMutation: true,
          onExecute: () => controller.permission?.onSelect(opt.value),
        });
      }
    }
  }

  scored.sort(
    (a, b) =>
      Number(Boolean(a.item.disabled)) - Number(Boolean(b.item.disabled)) ||
      compareSlashMatchRanks(a.rank, b.rank) ||
      a.order - b.order
  );

  const limited = scored.slice(0, 30);
  const firstEnabled = limited.find((entry) => !entry.item.disabled);

  return {
    scope: null,
    title: null,
    items: limited.map((entry) => entry.item),
    topMatchTier: firstEnabled ? firstEnabled.rank.tier : null,
  };
}
