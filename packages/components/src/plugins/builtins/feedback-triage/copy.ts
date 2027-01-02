import { useTranslation } from 'react-i18next';
import type { TriageSortBy } from '@lody/shared/plugins/feedback-triage';

export interface FeedbackTriageCopy {
  /** The language this copy is written in, for dates inside its sentences. */
  readonly locale: string;
  readonly title: string;
  readonly tabs: {
    readonly deck: string;
    readonly dispatched: string;
    readonly skipped: string;
    readonly all: string;
  };
  readonly source: {
    readonly all: string;
    readonly issue: string;
    readonly pr: string;
    readonly mcp: string;
    readonly custom: string;
  };
  readonly filter: {
    readonly assignee: string;
    readonly allAssignees: string;
    readonly unassigned: string;
    readonly source: string;
    readonly allSources: string;
    readonly clear: string;
  };
  readonly sort: {
    readonly label: string;
    readonly priority: string;
    readonly newest: string;
    readonly oldest: string;
    readonly sourceNewest: string;
    readonly sourceOldest: string;
    readonly updated: string;
  };
  readonly actions: {
    readonly openIntake: string;
    readonly syncing: string;
    readonly syncCards: string;
    readonly openSettings: string;
    readonly openSource: string;
    readonly assign: string;
    readonly unassign: string;
    readonly noMembers: string;
    readonly skip: string;
    readonly closePr: string;
    readonly reopenPr: string;
    readonly chooseRightAction: string;
    readonly customReplyPlaceholder: string;
    readonly customReplyAction: string;
    readonly send: string;
    readonly retry: string;
    readonly openSession: string;
    readonly analyzerSession: string;
    readonly restore: string;
    readonly delete: string;
    readonly openDeck: string;
    readonly reviewSkipped: (count: number) => string;
  };
  readonly sections: {
    readonly background: string;
    readonly nextSteps: string;
    readonly originalExcerpt: string;
    readonly suggests: (label: string) => string;
    readonly opened: (when: string) => string;
    readonly added: (when: string) => string;
  };
  readonly status: {
    readonly emptyDeck: string;
    readonly emptyList: string;
    readonly emptyFiltered: string;
    readonly pending: string;
    readonly archived: string;
    readonly tally: (dispatched: number, skipped: number) => string;
    readonly machineDisabled: string;
    readonly noMachine: string;
    readonly noOnlineMachine: string;
    readonly machineOffline: (name: string) => string;
    readonly machineOfflineLabel: (name: string) => string;
    readonly dispatchedToast: (label: string) => string;
    readonly dispatchFailed: (label: string, error: string) => string;
    readonly prClosed: (number: number) => string;
    readonly prAlreadyMerged: (number: number) => string;
    readonly prCloseFailed: (number: number, error: string) => string;
    readonly prReopenFailed: (number: number, error: string) => string;
    readonly intakeNeedsRepo: string;
    readonly intakeStarted: string;
    readonly intakeFailed: (error: string) => string;
    readonly deduplicated: string;
    readonly cardAdded: string;
    readonly cardUpdated: string;
    readonly savingCard: string;
  };
  readonly settings: {
    readonly machine: string;
    readonly dispatchSection: string;
    readonly defaultRole: string;
    readonly defaultAgent: string;
    readonly inheritRole: string;
    readonly targetProject: string;
    readonly noProject: string;
    readonly defaultRepo: string;
    readonly defaultSortBy: string;
    readonly leftSection: string;
    readonly rightSection: string;
    readonly addAction: string;
    readonly newActionLabel: string;
    readonly defaultRight: string;
    readonly setDefault: string;
    readonly buttonLabel: string;
    readonly roleOverride: string;
    readonly leftRoleOverride: string;
    readonly promptTemplate: string;
    readonly replySection: string;
    readonly replyTemplateLabel: string;
    readonly intakeSection: string;
    readonly intakeRole: string;
    readonly intakePrompt: string;
    readonly scheduledIntakeSection: string;
    readonly schedulePaused: string;
    readonly scheduleNextRun: (when: string) => string;
    readonly exportAuthorLabel: string;
    readonly exportAuthorPlaceholder: string;
    readonly exportWorkflowRow: string;
    readonly exportWorkflowButton: string;
    readonly resetDefaults: string;
    readonly cancel: string;
    readonly save: string;
    readonly saving: string;
    readonly saved: string;
    readonly validationLeft: string;
    readonly validationRight: string;
  };
}

const EN_COPY: FeedbackTriageCopy = {
  locale: 'en',
  title: 'Feedback Triage',
  tabs: {
    deck: 'Deck',
    dispatched: 'Dispatched',
    skipped: 'Skipped',
    all: 'All',
  },
  source: {
    all: 'All',
    issue: 'Issue',
    pr: 'PR',
    mcp: 'User feedback',
    custom: 'Custom',
  },
  filter: {
    assignee: 'Assignee',
    allAssignees: 'Anyone',
    unassigned: 'Unassigned',
    source: 'Source',
    allSources: 'All sources',
    clear: 'Clear filters',
  },
  sort: {
    label: 'Sort by',
    priority: 'Priority',
    newest: 'Newest created',
    oldest: 'Oldest created',
    sourceNewest: 'Source newest',
    sourceOldest: 'Source oldest',
    updated: 'Recently updated',
  },
  actions: {
    openIntake: 'Intake session',
    syncing: 'Starting…',
    syncCards: 'Pull new feedback',
    openSettings: 'Settings',
    openSource: 'Open source',
    assign: 'Assign',
    unassign: 'Unassign',
    noMembers: 'No members',
    skip: 'Skip',
    closePr: 'Close PR',
    reopenPr: 'Reopen',
    chooseRightAction: 'Choose right action',
    customReplyPlaceholder: 'Custom reply…',
    customReplyAction: 'Custom reply',
    send: 'Send',
    retry: 'Retry',
    openSession: 'Open session',
    analyzerSession: 'View analysis',
    restore: 'Restore',
    delete: 'Delete',
    openDeck: 'Open Deck',
    reviewSkipped: (count) => `Review skipped (${count})`,
  },
  sections: {
    background: 'Background',
    nextSteps: 'Next steps',
    originalExcerpt: 'Original excerpt',
    opened: (when) => `Opened ${when}`,
    added: (when) => `Added ${when}`,
    suggests: (label) => `Agent suggests “${label}”`,
  },
  status: {
    emptyDeck: 'Every card is reviewed',
    emptyList: 'No cards in this view',
    emptyFiltered: 'No cards match these filters',
    pending: 'Pending',
    archived: 'Archived',
    tally: (dispatched, skipped) => `${dispatched} dispatched, ${skipped} skipped`,
    machineDisabled: 'Enable Feedback Triage on this machine in Settings → Plugins.',
    noMachine: 'Connect a machine before configuring Feedback Triage.',
    noOnlineMachine: 'Connect an online machine with Feedback Triage enabled.',
    machineOffline: (name) => `${name} is offline.`,
    machineOfflineLabel: (name) => `${name} (offline)`,
    dispatchedToast: (label) => `Dispatched "${label}" to Agent`,
    dispatchFailed: (label, error) => `Failed to dispatch "${label}": ${error}`,
    prClosed: (number) => `PR #${number} closed`,
    prAlreadyMerged: (number) => `PR #${number} was already merged`,
    prCloseFailed: (number, error) => `Failed to close PR #${number}: ${error}`,
    prReopenFailed: (number, error) => `Failed to reopen PR #${number}: ${error}`,
    intakeNeedsRepo: 'Choose a GitHub repo or project to pull feedback from first.',
    intakeStarted: 'Agent is analyzing new items…',
    intakeFailed: (error) => `Failed to start intake Agent: ${error}`,
    deduplicated: 'Already in deck',
    cardAdded: 'Added to deck',
    cardUpdated: 'Updated in deck',
    savingCard: 'Saving card…',
  },
  settings: {
    machine: 'Machine',
    dispatchSection: 'Agent dispatch',
    defaultRole: 'Target Agent Role',
    defaultAgent: 'Machine default agent',
    inheritRole: 'Use default Role',
    targetProject: 'Target Project',
    noProject: 'Machine default',
    defaultRepo: 'Default GitHub repo',
    defaultSortBy: 'Default sort order',
    leftSection: 'Left swipe action',
    rightSection: 'Right swipe actions',
    addAction: 'Add action',
    newActionLabel: 'Custom action',
    defaultRight: 'Default right swipe',
    setDefault: 'Set default',
    buttonLabel: 'Button label',
    roleOverride: 'Agent Role override',
    leftRoleOverride: 'Left action Agent Role override',
    promptTemplate: 'Prompt template ({{card}})',
    replySection: 'Custom reply prompt',
    replyTemplateLabel: 'Template ({{reply}}, {{card}})',
    intakeSection: 'Card intake Agent',
    intakeRole: 'Intake Agent Role',
    intakePrompt: 'Intake prompt ({{repo}})',
    scheduledIntakeSection: 'Scheduled Intake',
    schedulePaused: 'Paused',
    scheduleNextRun: (when) => `Next run: ${when}`,
    exportAuthorLabel: 'Public export author',
    exportAuthorPlaceholder: 'Author or team name',
    exportWorkflowRow: 'Shareable workflow recipe',
    exportWorkflowButton: 'Export workflow (.zip)',
    resetDefaults: 'Reset defaults',
    cancel: 'Cancel',
    save: 'Save',
    saving: 'Saving…',
    saved: 'Settings saved',
    validationLeft: 'Left action label and prompt are required.',
    validationRight: 'Each right action requires both a label and a prompt.',
  },
};

/** `Intl` writes "3天前"; the product's Chinese keeps a space after a number. */
const spaced = (when: string) => when.replace(/^(\d+)(?=\D)/, '$1 ').replace(/ {2,}/, ' ');

const ZH_COPY: FeedbackTriageCopy = {
  locale: 'zh-CN',
  title: '反馈审阅',
  tabs: {
    deck: '待审阅',
    dispatched: '已派发',
    skipped: '已跳过',
    all: '全部',
  },
  source: {
    all: '全部',
    issue: 'Issue',
    pr: 'PR',
    mcp: '用户反馈',
    custom: '其他',
  },
  filter: {
    assignee: '指派人',
    allAssignees: '所有人',
    unassigned: '未指派',
    source: '来源',
    allSources: '全部来源',
    clear: '清除筛选',
  },
  sort: {
    label: '排序方式',
    priority: '优先级优先',
    newest: '最新生成',
    oldest: '最早生成',
    sourceNewest: '来源最新',
    sourceOldest: '来源最早',
    updated: '最近更新',
  },
  actions: {
    openIntake: '查看采集会话',
    syncing: '启动中…',
    syncCards: '拉取新反馈',
    openSettings: '插件设置',
    openSource: '打开来源链接',
    assign: '指派',
    unassign: '取消指派',
    noMembers: '暂无成员',
    skip: '跳过',
    closePr: '关闭 PR',
    reopenPr: '重新打开',
    chooseRightAction: '选择右滑动作',
    customReplyPlaceholder: '自定义回复…',
    customReplyAction: '自定义回复',
    send: '发送',
    retry: '重试',
    openSession: '打开会话',
    analyzerSession: '查看分析过程',
    restore: '放回待审阅',
    delete: '删除',
    openDeck: '打开审阅台',
    reviewSkipped: (count) => `查看已跳过 (${count})`,
  },
  sections: {
    background: '问题背景',
    nextSteps: '建议下一步',
    originalExcerpt: '原始内容摘录',
    opened: (when) => `${spaced(when)}提出`,
    added: (when) => `${spaced(when)}收录`,
    suggests: (label) => `Agent 建议「${label}」`,
  },
  status: {
    emptyDeck: '反馈都看完了',
    emptyList: '当前视图暂无卡片',
    emptyFiltered: '没有符合筛选条件的卡片',
    pending: '待审阅',
    archived: '已归档',
    tally: (dispatched, skipped) => `已派发 ${dispatched} 张，已跳过 ${skipped} 张`,
    machineDisabled: '请先在「设置 → 插件」中为当前机器启用反馈审阅插件。',
    noMachine: '请先连接一台机器后再配置反馈审阅插件。',
    noOnlineMachine: '请先连接在线机器并启用反馈审阅插件。',
    machineOffline: (name) => `${name} 当前离线。`,
    machineOfflineLabel: (name) => `${name}（离线）`,
    dispatchedToast: (label) => `已派发「${label}」给 Agent`,
    dispatchFailed: (label, error) => `派发「${label}」失败：${error}`,
    prClosed: (number) => `已关闭 PR #${number}`,
    prAlreadyMerged: (number) => `PR #${number} 此前已合并`,
    prCloseFailed: (number, error) => `关闭 PR #${number} 失败：${error}`,
    prReopenFailed: (number, error) => `重新打开 PR #${number} 失败：${error}`,
    intakeNeedsRepo: '请先在设置里选择要拉取反馈的 GitHub 仓库或项目。',
    intakeStarted: '已启动 Agent 分析新反馈…',
    intakeFailed: (error) => `启动采集 Agent 失败：${error}`,
    deduplicated: '卡片已存在',
    cardAdded: '已加入审阅台',
    cardUpdated: '已更新卡片',
    savingCard: '正在生成卡片…',
  },
  settings: {
    machine: '机器',
    dispatchSection: 'Agent 派发',
    defaultRole: '派往的 Agent Role',
    defaultAgent: '机器默认 Agent',
    inheritRole: '沿用默认 Role',
    targetProject: '目标项目',
    noProject: '机器默认目录',
    defaultRepo: '默认 GitHub 仓库',
    defaultSortBy: '默认排序方式',
    leftSection: '左滑动作',
    rightSection: '右滑动作',
    addAction: '新增动作',
    newActionLabel: '自定义动作',
    defaultRight: '默认右滑',
    setDefault: '设为默认',
    buttonLabel: '按钮展示文案',
    roleOverride: '覆盖 Agent Role',
    leftRoleOverride: '左滑动作 Agent Role 覆盖',
    promptTemplate: '提示词模板（可用 {{card}}）',
    replySection: '底部自定义回复模板',
    replyTemplateLabel: '模板（可用 {{reply}}、{{card}}）',
    intakeSection: '卡片采集 Agent',
    intakeRole: '采集用 Agent Role',
    intakePrompt: '采集提示词（可用 {{repo}}）',
    scheduledIntakeSection: '定时采集',
    schedulePaused: '已暂停',
    scheduleNextRun: (when) => `下次运行：${when}`,
    exportAuthorLabel: '公开导出作者',
    exportAuthorPlaceholder: '作者或团队名称',
    exportWorkflowRow: '可分享工作流配方',
    exportWorkflowButton: '导出工作流 (.zip)',
    resetDefaults: '恢复默认',
    cancel: '取消',
    save: '保存',
    saving: '保存中…',
    saved: '已保存设置',
    validationLeft: '左滑按钮文案和提示词不能为空。',
    validationRight: '每个右滑动作都必须填写文案和提示词。',
  },
};

export function getFeedbackTriageCopy(language: string | undefined): FeedbackTriageCopy {
  return language?.toLowerCase().startsWith('zh') ? ZH_COPY : EN_COPY;
}

export function useFeedbackTriageCopy(): FeedbackTriageCopy {
  const { i18n } = useTranslation();
  return getFeedbackTriageCopy(i18n.resolvedLanguage ?? i18n.language);
}

export function getTriageSortOptions(
  copy: FeedbackTriageCopy
): Array<{ value: TriageSortBy; label: string }> {
  return [
    { value: 'priority', label: copy.sort.priority },
    { value: 'newest', label: copy.sort.newest },
    { value: 'oldest', label: copy.sort.oldest },
    { value: 'source_newest', label: copy.sort.sourceNewest },
    { value: 'source_oldest', label: copy.sort.sourceOldest },
    { value: 'updated', label: copy.sort.updated },
  ];
}
