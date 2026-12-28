import type { TFunction } from 'i18next';
import { getServerNow } from '@lody/shared';
import {
  AlarmClock,
  Archive,
  ArchiveRestore,
  ArrowUpCircle,
  CheckCircle2,
  CircleDot,
  Copy,
  CornerLeftUp,
  Folder,
  FolderOpen,
  GitBranch,
  GitBranchPlus,
  GitFork,
  Image,
  Info,
  Link,
  Mail,
  MoveHorizontal,
  Pencil,
  Pin,
  PinOff,
  Rocket,
  Search,
  Share2,
  SlidersHorizontal,
  Trash2,
  Unlink,
  Wand2,
} from 'lucide-react';
import { buildLocalizedSnoozePresets, formatStatusGroupLabel } from '@/lib/sidebar-status-group';
import type { SlashHubIconComponent, SlashHubMenuItem } from './slash-hub-items';
import type {
  SlashHubAutoDeliveryAction,
  SlashHubAvailabilityAction,
  SlashHubSessionActions,
} from './slash-hub-types';

export type SessionActionSubScope =
  | 'fork'
  | 'automation'
  | 'share'
  | 'copy'
  | 'open'
  | 'snooze'
  | 'status';

export type SessionActionCatalog = {
  menuItems: SlashHubMenuItem[];
  searchableItems: SlashHubMenuItem[];
  byScope: Record<SessionActionSubScope, SlashHubMenuItem[]>;
};

const EMPTY_SCOPES: Record<SessionActionSubScope, SlashHubMenuItem[]> = {
  fork: [],
  automation: [],
  share: [],
  copy: [],
  open: [],
  snooze: [],
  status: [],
};

function availabilityActionItem(
  action: SlashHubAvailabilityAction,
  fields: {
    id: string;
    label: string;
    searchToken: string;
    keywords: string;
    availableDescription?: string;
    icon: SlashHubIconComponent;
  }
): SlashHubMenuItem {
  if (action.status === 'unavailable') {
    return {
      id: fields.id,
      kind: 'action',
      label: fields.label,
      searchToken: fields.searchToken,
      keywords: fields.keywords,
      description: action.reason,
      icon: fields.icon,
      disabled: true,
    };
  }
  return {
    id: fields.id,
    kind: 'action',
    label: fields.label,
    searchToken: fields.searchToken,
    keywords: fields.keywords,
    description: fields.availableDescription,
    icon: fields.icon,
    onExecute: () => void action.onRun(),
  };
}

function buildCopyMarkdownItem(
  onCopyMarkdown: () => void | Promise<void>,
  t: TFunction
): SlashHubMenuItem {
  return {
    id: 'action:session-copy-markdown',
    kind: 'action',
    label: t('slashHub.session.copyMarkdown', 'Copy as Markdown'),
    searchToken: 'copy-markdown',
    keywords:
      'copy markdown export transcript history md 复制 导出 记录 fuzhi daochu fuzhimarkdown',
    description: t('slashHub.session.copyMarkdownDesc', 'Copy conversation history as Markdown'),
    icon: Copy,
    onExecute: () => void onCopyMarkdown(),
  };
}

function buildAutoDeliveryItem(ad: SlashHubAutoDeliveryAction, t: TFunction): SlashHubMenuItem {
  const isEnabled = ad.status === 'on' || (ad.status === 'disabled' && ad.enabled);
  const stateLabel = isEnabled ? t('slashHub.toggle.on', 'On') : t('slashHub.toggle.off', 'Off');
  const common = {
    id: 'action:session-auto-delivery',
    kind: 'action' as const,
    label: t('sessions.autoDelivery.title', 'Auto delivery'),
    searchToken: 'auto-delivery',
    keywords:
      'autodeliver auto delivery ci merge pr automation 自动交付 自动合并 自动化 zidongjiaofu zidonghebing jiaofu',
    icon: Rocket,
  };
  if (ad.status === 'disabled') {
    return {
      ...common,
      description: ad.reason ?? t('slashHub.session.autoDeliveryUnavailable', 'Unavailable'),
      disabled: true,
    };
  }
  return {
    ...common,
    description:
      ad.status === 'on'
        ? `${stateLabel} · ${t('slashHub.session.autoDeliveryDisableDesc', 'Turn off auto delivery')}`
        : `${stateLabel} · ${t('slashHub.session.autoDeliveryStartDesc', 'Fix CI, resolve conflicts & merge')}`,
    onExecute: ad.status === 'on' ? () => void ad.onDisable() : ad.onStart,
  };
}

function buildForkItems(
  actions: Extract<SlashHubSessionActions, { isArchived: false }>
): SlashHubMenuItem[] {
  const fork = actions.fork;
  if (!fork) return [];
  return fork.options.map((opt) => {
    const common = {
      id: `fork:${opt.id}`,
      kind: 'action' as const,
      label: opt.label,
      searchToken: opt.id,
      keywords:
        opt.id === 'new-worktree'
          ? 'fork worktree branch 分叉 新工作树 派生 fencha worktree'
          : opt.id === 'new-session'
            ? 'fork new session standalone 分叉 新会话 独立会话 派生 fencha xinhuihua'
            : 'fork workspace current branch 分叉 当前工作区 派生 fencha',
      description: opt.description,
      trailingText: opt.status,
      icon: GitFork,
    };
    if (opt.disabled || fork.isForking) {
      return { ...common, disabled: true };
    }
    return { ...common, onExecute: () => void fork.onFork(opt.id) };
  });
}

function buildAutomationItems(
  actions: Extract<SlashHubSessionActions, { isArchived: false }>,
  autoDeliveryItem: SlashHubMenuItem | null,
  t: TFunction
): SlashHubMenuItem[] {
  const items: SlashHubMenuItem[] = [];
  const auto = actions.automation;
  if (auto) {
    for (const row of auto.items) {
      const stateLabel = row.enabled
        ? t('slashHub.toggle.on', 'On')
        : t('slashHub.toggle.off', 'Off');
      const keywords =
        row.key === 'recoverCapacity'
          ? 'recover capacity quota retry continuation automation 容量恢复 额度恢复 自动重试 自动化 ronglianghuifu zidongchongshi'
          : row.key === 'archiveAfterMerge'
            ? 'archive merge pr automation 合并后自动归档 自动归档 自动化 hebingguidang zidongguidang'
            : 'compact idle context automation 空闲自动压缩 自动压缩 自动化 zidongyasuo kongxianyasuo';
      const common = {
        id: `automation:${row.key}`,
        kind: 'action' as const,
        label: row.label,
        searchToken: row.key,
        keywords,
        description: row.disabledReason ?? `${stateLabel} · ${row.description}`,
        icon: SlidersHorizontal,
        keepOpenOnEnter: true,
      };
      if (auto.disabled || row.disabledReason) {
        items.push({ ...common, disabled: true });
      } else {
        items.push({ ...common, onExecute: () => row.onToggle(!row.enabled) });
      }
    }
  }
  if (autoDeliveryItem) {
    items.push(autoDeliveryItem);
  }
  return items;
}

function buildShareItems(
  actions: Extract<SlashHubSessionActions, { isArchived: false }>,
  t: TFunction
): SlashHubMenuItem[] {
  const share = actions.share;
  if (!share) return [];
  const items: SlashHubMenuItem[] = [];
  if (share.onPublicLink) {
    items.push({
      id: 'share:public-link',
      kind: 'action',
      label: t('sessions.share.publicLink', 'Public link…'),
      searchToken: 'public-link',
      keywords: 'share public link web 公开链接 分享链接 分享 gongkailianjie fenxiang',
      icon: Link,
      onExecute: share.onPublicLink,
    });
  }
  if (share.team) {
    const team = share.team;
    const common = {
      id: 'share:team',
      kind: 'action' as const,
      label: team.label,
      searchToken: 'share-team',
      keywords: 'share team workspace 分享给团队 团队分享 分享 tuanduifenxiang fenxiang',
      icon: Share2,
    };
    items.push(
      team.status === 'disabled'
        ? { ...common, disabled: true }
        : { ...common, onExecute: () => void team.onShare() }
    );
  }
  if (share.image) {
    items.push(
      availabilityActionItem(share.image, {
        id: 'share:image',
        label: t('sessions.shareAsImage', 'Share as image…'),
        searchToken: 'share-image',
        keywords:
          'share image screenshot png export 分享图片 生成图片 截图 分享 fenxiangtupian shengchengtupian jietu',
        icon: Image,
      })
    );
  }
  return items;
}

function buildCopyItems(
  actions: Extract<SlashHubSessionActions, { isArchived: false }>,
  t: TFunction
): SlashHubMenuItem[] {
  const copy = actions.copy;
  if (!copy) return [];
  const items: SlashHubMenuItem[] = [];
  if (copy.onCopyMarkdown) {
    items.push(buildCopyMarkdownItem(copy.onCopyMarkdown, t));
  }
  if (copy.path) {
    items.push(
      availabilityActionItem(copy.path, {
        id: 'copy:path',
        label: t('sessions.copyPath', 'Copy path'),
        searchToken: 'copy-path',
        keywords:
          'copy path workspace directory folder 复制路径 工作区路径 目录 fuzhilujing lujing',
        icon: Folder,
      })
    );
  }
  if (copy.onCopyBaseBranch) {
    items.push({
      id: 'copy:base-branch',
      kind: 'action',
      label: t('sessions.copyBaseBranch', 'Copy base branch'),
      searchToken: 'copy-base-branch',
      keywords: 'copy base branch git 复制分支 基准分支 fuzhifenzhi fenzhi',
      icon: GitBranch,
      onExecute: copy.onCopyBaseBranch,
    });
  }
  if (copy.onCopyUrl) {
    const onCopyUrl = copy.onCopyUrl;
    items.push({
      id: 'copy:url',
      kind: 'action',
      label: t('sessions.copyUrl', 'Copy URL'),
      searchToken: 'copy-url',
      keywords: 'copy url link 复制链接 网址 fuzhilianjie lianjie',
      icon: Link,
      onExecute: () => void onCopyUrl(),
    });
  }
  if (copy.onCopyDeepLink) {
    const onCopyDeepLink = copy.onCopyDeepLink;
    items.push({
      id: 'copy:deeplink',
      kind: 'action',
      label: t('sessions.copyDeepLink', 'Copy deeplink'),
      searchToken: 'copy-deeplink',
      keywords:
        'copy deeplink deep link lody 复制深度链接 深度链接 shendulianjie fuzhishendulianjie',
      icon: Link,
      onExecute: () => void onCopyDeepLink(),
    });
  }
  return items;
}

function buildOpenInItems(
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
      icon: FolderOpen,
      onExecute: ide.onOpen,
    });
  }
  if (openIn.fileManager) {
    items.push({
      id: 'open:file-manager',
      kind: 'action',
      label: openIn.fileManager.label,
      searchToken: 'open-folder',
      keywords:
        'open folder finder explorer reveal directory 打开文件夹 访达 资源管理器 目录 dakaiwenjianjia fangda mulu',
      icon: FolderOpen,
      onExecute: openIn.fileManager.onOpen,
    });
  }
  return items;
}

function buildSnoozeItems(
  actions: Extract<SlashHubSessionActions, { isArchived: false }>,
  statusGroup: ReturnType<Extract<SlashHubSessionActions, { isArchived: false }>['getStatusGroup']>,
  t: TFunction
): SlashHubMenuItem[] {
  const items: SlashHubMenuItem[] = [];
  if (statusGroup === 'later' && actions.onMoveToFocus) {
    const onMoveToFocus = actions.onMoveToFocus;
    items.push({
      id: 'snooze:cancel',
      kind: 'action',
      label: t('slashHub.session.cancelSnooze', 'Cancel snooze'),
      searchToken: 'cancel',
      keywords: 'unsnooze focus return',
      description: t('slashHub.session.cancelSnoozeDesc', 'Cancel snooze and return to Focus'),
      icon: ArrowUpCircle,
      onExecute: () => void onMoveToFocus(),
    });
  }
  if (actions.snooze) {
    const { onSnooze, onOpenCustom } = actions.snooze;
    for (const preset of buildLocalizedSnoozePresets(new Date(getServerNow()), t)) {
      items.push({
        id: `snooze:preset:${preset.id}`,
        kind: 'action',
        label: preset.label,
        searchToken: preset.id,
        keywords: `${preset.label} ${preset.countdown}`,
        trailingText: preset.countdown,
        icon: AlarmClock,
        onExecute: () => void onSnooze(preset.timestamp),
      });
    }
    if (onOpenCustom) {
      items.push({
        id: 'snooze:custom',
        kind: 'action',
        label: t('sessions.contextMenu.snoozeCustom', 'Custom time…'),
        searchToken: 'custom',
        keywords: 'pick date time custom',
        icon: AlarmClock,
        onExecute: onOpenCustom,
      });
    }
  }
  return items;
}

function buildStatusItems(
  actions: Extract<SlashHubSessionActions, { isArchived: false }>,
  statusGroup: ReturnType<Extract<SlashHubSessionActions, { isArchived: false }>['getStatusGroup']>,
  t: TFunction
): SlashHubMenuItem[] {
  const items: SlashHubMenuItem[] = [];
  if (actions.onMoveToFocus || statusGroup === 'focus') {
    const onMoveToFocus = actions.onMoveToFocus;
    items.push({
      id: 'status:focus',
      kind: 'action',
      label: t('sidebar.status.focus', 'Focus'),
      searchToken: 'focus',
      keywords: 'active unsettle unsnooze',
      description: t('slashHub.session.statusFocusDesc', 'Keep in active Focus list'),
      icon: ArrowUpCircle,
      selected: statusGroup === 'focus',
      reserveCheckSlot: true,
      onExecute:
        statusGroup === 'focus' || !onMoveToFocus ? () => undefined : () => void onMoveToFocus(),
    });
  }
  if (actions.snooze) {
    items.push({
      id: 'status:snooze',
      kind: 'scope',
      label: t('sessions.contextMenu.snooze', 'Later'),
      searchToken: 'snooze',
      keywords: 'later defer snooze',
      description: t('slashHub.session.snoozeDesc', 'Snooze until later'),
      icon: AlarmClock,
      targetScope: 'snooze',
      selected: statusGroup === 'later',
    });
  }
  if (actions.onSettle || statusGroup === 'settled') {
    const onSettle = actions.onSettle;
    items.push({
      id: 'status:settled',
      kind: 'action',
      label: t('sidebar.status.settled', 'Settled'),
      searchToken: 'settled',
      keywords: 'settle done complete',
      description: t('slashHub.session.settleDesc', 'Move this conversation out of Focus'),
      icon: CheckCircle2,
      selected: statusGroup === 'settled',
      reserveCheckSlot: true,
      onExecute: statusGroup === 'settled' || !onSettle ? () => undefined : () => void onSettle(),
    });
  }
  return items;
}

export function buildSessionActionCatalog(
  actions: SlashHubSessionActions,
  t: TFunction
): SessionActionCatalog {
  if (actions.isArchived) {
    const menuItems: SlashHubMenuItem[] = [];
    if (actions.onCopyMarkdown) {
      menuItems.push(buildCopyMarkdownItem(actions.onCopyMarkdown, t));
    }
    if (actions.onUnarchive) {
      const onUnarchive = actions.onUnarchive;
      menuItems.push({
        id: 'action:session-unarchive',
        kind: 'action',
        label: t('slashHub.session.unarchive', 'Unarchive conversation'),
        searchToken: 'unarchive',
        keywords: 'unarchive restore conversation 取消归档 恢复对话 quxiaoguidang huifu',
        description: t('slashHub.session.unarchiveDesc', 'Restore this conversation from Archive'),
        icon: ArchiveRestore,
        onExecute: () => void onUnarchive(),
      });
    }
    if (actions.onDelete) {
      const onDelete = actions.onDelete;
      menuItems.push({
        id: 'action:session-delete',
        kind: 'action',
        label: t('archive.delete', 'Delete permanently'),
        searchToken: 'delete',
        keywords: 'delete remove permanently 永久删除 删除 shanchu yongjiushanchu',
        description: t(
          'slashHub.session.deleteDesc',
          'Permanently delete this archived conversation'
        ),
        icon: Trash2,
        onExecute: () => void onDelete(),
      });
    }
    return { menuItems, searchableItems: menuItems, byScope: EMPTY_SCOPES };
  }

  const statusGroup = actions.getStatusGroup();
  const autoDeliveryItem = actions.autoDelivery
    ? buildAutoDeliveryItem(actions.autoDelivery, t)
    : null;
  const byScope: Record<SessionActionSubScope, SlashHubMenuItem[]> = {
    fork: buildForkItems(actions),
    automation: buildAutomationItems(actions, autoDeliveryItem, t),
    share: buildShareItems(actions, t),
    copy: buildCopyItems(actions, t),
    open: buildOpenInItems(actions),
    snooze: buildSnoozeItems(actions, statusGroup, t),
    status: buildStatusItems(actions, statusGroup, t),
  };

  const menuItems: SlashHubMenuItem[] = [];
  const canChangeStatus = Boolean(
    actions.snooze ||
    (statusGroup !== 'settled' && actions.onSettle) ||
    (statusGroup !== 'focus' && actions.onMoveToFocus)
  );

  if (statusGroup !== 'settled' && actions.onSettle) {
    const onSettle = actions.onSettle;
    menuItems.push({
      id: 'action:session-settle',
      kind: 'action',
      label: t('slashHub.session.settle', 'Settle conversation'),
      searchToken: 'settle',
      keywords: 'done complete finish status 完成 结束 移出焦点 结算 wancheng jieshu settle',
      description: t('slashHub.session.settleDesc', 'Move this conversation out of Focus'),
      icon: CheckCircle2,
      onExecute: () => void onSettle(),
    });
  }

  if (statusGroup !== 'focus' && actions.onMoveToFocus) {
    const onMoveToFocus = actions.onMoveToFocus;
    menuItems.push({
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
      icon: ArrowUpCircle,
      onExecute: () => void onMoveToFocus(),
    });
  }

  if (actions.snooze) {
    menuItems.push({
      id: 'cat:session-snooze',
      kind: 'scope',
      label: t('slashHub.session.snooze', 'Snooze'),
      searchToken: 'snooze',
      keywords: 'later defer remind tomorrow timer 稍后 推迟 提醒 延后 shaohou tuichi tixing',
      description:
        statusGroup === 'later'
          ? t('slashHub.session.snoozeActiveDesc', 'Snoozed · change duration or cancel')
          : t('slashHub.session.snoozeDesc', 'Snooze until later'),
      icon: AlarmClock,
      targetScope: 'snooze',
    });
  }

  if (canChangeStatus) {
    menuItems.push({
      id: 'cat:session-status',
      kind: 'scope',
      label: t('sessions.status.change', 'Change status'),
      searchToken: 'status',
      keywords: 'focus later snooze settled state 状态 修改状态 切换状态 zhuangtai xiugaizhuangtai',
      description:
        statusGroup === 'named' || statusGroup === 'parent'
          ? undefined
          : formatStatusGroupLabel(statusGroup, t),
      icon: CircleDot,
      targetScope: 'status',
    });
  }

  if (actions.pin) {
    const pin = actions.pin;
    menuItems.push({
      id: 'action:session-pin',
      kind: 'action',
      label: pin.enabled
        ? t('sessions.contextMenu.unpin', 'Unpin Session')
        : t('sessions.contextMenu.pin', 'Pin Session'),
      searchToken: pin.enabled ? 'unpin' : 'pin',
      keywords: 'pin unpin top 置顶 取消置顶 zhiding quxiaozhiding',
      description: pin.enabled
        ? t('slashHub.session.unpinDesc', 'Remove this conversation from Pinned')
        : t('slashHub.session.pinDesc', 'Keep this conversation at the top'),
      icon: pin.enabled ? PinOff : Pin,
      onExecute: () => void pin.onToggle(),
    });
  }

  if (actions.onMarkUnread) {
    const onMarkUnread = actions.onMarkUnread;
    menuItems.push({
      id: 'action:session-unread',
      kind: 'action',
      label: t('sessions.contextMenu.markUnread', 'Mark as unread'),
      searchToken: 'unread',
      keywords: 'unread mark read 标为未读 未读 weidu biaoweiweidu',
      description: t('slashHub.session.markUnreadDesc', 'Mark this conversation as unread'),
      icon: Mail,
      onExecute: () => void onMarkUnread(),
    });
  }

  if (actions.onRename) {
    menuItems.push({
      id: 'action:session-rename',
      kind: 'action',
      label: t('sidebar.renameChat.title', 'Rename Chat'),
      searchToken: 'rename',
      keywords: 'title edit name rename conversation 重命名 改名 标题 chongmingming gaiming biaoti',
      description: t('slashHub.session.renameDesc', 'Edit conversation title'),
      icon: Pencil,
      onExecute: actions.onRename,
    });
  }

  if (actions.aiRename) {
    menuItems.push(
      availabilityActionItem(actions.aiRename, {
        id: 'action:session-ai-rename',
        label: t('slashHub.session.aiRename', 'Auto-rename with AI'),
        searchToken: 'ai-rename',
        keywords:
          'auto rename generate title ai agent smart 自动重命名 生成标题 智能命名 zidongchongmingming shengchengbiaoti',
        availableDescription: t(
          'slashHub.session.aiRenameDesc',
          'Let the agent generate a title for this conversation'
        ),
        icon: Wand2,
      })
    );
  }

  if (actions.onOpenSearch) {
    const onOpenSearch = actions.onOpenSearch;
    menuItems.push({
      id: 'action:session-search',
      kind: 'action',
      label: t('sessions.findInConversation', 'Find in session'),
      searchToken: 'find',
      keywords: 'find search ctrl+f 搜索 查找 会话内搜索 sousuo chazhao',
      description: t('slashHub.session.findDesc', 'Search messages in this conversation'),
      icon: Search,
      onExecute: () => void onOpenSearch(),
    });
  }

  if (actions.fullWidth) {
    const fw = actions.fullWidth;
    const stateLabel = fw.enabled ? t('slashHub.toggle.on', 'On') : t('slashHub.toggle.off', 'Off');
    menuItems.push({
      id: 'toggle:session-full-width',
      kind: 'action',
      label: t('sessions.fullWidth', 'Full width'),
      searchToken: 'full-width',
      keywords: 'full width wide layout 宽屏 全宽 宽屏模式 kuanping quankuan',
      description: `${stateLabel} · ${t('slashHub.session.fullWidthDesc', 'Toggle wide conversation layout')}`,
      icon: MoveHorizontal,
      keepOpenOnEnter: true,
      onExecute: () => void fw.onToggle(),
    });
  }

  if (actions.onOpenInfo) {
    menuItems.push({
      id: 'action:session-info',
      kind: 'action',
      label: t('sessions.info.menu', 'Session info…'),
      searchToken: 'info',
      keywords: 'info details metadata 会话信息 详情 信息 xinxi xiangqing huihuaxinxi',
      description: t('slashHub.session.infoDesc', 'View repository, branch, machine & access'),
      icon: Info,
      onExecute: actions.onOpenInfo,
    });
  }

  if (byScope.fork.length > 0) {
    menuItems.push({
      id: 'cat:session-fork',
      kind: 'scope',
      label: t('sessions.forkSession', 'Fork session'),
      searchToken: 'fork',
      keywords: 'fork branch worktree clone 分叉 派生 复制会话 fencha paisheng',
      description: t('slashHub.session.forkDesc', 'Branch this conversation into a new session'),
      icon: GitFork,
      targetScope: 'fork',
    });
  }

  if (autoDeliveryItem) {
    menuItems.push(autoDeliveryItem);
  }

  if (actions.automation && actions.automation.items.length > 0) {
    menuItems.push({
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
      icon: SlidersHorizontal,
      targetScope: 'automation',
    });
  }

  if (actions.parent) {
    menuItems.push({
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
      icon: GitBranchPlus,
      onExecute: actions.parent.onOpenPicker,
    });
    if (actions.parent.onDetach) {
      const onDetach = actions.parent.onDetach;
      menuItems.push({
        id: 'action:session-detach-parent',
        kind: 'action',
        label: t('sessions.contextMenu.detachFromParent', 'Detach as standalone'),
        searchToken: 'detach',
        keywords:
          'unlink parent detach standalone 解除父对话 独立对话 取消关联 jiechufuduihua duli',
        description: t('slashHub.session.detachParentDesc', 'Remove parent conversation link'),
        icon: Unlink,
        onExecute: () => void onDetach(),
      });
    }
  }

  if (actions.relations?.openedBy) {
    const openedBy = actions.relations.openedBy;
    const common = {
      id: 'relation:opened-by',
      kind: 'action' as const,
      label: t('slashHub.session.openedBy', 'Opened by {{title}}', { title: openedBy.title }),
      searchToken: 'opened-by',
      keywords: `opened by parent related source 来源对话 关联对话 laiyuanduihua guanlianduihua ${openedBy.title}`,
      icon: CornerLeftUp,
    };
    menuItems.push(
      openedBy.onOpen ? { ...common, onExecute: openedBy.onOpen } : { ...common, disabled: true }
    );
  }

  for (const child of actions.relations?.opened ?? []) {
    const common = {
      id: `relation:opened:${child.id}`,
      kind: 'action' as const,
      label: t('slashHub.session.openedSession', 'Opened {{title}}', { title: child.title }),
      searchToken: 'opened-session',
      keywords: `opened child related 子对话 关联对话 ziduihua guanlianduihua ${child.title}`,
      icon: CornerLeftUp,
    };
    menuItems.push(
      child.onOpen ? { ...common, onExecute: child.onOpen } : { ...common, disabled: true }
    );
  }

  if (byScope.open.length > 0) {
    menuItems.push({
      id: 'cat:session-open',
      kind: 'scope',
      label: t('slashHub.session.openIn', 'Open in…'),
      searchToken: 'open',
      keywords:
        'open ide editor finder explorer folder vscode cursor 打开 编辑器 访达 目录 dakai bianjiqi fangda',
      description: t('slashHub.session.openInDesc', 'Open workspace in an editor or file manager'),
      icon: FolderOpen,
      targetScope: 'open',
    });
  }

  if (byScope.share.length > 0) {
    menuItems.push({
      id: 'cat:session-share',
      kind: 'scope',
      label: t('sharing.manager.title', 'Share'),
      searchToken: 'share',
      keywords:
        'share public link team image export 分享 公开链接 团队分享 图片 fenxiang gongkailianjie tupian',
      description: t('slashHub.session.shareDesc', 'Public link, team access & image export'),
      icon: Share2,
      targetScope: 'share',
    });
  }

  if (byScope.copy.length > 0) {
    menuItems.push({
      id: 'cat:session-copy',
      kind: 'scope',
      label: t('sessions.copy', 'Copy'),
      searchToken: 'copy',
      keywords:
        'copy markdown path branch url deeplink 复制 路径 链接 分支 fuzhi lujing lianjie markdown',
      description: t('slashHub.session.copyDesc', 'Markdown, path, branch, URL & deeplink'),
      icon: Copy,
      targetScope: 'copy',
    });
  }

  if (actions.onArchive) {
    const onArchive = actions.onArchive;
    menuItems.push({
      id: 'action:session-archive',
      kind: 'action',
      label: t('slashHub.session.archive', 'Archive conversation'),
      searchToken: 'archive',
      keywords: 'archive hide close conversation 归档 归档对话 guidang',
      description: t('slashHub.session.archiveDesc', 'Move this conversation to Archive'),
      icon: Archive,
      onExecute: () => void onArchive(),
    });
  }

  const automationWithoutDup = autoDeliveryItem
    ? byScope.automation.filter((item) => item.id !== autoDeliveryItem.id)
    : byScope.automation;
  const searchableItems: SlashHubMenuItem[] = [
    ...menuItems,
    ...byScope.fork,
    ...automationWithoutDup,
    ...byScope.share,
    ...byScope.copy,
    ...byScope.open,
  ];

  return { menuItems, searchableItems, byScope };
}
