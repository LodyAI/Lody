import type { TFunction } from 'i18next';
import {
  buildSnoozePresets,
  describeMcpServer,
  getAgentRoleEmoji,
  getServerNow,
  type AcpCommandSummary,
  type LodyMachinePresenceResources,
  type McpServerId,
} from '@lody/shared';
import type { MentionCandidate, MentionCategorySources } from '@/components/mentions/mention-registry';
import {
  compareSlashMatchRanks,
  normalizeSlashSearchTerm,
  rankSlashMatch,
  type SlashMatchRank,
} from '@/lib/command-slash-search';
import type { SlashHubScope } from '@/lib/slash-hub-trigger';
import {
  SLASH_HUB_WHATS_NEW_ENTRIES,
  WHATS_NEW_CURRENT_BATCH,
  type SlashHubWhatsNewEntry,
} from '@/lib/slash-hub-whats-new';
import {
  formatAgentRateLimitWindowLabel,
  formatRateLimitWindowDurationLabel,
  type AgentQuotaSummary,
  type QuotaTone,
} from '@/lib/session-usage';
import {
  formatCloudMachineDisplayStateLabel,
  formatCloudMachineDisplayStateShortLabel,
  formatCloudMachineShapeCompactLabel,
} from '@/lib/cloud-machines';
import { formatUsageSummaryLine } from '@/components/sessions/agent-quota-indicator';
import type {
  SlashHubAgentOption,
  SlashHubCloudMachinePower,
  SlashHubController,
  SlashHubMachineOption,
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

export type SlashHubItemKind =
  | 'scope'
  | 'action'
  | 'toggle'
  | 'option'
  | 'agent'
  | 'machine'
  | 'role'
  | 'mcp-server'
  | 'mcp-preset'
  | 'prompt'
  | 'command'
  | 'whats-new-entry';

export type SlashHubMenuItem = {
  id: string;
  kind: SlashHubItemKind;
  label: string;
  searchToken: string;
  keywords?: string;
  description?: string;
  descriptionTone?: 'normal' | 'warning' | 'critical';
  icon: SlashHubItemIcon;
  iconEmoji?: string;
  targetScope?: SlashHubScope;
  selected?: boolean;
  disabled?: boolean;
  unreadDot?: boolean;
  dismissibleWhatsNew?: boolean;
  trailingText?: string;
  weeklyQuota?: { usedPercent: number; tone: QuotaTone };
  hasChevron?: boolean;
  reserveCheckSlot?: boolean;
  onExecute?: () => void;
  isConfigMutation?: boolean;
  keepOpenOnEnter?: boolean;
  agentOption?: SlashHubAgentOption;
  machineOption?: SlashHubMachineOption;
  roleItem?: SlashHubRoleItem;
  promptCandidate?: MentionCandidate;
  commandSummary?: AcpCommandSummary;
  whatsNewEntry?: SlashHubWhatsNewEntry;
};

export type SlashHubViewResult = {
  scope: SlashHubScope | null;
  title: string | null;
  headerRight?: string | null;
  items: SlashHubMenuItem[];
  topMatchTier: number | null;
};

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

function buildRoleMenuItem(item: SlashHubRoleItem, controller: SlashHubController, t: TFunction): SlashHubMenuItem {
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
    weeklyQuota: weekly
      ? { usedPercent: weekly.usedPercent, tone: weekly.tone }
      : undefined,
    trailingText: !item.selectable ? '—' : undefined,
    isConfigMutation: true,
    roleItem: item,
    onExecute: item.selectable ? () => void controller.roles?.onSelectRole(item) : undefined,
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

function formatSessionStatusGroupLabel(
  statusGroup: SlashHubSessionActions['statusGroup'],
  t: TFunction
): string {
  switch (statusGroup) {
    case 'focus':
      return t('sidebar.status.focus', 'Focus');
    case 'later':
      return t('sidebar.status.later', 'Later');
    case 'settled':
      return t('sidebar.status.settled', 'Settled');
  }
}

export function buildCloudMachinePowerItems(
  cloudMachine: SlashHubCloudMachinePower,
  t: TFunction
): SlashHubMenuItem[] {
  const { displayState, lifecycleState, canSleep, machineName, onWake, onSleep, onStop } =
    cloudMachine;
  const stateLabel = formatCloudMachineDisplayStateLabel(displayState, t);
  const isReady = lifecycleState === 'ready';

  const canWakeNow = isReady && (displayState === 'asleep' || displayState === 'stopping');
  const wakeDisabledReason = canWakeNow
    ? undefined
    : displayState === 'awake'
      ? t('slashHub.cloudMachine.alreadyRunning', 'Already running')
      : stateLabel;

  const isActivePower = isReady && (displayState === 'awake' || displayState === 'waking');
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
      keywords: `start boot resume power cloud machine ${machineName}`,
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
      keywords: `pause suspend sleep power cloud machine ${machineName}`,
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
      keywords: `stop shutdown power off halt cloud machine ${machineName}`,
      description:
        sleepDisabledReason ??
        t('slashHub.cloudMachine.stopDesc', 'Stop {{machine}} compute instance (disk preserved)', {
          machine: machineName,
        }),
      icon: 'power-stop',
      disabled: !canSleepNow,
      onExecute: canSleepNow ? () => void (onStop ?? onSleep)() : undefined,
    },
  ];
}

function buildSessionActionRootItems(
  actions: SlashHubSessionActions,
  t: TFunction
): SlashHubMenuItem[] {
  const items: SlashHubMenuItem[] = [];
  const canChangeStatus =
    !actions.isArchived &&
    Boolean(
      actions.onSnooze ||
        (actions.statusGroup !== 'settled' && actions.onSettle) ||
        (actions.statusGroup !== 'focus' && actions.onMoveToFocus)
    );

  if (!actions.isArchived && actions.statusGroup !== 'settled' && actions.onSettle) {
    items.push({
      id: 'action:session-settle',
      kind: 'action',
      label: t('slashHub.session.settle', 'Settle conversation'),
      searchToken: 'settle',
      keywords: 'done complete finish unsettle status',
      description: t('slashHub.session.settleDesc', 'Move this conversation out of Focus'),
      icon: 'settle',
      onExecute: () => void actions.onSettle?.(),
    });
  }

  if (!actions.isArchived && actions.statusGroup !== 'focus' && actions.onMoveToFocus) {
    items.push({
      id: 'action:session-focus',
      kind: 'action',
      label: t('slashHub.session.moveToFocus', 'Move to Focus'),
      searchToken: 'focus',
      keywords: 'unsettle unsnooze focus return active status',
      description:
        actions.statusGroup === 'later'
          ? t('slashHub.session.cancelSnoozeDesc', 'Cancel snooze and return to Focus')
          : t('slashHub.session.unsettleDesc', 'Return settled conversation to Focus'),
      icon: 'focus',
      onExecute: () => void actions.onMoveToFocus?.(),
    });
  }

  if (!actions.isArchived && actions.onSnooze) {
    items.push({
      id: 'cat:session-snooze',
      kind: 'scope',
      label: t('slashHub.session.snooze', 'Snooze'),
      searchToken: 'snooze',
      keywords: 'later defer remind tomorrow timer',
      description:
        actions.statusGroup === 'later'
          ? t('slashHub.session.snoozeActiveDesc', 'Snoozed · change duration or cancel')
          : t('slashHub.session.snoozeDesc', 'Snooze until later'),
      icon: 'snooze',
      targetScope: 'snooze',
      hasChevron: true,
    });
  }

  if (canChangeStatus) {
    items.push({
      id: 'cat:session-status',
      kind: 'scope',
      label: t('sessions.status.change', 'Change status'),
      searchToken: 'status',
      keywords: 'focus later snooze settled state',
      description: formatSessionStatusGroupLabel(actions.statusGroup, t),
      icon: 'status',
      targetScope: 'status',
      hasChevron: true,
    });
  }

  if (actions.autoDelivery) {
    const ad = actions.autoDelivery;
    const stateLabel = ad.enabled
      ? t('slashHub.toggle.on', 'On')
      : t('slashHub.toggle.off', 'Off');
    items.push({
      id: 'action:session-auto-delivery',
      kind: 'action',
      label: t('sessions.autoDelivery.title', 'Auto delivery'),
      searchToken: 'auto-delivery',
      keywords: 'autodeliver ci merge pr automation',
      description: ad.disabled
        ? ad.disabledReason ?? t('slashHub.session.autoDeliveryUnavailable', 'Unavailable')
        : ad.enabled
          ? `${stateLabel} · ${t('slashHub.session.autoDeliveryDisableDesc', 'Turn off auto delivery')}`
          : `${stateLabel} · ${t('slashHub.session.autoDeliveryStartDesc', 'Fix CI, resolve conflicts & merge')}`,
      icon: 'auto-delivery',
      disabled: ad.disabled,
      onExecute: ad.disabled
        ? undefined
        : () => {
            if (ad.enabled) void ad.onDisable();
            else ad.onOpenStartDialog();
          },
    });
  }

  if (actions.onCopyMarkdown) {
    items.push({
      id: 'action:session-copy-markdown',
      kind: 'action',
      label: t('slashHub.session.copyMarkdown', 'Copy as Markdown'),
      searchToken: 'copy-markdown',
      keywords: 'copy markdown export transcript history md',
      description: t('slashHub.session.copyMarkdownDesc', 'Copy conversation history as Markdown'),
      icon: 'copy',
      onExecute: () => void actions.onCopyMarkdown?.(),
    });
  }

  if (!actions.isArchived && actions.onRename) {
    items.push({
      id: 'action:session-rename',
      kind: 'action',
      label: t('sidebar.renameChat.title', 'Rename Chat'),
      searchToken: 'rename',
      keywords: 'title edit name rename conversation',
      description: t('slashHub.session.renameDesc', 'Edit conversation title'),
      icon: 'rename',
      onExecute: actions.onRename,
    });
  }

  if (!actions.isArchived && actions.aiRename) {
    const aiRename = actions.aiRename;
    items.push({
      id: 'action:session-ai-rename',
      kind: 'action',
      label: t('slashHub.session.aiRename', 'Auto-rename with AI'),
      searchToken: 'ai-rename',
      keywords: 'auto rename generate title ai agent smart',
      description:
        aiRename.disabledReason ??
        t('slashHub.session.aiRenameDesc', 'Let the agent generate a title for this conversation'),
      icon: 'ai-rename',
      disabled: Boolean(aiRename.disabledReason),
      onExecute: aiRename.disabledReason ? undefined : () => void aiRename.onGenerate(),
    });
  }

  if (!actions.isArchived && actions.onOpenParentPicker) {
    items.push({
      id: 'action:session-parent',
      kind: 'action',
      label: actions.hasParent
        ? t('sessions.contextMenu.changeParentConversation', 'Change parent conversation…')
        : t('sessions.contextMenu.setParentConversation', 'Set parent conversation…'),
      searchToken: 'parent',
      keywords: 'parent relation reparent attach hierarchy',
      description: actions.hasParent
        ? t('slashHub.session.parentChangeDesc', 'Change or detach logical parent conversation')
        : t('slashHub.session.parentSetDesc', 'Attach under a parent conversation'),
      icon: 'parent',
      onExecute: actions.onOpenParentPicker,
    });
  }

  if (!actions.isArchived && actions.onArchive) {
    items.push({
      id: 'action:session-archive',
      kind: 'action',
      label: t('slashHub.session.archive', 'Archive conversation'),
      searchToken: 'archive',
      keywords: 'archive hide close conversation',
      description: t('slashHub.session.archiveDesc', 'Move this conversation to Archive'),
      icon: 'archive',
      onExecute: () => void actions.onArchive?.(),
    });
  } else if (actions.isArchived && actions.onUnarchive) {
    items.push({
      id: 'action:session-unarchive',
      kind: 'action',
      label: t('slashHub.session.unarchive', 'Unarchive conversation'),
      searchToken: 'unarchive',
      keywords: 'unarchive restore conversation',
      description: t('slashHub.session.unarchiveDesc', 'Restore this conversation from Archive'),
      icon: 'unarchive',
      onExecute: () => void actions.onUnarchive?.(),
    });
  }

  return items;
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
  const isSession = controller.surface === 'session';

  const whatsNewItem: SlashHubMenuItem = {
    id: 'cat:whats-new',
    kind: 'scope',
    label: t('slashHub.root.whatsNew', "What's New"),
    searchToken: 'whats-new',
    keywords: 'new changelog updates features',
    description: t('slashHub.root.whatsNewDesc', 'Slash config hub, live quota & machine metrics'),
    icon: 'sparkle',
    targetScope: 'whats-new',
    unreadDot: whatsNewUnread,
    dismissibleWhatsNew: whatsNewUnread,
    hasChevron: true,
  };

  if (whatsNewUnread) {
    items.push(whatsNewItem);
  }

  const pushRoleItem = () => {
    if (controller.roles && controller.roles.items.length > 0) {
      items.push({
        id: 'cat:role',
        kind: 'scope',
        label: t('slashHub.root.role', 'Role'),
        searchToken: 'role',
        keywords: 'roles agent role preset',
        description:
          controller.roles.activeRoleName ??
          t('slashHub.root.roleDesc', 'Switch to an Agent Role'),
        icon: 'role',
        targetScope: 'role',
        hasChevron: true,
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
        keywords: 'harness provider cli',
        description:
          controller.agent.currentConfig?.name ??
          t('slashHub.root.agentDesc', 'Choose an agent'),
        icon: 'agent',
        targetScope: controller.agent.locked ? undefined : 'agent',
        disabled: controller.agent.locked,
        weeklyQuota: weekly
          ? { usedPercent: weekly.usedPercent, tone: weekly.tone }
          : undefined,
        hasChevron: !controller.agent.locked,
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
        keywords: `cloud machine power wake start sleep pause stop shutdown ${cm.machineName}`,
        description: `${cm.machineName} · ${formatCloudMachineDisplayStateShortLabel(cm.displayState, t)}`,
        icon: 'cloud',
        targetScope: 'cloud-machine',
        hasChevron: true,
      });
    }
  };

  if (!isSession) {
    pushRoleItem();
    pushAgentItem();
  }

  if (controller.model && controller.model.options.length > 0) {
    items.push({
      id: 'cat:model',
      kind: 'scope',
      label: t('slashHub.root.model', 'Model'),
      searchToken: 'model',
      keywords: 'llm',
      description:
        controller.model.currentLabel ?? t('slashHub.root.modelDesc', 'Choose a model'),
      icon: 'model',
      targetScope: 'model',
      hasChevron: true,
    });
  }

  if (controller.reasoning && controller.reasoning.options.length > 0) {
    items.push({
      id: 'cat:reasoning',
      kind: 'scope',
      label: t('slashHub.root.reasoning', 'Reasoning'),
      searchToken: 'reasoning',
      keywords: 'effort thinking',
      description: controller.reasoning.currentLabel ?? undefined,
      icon: 'reasoning',
      targetScope: 'reasoning',
      hasChevron: true,
    });
  }

  if (isSession) {
    pushAgentItem();
  }

  if (controller.usage && (controller.usage.summary || controller.usage.onRefresh || controller.usage.contextUsedPercent != null)) {
    const summaryLine = formatUsageSummaryLine(controller.usage.summary, t);
    items.push({
      id: 'cat:usage',
      kind: 'scope',
      label: t('slashHub.root.usage', 'Usage'),
      searchToken: 'usage',
      keywords: 'quota limits rate',
      description: summaryLine ?? t('slashHub.root.usageDesc', 'View & refresh quota'),
      icon: 'usage',
      targetScope: 'usage',
      hasChevron: true,
    });
  }

  if (controller.surface === 'new-chat' && controller.machines && controller.machines.options.length > 0) {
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
      keywords: 'host computer cloud',
      description: desc ?? t('slashHub.root.machineDesc', 'Choose a machine'),
      icon: 'machine',
      targetScope: 'machine',
      hasChevron: true,
    });
  }

  if (!isSession) {
    pushCloudMachineItem();
  }

  if (controller.surface === 'new-chat' && controller.project && controller.project.options.length > 0) {
    const projectDescParts = [
      controller.project.currentLabel ?? t('slashHub.project.none', 'No project'),
      controller.project.currentBranchLabel,
    ].filter(Boolean);
    items.push({
      id: 'cat:project',
      kind: 'scope',
      label: t('slashHub.root.project', 'Project'),
      searchToken: 'project',
      keywords: 'folder repo repository directory workdir',
      description: projectDescParts.join(' · '),
      icon: 'project',
      targetScope: 'project',
      hasChevron: true,
    });
  }

  if (controller.surface === 'new-chat' && controller.branch && controller.branch.options.length > 0) {
    items.push({
      id: 'cat:branch',
      kind: 'scope',
      label: t('slashHub.root.branch', 'Branch'),
      searchToken: 'branch',
      keywords: 'git worktree',
      description: controller.branch.currentLabel ?? undefined,
      icon: 'branch',
      targetScope: 'branch',
      hasChevron: true,
    });
  }

  if (controller.permission && controller.permission.options.length > 0) {
    items.push({
      id: 'cat:permission',
      kind: 'scope',
      label: t('slashHub.root.permission', 'Permission'),
      searchToken: 'permission',
      keywords: 'mode approval sandbox',
      description: controller.permission.lockedByRole
        ? `${controller.permission.currentLabel ?? ''} · ${t('slashHub.permission.lockedByRole', 'Pinned by Role')}`
        : (controller.permission.currentLabel ?? undefined),
      icon: 'permission',
      targetScope: controller.permission.lockedByRole ? undefined : 'permission',
      disabled: controller.permission.lockedByRole,
      hasChevron: !controller.permission.lockedByRole,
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
      hasChevron: true,
    });
  }

  if (controller.onAttach) {
    items.push({
      id: 'action:attach',
      kind: 'action',
      label: t('slashHub.root.attach', 'Attach'),
      searchToken: 'attach',
      keywords: 'file image upload photo',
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
      label: t('slashHub.root.plan', 'Plan'),
      searchToken: 'plan',
      keywords: 'plan mode',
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
      hasChevron: !dynSelect.locked,
    });
  }

  for (const dynToggle of controller.dynamicToggles ?? []) {
    const stateLabel = dynToggle.enabled
      ? t('slashHub.toggle.on', 'On')
      : t('slashHub.toggle.off', 'Off');
    items.push({
      id: `toggle:config:${dynToggle.configId}`,
      kind: 'toggle',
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
      keywords: 'timer later cron delay',
      description:
        controller.scheduleDisabledReason ??
        t('slashHub.root.scheduleDesc', 'Schedule this message'),
      icon: 'schedule',
      disabled: Boolean(controller.scheduleDisabledReason),
      onExecute: controller.scheduleDisabledReason ? undefined : controller.onSchedule,
    });
  }

  if (isSession && controller.sessionActions) {
    items.push(...buildSessionActionRootItems(controller.sessionActions, t));
  }

  if (isSession) {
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
      hasChevron: true,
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
      hasChevron: true,
    });
  }

  if (!whatsNewUnread) {
    items.push(whatsNewItem);
  }

  return items;
}

function rankMenuItem(item: SlashHubMenuItem, term: string): SlashMatchRank | null {
  return rankSlashMatch(
    {
      token: item.searchToken,
      name: item.label,
      description: [item.keywords, item.description].filter(Boolean).join(' '),
    },
    term
  );
}

export function resolveSlashHubView({
  scope,
  query,
  controller,
  availableCommands,
  promptShortcutSource,
  hasBodyText,
  whatsNewUnread,
  onNavigateScope,
  onRefreshUsage,
  t,
}: {
  scope: SlashHubScope | null;
  query: string;
  controller: SlashHubController;
  availableCommands?: readonly AcpCommandSummary[];
  promptShortcutSource?: MentionCategorySources['promptShortcut'];
  hasBodyText: boolean;
  whatsNewUnread: boolean;
  onNavigateScope?: (scope: SlashHubScope) => void;
  onRefreshUsage?: () => void;
  t: TFunction;
}): SlashHubViewResult {
  const term = normalizeSlashSearchTerm(query);

  if (scope === 'whats-new') {
    const items: SlashHubMenuItem[] = SLASH_HUB_WHATS_NEW_ENTRIES.map((entry: SlashHubWhatsNewEntry) => ({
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
      hasChevron: Boolean(entry.ctaScope),
      whatsNewEntry: entry,
      onExecute: entry.ctaScope ? () => onNavigateScope?.(entry.ctaScope!) : undefined,
    }));
    const filtered = term
      ? items
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : items;
    return {
      scope,
      title: t('slashHub.root.whatsNew', "What's New"),
      headerRight: WHATS_NEW_CURRENT_BATCH.publishedDate,
      items: filtered,
      topMatchTier: filtered.length > 0 ? 0 : null,
    };
  }

  if (scope === 'role') {
    const rawItems = (controller.roles?.items ?? []).map((roleItem) =>
      buildRoleMenuItem(roleItem, controller, t)
    );
    const ordered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort(
            (a, b) =>
              Number(Boolean(a.item.disabled)) - Number(Boolean(b.item.disabled)) ||
              compareSlashMatchRanks(a.rank, b.rank) ||
              a.idx - b.idx
          )
          .map((r) => r.item)
      : [...rawItems].sort(
          (a, b) => Number(Boolean(a.disabled)) - Number(Boolean(b.disabled))
        );
    return {
      scope,
      title: t('slashHub.root.role', 'Role'),
      headerRight: t('slashHub.role.headerHint', 'Enter to switch · ⌥Enter to @mention'),
      items: ordered,
      topMatchTier: ordered.some((i) => !i.disabled) ? 0 : null,
    };
  }

  if (scope === 'agent') {
    const opts = controller.agent?.options ?? [];
    const hasAnyWeekly = opts.some((opt) => opt.quotaSummary?.weekly != null);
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
        reserveCheckSlot: hasAnyWeekly || opts.some((o) => o.selected),
        weeklyQuota: weekly
          ? { usedPercent: weekly.usedPercent, tone: weekly.tone }
          : undefined,
        isConfigMutation: true,
        agentOption: opt,
        onExecute: () =>
          controller.agent?.onSelect({
            agentId: opt.config.id,
            machineId: opt.config.machineId,
          }),
      };
    });
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : rawItems;
    return {
      scope,
      title: t('slashHub.root.agent', 'Agent'),
      headerRight: formatCompactMachineHeaderResources(
        controller.currentMachineName,
        controller.currentMachineResources,
        t
      ),
      items: filtered,
      topMatchTier: filtered.length > 0 ? 0 : null,
    };
  }

  if (scope === 'machine') {
    const opts = controller.machines?.options ?? [];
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
        onExecute: m.online ? () => controller.machines?.onSelect(m.id) : undefined,
      };
    });
    const ordered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort(
            (a, b) =>
              Number(Boolean(a.item.disabled)) - Number(Boolean(b.item.disabled)) ||
              compareSlashMatchRanks(a.rank, b.rank) ||
              a.idx - b.idx
          )
          .map((r) => r.item)
      : [...rawItems].sort((a, b) => Number(Boolean(a.disabled)) - Number(Boolean(b.disabled)));
    return {
      scope,
      title: t('slashHub.root.machine', 'Machine'),
      headerRight,
      items: ordered,
      topMatchTier: ordered.some((i) => !i.disabled) ? 0 : null,
    };
  }

  if (scope === 'model') {
    const opts = controller.model?.options ?? [];
    const currentId = controller.model?.currentId ?? null;
    const rawItems: SlashHubMenuItem[] = opts.map((opt) => ({
      id: `model:${opt.value}`,
      kind: 'option',
      label: opt.label,
      searchToken: opt.value,
      keywords: opt.description,
      description: opt.description,
      icon: 'model',
      selected: opt.value === currentId,
      disabled: opt.disabled,
      reserveCheckSlot: true,
      isConfigMutation: true,
      onExecute: opt.disabled ? undefined : () => controller.model?.onSelect(opt.value),
    }));
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : rawItems;
    return {
      scope,
      title: t('slashHub.root.model', 'Model'),
      items: filtered,
      topMatchTier: filtered.length > 0 ? 0 : null,
    };
  }

  if (scope === 'reasoning') {
    const opts = controller.reasoning?.options ?? [];
    const currentVal = controller.reasoning?.currentValue ?? null;
    const rawItems: SlashHubMenuItem[] = opts.map((opt) => ({
      id: `reasoning:${opt.value}`,
      kind: 'option',
      label: opt.label,
      searchToken: opt.value,
      description: opt.description,
      icon: 'reasoning',
      selected: opt.value === currentVal,
      disabled: opt.disabled,
      reserveCheckSlot: true,
      isConfigMutation: true,
      onExecute: opt.disabled ? undefined : () => controller.reasoning?.onSelect(opt.value),
    }));
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : rawItems;
    return {
      scope,
      title: controller.reasoning?.label ?? t('slashHub.root.reasoning', 'Reasoning'),
      items: filtered,
      topMatchTier: filtered.length > 0 ? 0 : null,
    };
  }

  if (scope === 'project') {
    const opts = controller.project?.options ?? [];
    const rawItems: SlashHubMenuItem[] = opts.map((opt) => ({
      id: `project:${opt.id}`,
      kind: 'option',
      label: opt.label,
      searchToken: opt.label,
      keywords: opt.detail,
      description: opt.detail,
      icon: 'project',
      selected: opt.selected,
      reserveCheckSlot: true,
      isConfigMutation: true,
      onExecute: () => controller.project?.onSelect(opt.id),
    }));
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : rawItems;
    return {
      scope,
      title: t('slashHub.root.project', 'Project'),
      items: filtered,
      topMatchTier: filtered.length > 0 ? 0 : null,
    };
  }

  if (scope === 'branch') {
    const opts = controller.branch?.options ?? [];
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
      onExecute: () => controller.branch?.onSelect(opt.name),
    }));
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : rawItems;
    return {
      scope,
      title: t('slashHub.root.branch', 'Branch'),
      items: filtered,
      topMatchTier: filtered.length > 0 ? 0 : null,
    };
  }

  if (scope === 'permission') {
    const opts = controller.permission?.options ?? [];
    const currentVal = controller.permission?.currentValue ?? null;
    const locked = Boolean(controller.permission?.lockedByRole);
    const rawItems: SlashHubMenuItem[] = opts.map((opt) => ({
      id: `permission:${opt.value}`,
      kind: 'option',
      label: opt.label,
      searchToken: opt.value,
      description: opt.description,
      icon: 'permission',
      selected: opt.value === currentVal,
      disabled: locked || opt.disabled,
      reserveCheckSlot: true,
      isConfigMutation: true,
      onExecute: locked || opt.disabled ? undefined : () => controller.permission?.onSelect(opt.value),
    }));
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : rawItems;
    return {
      scope,
      title: t('slashHub.root.permission', 'Permission'),
      items: filtered,
      topMatchTier: filtered.length > 0 ? 0 : null,
    };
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
        onExecute: onRefreshUsage,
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
    if (summary?.fiveHour) {
      const pct = Math.round(summary.fiveHour.usedPercent);
      items.push({
        id: 'usage:five-hour',
        kind: 'option',
        label: summary.isGemini
          ? t('sessions.usage.fiveHourGemini', '5-hour Gemini')
          : t('sessions.usage.fiveHourLimit', '5-hour limit'),
        searchToken: '5h',
        description: t('sessions.usage.usedPercent', '{{percent}}% used', { percent: pct }),
        descriptionTone: summary.fiveHour.tone,
        icon: 'usage',
        weeklyQuota: {
          usedPercent: summary.fiveHour.usedPercent,
          tone: summary.fiveHour.tone,
        },
        disabled: true,
      });
    }
    if (summary?.weekly) {
      const pct = Math.round(summary.weekly.usedPercent);
      items.push({
        id: 'usage:weekly',
        kind: 'option',
        label: summary.isGemini
          ? t('sessions.usage.weeklyGemini', 'Weekly Gemini')
          : t('sessions.usage.weeklyLimit', 'Weekly limit'),
        searchToken: 'weekly',
        description: t('sessions.usage.usedPercent', '{{percent}}% used', { percent: pct }),
        descriptionTone: summary.weekly.tone,
        icon: 'usage',
        weeklyQuota: {
          usedPercent: summary.weekly.usedPercent,
          tone: summary.weekly.tone,
        },
        disabled: true,
      });
    }
    if (summary && !summary.fiveHour && !summary.weekly && summary.windows.length > 0) {
      summary.windows.forEach((window, index) => {
        const pct = Math.round(window.usedPercent);
        const duration = formatRateLimitWindowDurationLabel(window.windowDurationSeconds, t);
        items.push({
          id: `usage:window:${index}`,
          kind: 'option',
          label: formatAgentRateLimitWindowLabel(window, duration, t),
          searchToken: duration,
          description: t('sessions.usage.usedPercent', '{{percent}}% used', { percent: pct }),
          descriptionTone: window.tone,
          icon: 'usage',
          weeklyQuota: {
            usedPercent: window.usedPercent,
            tone: window.tone,
          },
          disabled: true,
        });
      });
    }
    return {
      scope,
      title: t('slashHub.root.usage', 'Usage'),
      headerRight: summary?.planName ?? (summary?.isGemini ? 'Gemini' : null),
      items,
      topMatchTier: items.some((i) => !i.disabled) ? 0 : null,
    };
  }

  if (scope === 'snooze') {
    const actions = controller.sessionActions;
    const rawItems: SlashHubMenuItem[] = [];
    if (actions && !actions.isArchived) {
      if (actions.statusGroup === 'later' && actions.onMoveToFocus) {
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
        const now = new Date(getServerNow());
        for (const preset of buildSnoozePresets(now)) {
          const label =
            preset.id === 'oneHour'
              ? t('sessions.contextMenu.snoozeOneHour', 'In 1 hour')
              : preset.id === 'laterToday'
                ? t('sessions.contextMenu.snoozeLaterToday', 'In 3 hours')
                : preset.id === 'tomorrowMorning'
                  ? t('sessions.contextMenu.snoozeTomorrowMorning', 'Tomorrow morning')
                  : t('sessions.contextMenu.snoozeNextWeek', 'Next week');
          rawItems.push({
            id: `snooze:preset:${preset.id}`,
            kind: 'action',
            label,
            searchToken: preset.id,
            keywords: `${label} ${preset.countdown}`,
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
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : rawItems;
    return {
      scope,
      title: t('slashHub.session.snooze', 'Snooze'),
      items: filtered,
      topMatchTier: filtered.some((i) => !i.disabled) ? 0 : null,
    };
  }

  if (scope === 'status') {
    const actions = controller.sessionActions;
    const rawItems: SlashHubMenuItem[] = [];
    if (actions && !actions.isArchived) {
      if (actions.onMoveToFocus || actions.statusGroup === 'focus') {
        rawItems.push({
          id: 'status:focus',
          kind: 'option',
          label: t('sidebar.status.focus', 'Focus'),
          searchToken: 'focus',
          keywords: 'active unsettle unsnooze',
          description: t('slashHub.session.statusFocusDesc', 'Keep in active Focus list'),
          icon: 'focus',
          selected: actions.statusGroup === 'focus',
          reserveCheckSlot: true,
          onExecute:
            actions.statusGroup === 'focus' ? undefined : () => void actions.onMoveToFocus?.(),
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
          selected: actions.statusGroup === 'later',
          hasChevron: true,
        });
      }
      if (actions.onSettle || actions.statusGroup === 'settled') {
        rawItems.push({
          id: 'status:settled',
          kind: 'option',
          label: t('sidebar.status.settled', 'Settled'),
          searchToken: 'settled',
          keywords: 'settle done complete',
          description: t('slashHub.session.settleDesc', 'Move this conversation out of Focus'),
          icon: 'settle',
          selected: actions.statusGroup === 'settled',
          reserveCheckSlot: true,
          onExecute:
            actions.statusGroup === 'settled' ? undefined : () => void actions.onSettle?.(),
        });
      }
    }
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : rawItems;
    return {
      scope,
      title: t('sessions.status.change', 'Change status'),
      items: filtered,
      topMatchTier: filtered.some((i) => !i.disabled) ? 0 : null,
    };
  }

  if (scope === 'cloud-machine') {
    const cm = controller.cloudMachine;
    const rawItems = cm ? buildCloudMachinePowerItems(cm, t) : [];
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort(
            (a, b) =>
              Number(Boolean(a.item.disabled)) - Number(Boolean(b.item.disabled)) ||
              compareSlashMatchRanks(a.rank, b.rank) ||
              a.idx - b.idx
          )
          .map((r) => r.item)
      : rawItems;
    return {
      scope,
      title: cm?.machineName ?? t('slashHub.root.cloudMachine', 'Cloud machine'),
      headerRight: cm ? formatCloudMachineDisplayStateShortLabel(cm.displayState, t) : null,
      items: filtered,
      topMatchTier: filtered.some((i) => !i.disabled) ? 0 : null,
    };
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
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : rawItems;
    const enabledCount = mcp
      ? mcp.selectedIds.filter((id) => mcp.servers.some((s) => s.id === id)).length
      : 0;
    return {
      scope,
      title: t('slashHub.root.mcp', 'MCP'),
      headerRight: t('slashHub.mcp.headerHint', '{{count}} enabled · ⌘Enter done', {
        count: enabledCount,
      }),
      items: filtered,
      topMatchTier: filtered.length > 0 ? 0 : null,
    };
  }

  if (scope === 'prompts') {
    const candidates = getPromptCandidates(promptShortcutSource, term);
    const items = candidates.map(buildPromptMenuItem);
    return {
      scope,
      title: t('slashHub.root.prompts', 'Prompts'),
      items,
      topMatchTier: items.length > 0 ? 0 : null,
    };
  }

  if (scope === 'commands') {
    const cmds = hasBodyText ? [] : (availableCommands ?? []);
    const rawItems = cmds.map(buildCommandMenuItem);
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : rawItems;
    return {
      scope,
      title: t('slashHub.root.commands', 'Commands'),
      items: filtered,
      topMatchTier: filtered.length > 0 ? 0 : null,
    };
  }

  if (scope && scope.startsWith('config:')) {
    const configId = scope.slice('config:'.length);
    const dyn = controller.dynamicSelects?.find((s) => s.configId === configId);
    const opts = dyn?.options ?? [];
    const rawItems: SlashHubMenuItem[] = opts.map((opt) => ({
      id: `config:${configId}:${opt.value}`,
      kind: 'option',
      label: opt.label,
      searchToken: opt.value,
      description: opt.description,
      icon: 'config',
      selected: opt.value === dyn?.currentValue,
      disabled: dyn?.locked || opt.disabled,
      reserveCheckSlot: true,
      isConfigMutation: true,
      onExecute: dyn?.locked || opt.disabled ? undefined : () => dyn?.onSelect(opt.value),
    }));
    const filtered = term
      ? rawItems
          .map((item, idx) => ({ item, idx, rank: rankMenuItem(item, term) }))
          .filter((r): r is { item: SlashHubMenuItem; idx: number; rank: SlashMatchRank } => r.rank !== null)
          .sort((a, b) => compareSlashMatchRanks(a.rank, b.rank) || a.idx - b.idx)
          .map((r) => r.item)
      : rawItems;
    return {
      scope,
      title: dyn?.label ?? configId,
      items: filtered,
      topMatchTier: filtered.length > 0 ? 0 : null,
    };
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
      topMatchTier: rootItems.length > 0 ? 0 : null,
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
    let adjusted = item;
    if (item.kind === 'toggle') {
      const isPlan = item.id === 'toggle:plan';
      const isFast = item.id === 'toggle:fast';
      const enabled = isPlan
        ? Boolean(controller.plan?.enabled)
        : isFast
          ? Boolean(controller.fast?.enabled)
          : Boolean(
              controller.dynamicToggles?.find((d) => `toggle:config:${d.configId}` === item.id)
                ?.enabled
            );
      adjusted = {
        ...item,
        description: enabled
          ? t('slashHub.toggle.onToOff', 'On → Off')
          : t('slashHub.toggle.offToOn', 'Off → On'),
      };
    }
    pushScored(adjusted, rankMenuItem(adjusted, term));
  }

  for (const roleItem of controller.roles?.items ?? []) {
    const item = buildRoleMenuItem(roleItem, controller, t);
    pushScored(item, rankMenuItem(item, term));
  }

  for (const candidate of getPromptCandidates(promptShortcutSource, term)) {
    const item = buildPromptMenuItem(candidate);
    const rank = candidate.slashRank ?? rankMenuItem(item, term);
    pushScored(item, rank);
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
          weeklyQuota: weekly
            ? { usedPercent: weekly.usedPercent, tone: weekly.tone }
            : undefined,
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

    if (controller.surface === 'new-chat' && controller.machines) {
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

    if (controller.surface === 'new-chat' && controller.project) {
      for (const p of controller.project.options) {
        pushValueIfPrefix({
          id: `val:project:${p.id}`,
          kind: 'option',
          label: p.label,
          searchToken: p.label,
          description: t('slashHub.root.project', 'Project'),
          icon: 'project',
          selected: p.selected,
          isConfigMutation: true,
          onExecute: () => controller.project?.onSelect(p.id),
        });
      }
    }

    if (controller.surface === 'new-chat' && controller.branch) {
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

    if (controller.cloudMachine) {
      for (const powerItem of buildCloudMachinePowerItems(controller.cloudMachine, t)) {
        pushScored(powerItem, rankMenuItem(powerItem, term));
      }
    }

    if (
      controller.surface === 'session' &&
      controller.sessionActions &&
      !controller.sessionActions.isArchived &&
      controller.sessionActions.hasParent &&
      controller.sessionActions.onDetachParent
    ) {
      const detachItem: SlashHubMenuItem = {
        id: 'action:session-detach-parent',
        kind: 'action',
        label: t('sessions.contextMenu.detachFromParent', 'Detach as standalone'),
        searchToken: 'detach',
        keywords: 'unlink parent detach standalone',
        description: t('slashHub.session.detachParentDesc', 'Remove parent conversation link'),
        icon: 'unlink',
        onExecute: () => void controller.sessionActions?.onDetachParent?.(),
      };
      pushScored(detachItem, rankMenuItem(detachItem, term));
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
