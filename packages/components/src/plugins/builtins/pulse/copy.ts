import { DEFAULT_PULSE_MODEL_LABELS, type PulseModelLabels } from './model';

export interface PulseCopy {
  readonly title: string;
  readonly subtitle: string;
  readonly traceButton: string;
  readonly traceDrawerTitle: string;
  readonly openFullPulse: string;
  readonly tabs: {
    readonly recap: string;
    readonly active: string;
    readonly trace: string;
  };
  readonly ranges: {
    readonly '24h': string;
    readonly '7d': string;
    readonly '30d': string;
    readonly all: string;
  };
  readonly rangeLong: {
    readonly '24h': string;
    readonly '7d': string;
    readonly '30d': string;
    readonly all: string;
  };
  readonly headline: {
    readonly agentHours: string;
    readonly agentHoursSub: (turns: number, threads: number) => string;
    readonly conversations: string;
    readonly conversationsSub: (fromYou: number, delegated: number) => string;
    readonly mostAtOnce: string;
    readonly mostAtOnceSub: (when: string | null) => string;
    readonly delivery: string;
    readonly deliverySub: (open: number, unpublished: number) => string;
  };
  readonly cadence: {
    readonly title: string;
    readonly subtitle: (activeDays: number, totalDays: number, typical: string) => string;
    readonly busiest: (label: string, hours: string) => string;
    readonly quiet: string;
    readonly legendLow: string;
    readonly legendMid: string;
    readonly legendHigh: string;
  };
  readonly timeSplit: {
    readonly title: string;
    readonly tools: string;
    readonly toolsDesc: string;
    readonly model: string;
    readonly modelDesc: string;
    readonly waiting: string;
    readonly waitingDesc: string;
    readonly idle: string;
    readonly idleDesc: string;
    readonly waitingTitle: string;
    readonly waitingStats: (asks: number, typical: string, longest: string) => string;
    readonly noWaits: string;
  };
  readonly models: {
    readonly title: string;
    readonly subtitle: (count: number) => string;
    readonly otherModels: (count: number) => string;
    readonly empty: string;
    readonly runsLabel: (turns: number, sessions: number) => string;
  };
  readonly handoffs: {
    readonly title: string;
    readonly subtitle: (total: number, remote: number) => string;
    readonly empty: string;
    readonly remoteBadge: (count: number) => string;
    readonly unfinishedBadge: (count: number) => string;
    readonly failedBadge: (count: number) => string;
  };
  readonly diagnostics: {
    readonly sectionTitle: string;
    readonly toolFrictionTitle: string;
    readonly toolFrictionSummary: (calls: number, commands: number, failed: number) => string;
    readonly toolFrictionHint: string;
    readonly noToolFailures: string;
    readonly contextTitle: string;
    readonly contextSummary: (compactions: number, highCount: number) => string;
    readonly contextHint: string;
    readonly noContextPressure: string;
    readonly hygieneTitle: string;
    readonly hygieneSummary: (completed: number, failed: number, cancelled: number) => string;
    readonly unpublishedLabel: (count: number) => string;
    readonly settledWorktreesLabel: (count: number) => string;
    readonly archiveWorktree: string;
    readonly cleanHygiene: string;
  };
  readonly activeFleet: {
    readonly emptyTitle: string;
    readonly emptyDesc: string;
    readonly waitingBadge: (duration: string) => string;
    readonly runningBadge: string;
    readonly offlineBadge: string;
    readonly openSession: string;
    readonly inspectTrace: string;
    readonly stopSession: string;
  };
  readonly trace: {
    readonly pickSession: string;
    readonly noSessionSelected: string;
    readonly filterNotable: string;
    readonly filterAll: string;
    readonly summaryLine: (turns: number, steps: number, failed: number) => string;
    readonly routineFolded: (count: number, duration: string) => string;
    readonly remoteTag: string;
    readonly compactionLabel: string;
    readonly retryLabel: string;
    readonly waitingLabel: string;
    readonly openChild: string;
    readonly forkBeforeTurn: string;
    readonly copyCommand: string;
    readonly copied: string;
    readonly subagentSteps: (count: number) => string;
    readonly unreportedNote: (count: number) => string;
    readonly emptySteps: string;
    readonly stepsListLabel: string;
    readonly idleBadge: string;
  };
  readonly close: string;
  readonly modelLabels: PulseModelLabels;
  readonly methodology: {
    readonly title: string;
    readonly body: (sampled: number, total: number, isSampling: boolean) => string;
    readonly inspectAll: (remaining: number) => string;
  };
}

const EN_COPY: PulseCopy = {
  title: 'Pulse',
  subtitle: 'Local execution anatomy, delegation flow, and setup diagnostics',
  traceButton: 'Trace',
  traceDrawerTitle: 'Execution Trace',
  openFullPulse: 'Open Pulse',
  tabs: {
    recap: 'Recap & Health',
    active: 'Active Runs',
    trace: 'Session Trace',
  },
  ranges: {
    '24h': '24h',
    '7d': '7d',
    '30d': '30d',
    all: 'All',
  },
  rangeLong: {
    '24h': 'Last 24 hours',
    '7d': 'Last 7 days',
    '30d': 'Last 30 days',
    all: 'All recorded history',
  },
  headline: {
    agentHours: 'Agent Hours',
    agentHoursSub: (turns, threads) => `${turns} turns · ${threads} conversations`,
    conversations: 'Conversations',
    conversationsSub: (fromYou, delegated) => `${fromYou} from you · ${delegated} delegated`,
    mostAtOnce: 'Most at Once',
    mostAtOnceSub: (when) => when ?? 'No overlapping runs yet',
    delivery: 'PRs Merged',
    deliverySub: (open, unpublished) =>
      unpublished > 0 ? `${open} open · ${unpublished} unpublished` : `${open} open`,
  },
  cadence: {
    title: 'Agents at Work, by Day',
    subtitle: (activeDays, totalDays, typical) =>
      `Active on ${activeDays} of ${totalDays} days · ${typical} on a typical active day`,
    busiest: (label, hours) => `Busiest ${label} · ${hours}`,
    quiet: 'No recorded runtime in this window',
    legendLow: 'Light',
    legendMid: 'Moderate',
    legendHigh: 'Peak',
  },
  timeSplit: {
    title: 'Where the Time Went',
    tools: 'Tools',
    toolsDesc: 'Commands, edits, and MCP calls executing',
    model: 'Model',
    modelDesc: 'Thinking, planning, and writing',
    waiting: 'Waiting on you',
    waitingDesc: 'Permission and question prompts awaiting answer',
    idle: 'Between turns',
    idleDesc: 'Idle gaps across the conversation span',
    waitingTitle: 'Waiting on You',
    waitingStats: (asks, typical, longest) =>
      `${asks} waits · typical ${typical} · longest ${longest}`,
    noWaits: 'No human approval bottlenecks recorded in this range.',
  },
  models: {
    title: 'Models',
    subtitle: (count) => `${count} models · ranked by active runtime`,
    otherModels: (count) => `${count} more`,
    empty: 'No model activity recorded in this window.',
    runsLabel: (turns, sessions) => `${turns}t · ${sessions}s`,
  },
  handoffs: {
    title: 'Handed to Agents',
    subtitle: (total, remote) =>
      remote > 0 ? `${total} handoffs · ${remote} cross-machine` : `${total} handoffs`,
    empty: 'No cross-session delegations or subagent spawns in this window.',
    remoteBadge: (count) => `${count} remote`,
    unfinishedBadge: (count) => `${count} active`,
    failedBadge: (count) => `${count} failed`,
  },
  diagnostics: {
    sectionTitle: 'Setup Diagnostics',
    toolFrictionTitle: 'Tool Friction & Failing Commands',
    toolFrictionSummary: (calls, commands, failed) =>
      `${calls} calls · ${commands} commands · ${failed} failed`,
    toolFrictionHint:
      'Repeated command or MCP failures usually point to a missing instruction in AGENTS.md or an unhealthy MCP server.',
    noToolFailures: 'Zero failing tool calls across inspected turns.',
    contextTitle: 'Context Pressure & Compactions',
    contextSummary: (compactions, highCount) =>
      `${compactions} compactions · ${highCount} threads past 85% window`,
    contextHint:
      'Threads running near capacity lose instruction fidelity. Fork or delegate fresh sub-sessions before repeated compaction.',
    noContextPressure: 'All active conversations are comfortably within context limits.',
    hygieneTitle: 'Outcomes & Workspace Hygiene',
    hygieneSummary: (completed, failed, cancelled) =>
      `${completed} finished · ${failed} failed · ${cancelled} stopped`,
    unpublishedLabel: (count) => `${count} conversations have uncommitted or unpushed changes`,
    settledWorktreesLabel: (count) =>
      `${count} settled conversations still hold active worktrees (archive to reclaim disk and keep branch)`,
    archiveWorktree: 'Archive',
    cleanHygiene: 'No failed heads, unpublished worktrees, or stale settled checkouts.',
  },
  activeFleet: {
    emptyTitle: 'All quiet across your machines',
    emptyDesc: 'Running sessions, nested delegations, and pending approvals appear here live.',
    waitingBadge: (duration) => `Waiting ${duration}`,
    runningBadge: 'Running',
    offlineBadge: 'Machine offline',
    openSession: 'Open',
    inspectTrace: 'Trace',
    stopSession: 'Stop',
  },
  trace: {
    pickSession: 'Conversation',
    noSessionSelected: 'Select a conversation to inspect its execution timeline.',
    filterNotable: 'Notable',
    filterAll: 'All steps',
    summaryLine: (turns, steps, failed) =>
      failed > 0
        ? `${turns} turns · ${steps} steps · ${failed} failed`
        : `${turns} turns · ${steps} steps`,
    routineFolded: (count, duration) => `${count} routine steps (${duration})`,
    remoteTag: 'remote',
    compactionLabel: 'Context compacted',
    retryLabel: 'Runtime retry',
    waitingLabel: 'Waiting on your answer',
    openChild: 'Open child session',
    forkBeforeTurn: 'Fork from this turn',
    copyCommand: 'Copy command',
    copied: 'Copied to clipboard',
    subagentSteps: (count) => `${count} subagent tool steps`,
    unreportedNote: (count) =>
      `${count} older tool steps predated per-tool timestamps and are placed across their owning turn.`,
    emptySteps: 'No tool calls, subagents, or delegations recorded in this conversation yet.',
    stepsListLabel: 'Execution steps',
    idleBadge: 'Idle',
  },
  close: 'Close',
  modelLabels: DEFAULT_PULSE_MODEL_LABELS,
  methodology: {
    title: 'How this is counted',
    body: (sampled, total, isSampling) =>
      `Agent hours sum each turn from start to finish; five agents working in parallel for one hour count as 5h. ${
        isSampling ? 'Inspecting' : 'Inspected'
      } turn history for ${sampled} of ${total} conversations in range directly from local workspace state — nothing is uploaded or sent externally.`,
    inspectAll: (remaining) => `Inspect remaining ${remaining}`,
  },
};

const ZH_COPY: PulseCopy = {
  title: 'Pulse',
  subtitle: '本地执行解剖、子代理编排流向与 Agent 设置体检',
  traceButton: 'Trace',
  traceDrawerTitle: '执行时间轴 (Trace)',
  openFullPulse: '打开完整 Pulse',
  tabs: {
    recap: '周期复盘与体检',
    active: '活跃运行',
    trace: '单会话 Trace',
  },
  ranges: {
    '24h': '24小时',
    '7d': '7天',
    '30d': '30天',
    all: '全部',
  },
  rangeLong: {
    '24h': '过去 24 小时',
    '7d': '过去 7 天',
    '30d': '过去 30 天',
    all: '全部已记录会话',
  },
  headline: {
    agentHours: 'Agent 累计工时',
    agentHoursSub: (turns, threads) => `${turns} 轮执行 · ${threads} 个会话`,
    conversations: '会话与委派',
    conversationsSub: (fromYou, delegated) => `${fromYou} 个你发起 · ${delegated} 个代理委派`,
    mostAtOnce: '最高并发数',
    mostAtOnceSub: (when) => when ?? '暂无并行重叠运行',
    delivery: '已合并 PR',
    deliverySub: (open, unpublished) =>
      unpublished > 0 ? `${open} 个开启 · ${unpublished} 个未推送` : `${open} 个开启`,
  },
  cadence: {
    title: '每日工作强度',
    subtitle: (activeDays, totalDays, typical) =>
      `${totalDays} 天中有 ${activeDays} 天活跃 · 典型活跃日运行 ${typical}`,
    busiest: (label, hours) => `峰值 ${label} · ${hours}`,
    quiet: '当前时间窗内暂无记录到的运行时长',
    legendLow: '轻度',
    legendMid: '中度',
    legendHigh: '高负荷',
  },
  timeSplit: {
    title: '时间都去哪了',
    tools: '工具与命令',
    toolsDesc: '终端命令、文件读写与 MCP 调用耗时',
    model: '模型思考与输出',
    modelDesc: '推理规划与代码撰写耗时',
    waiting: '等你响应',
    waitingDesc: '权限审批与提问等待人工确认',
    idle: '轮次间隔',
    idleDesc: '同一会话相邻轮次之间的停留间隙',
    waitingTitle: '人工等待瓶颈 (Waiting on You)',
    waitingStats: (asks, typical, longest) =>
      `${asks} 次等待 · 中位 ${typical} · 最长 ${longest}`,
    noWaits: '该时间窗内没有记录到权限审批阻塞。',
  },
  models: {
    title: '模型耗时分布',
    subtitle: (count) => `共 ${count} 个模型 · 按有效工作时长排序`,
    otherModels: (count) => `其余 ${count} 个模型`,
    empty: '当前时间窗内暂无模型耗时数据。',
    runsLabel: (turns, sessions) => `${turns}轮 · ${sessions}会话`,
  },
  handoffs: {
    title: '子代理与跨会话移交',
    subtitle: (total, remote) =>
      remote > 0 ? `共 ${total} 次委派 · ${remote} 次跨机器派发` : `共 ${total} 次委派`,
    empty: '当前时间窗内暂无跨会话委派或内部子代理调用。',
    remoteBadge: (count) => `${count} 跨机`,
    unfinishedBadge: (count) => `${count} 运行中`,
    failedBadge: (count) => `${count} 失败`,
  },
  diagnostics: {
    sectionTitle: '向你的设置提问（配置体检）',
    toolFrictionTitle: '工具摩擦与高频失败命令',
    toolFrictionSummary: (calls, commands, failed) =>
      `${calls} 次调用 · ${commands} 次命令 · ${failed} 次失败`,
    toolFrictionHint:
      '反复失败的命令或 MCP 调用通常意味着 AGENTS.md 缺少明确指令，或某个 MCP 服务响应异常。',
    noToolFailures: '已抽样轮次内工具调用零失败。',
    contextTitle: '上下文压力与压缩拐点',
    contextSummary: (compactions, highCount) =>
      `${compactions} 次上下文压缩 · ${highCount} 个会话超过 85% 水位`,
    contextHint:
      '接近满载或多次压缩后模型容易遗忘约束；建议在腐化前及时 Fork 或拆分子会话。',
    noContextPressure: '当前所有活跃会话均处于健康的上下文水位内。',
    hygieneTitle: '结束归因与工作区卫生',
    hygieneSummary: (completed, failed, cancelled) =>
      `${completed} 轮完成 · ${failed} 轮失败 · ${cancelled} 轮中止`,
    unpublishedLabel: (count) => `${count} 个会话有未提交或未推送的本地改动`,
    settledWorktreesLabel: (count) =>
      `${count} 个已完成(Settled)会话仍挂着活跃 Worktree（归档即可回收目录并保留分支）`,
    archiveWorktree: '归档回收',
    cleanHygiene: '没有失败滞留、未推送改动或未归档的僵尸 Worktree。',
  },
  activeFleet: {
    emptyTitle: '所有机器当前均处于空闲状态',
    emptyDesc: '正在运行的会话、子代理编排树以及等待你审批的阻塞点会实时显示在这里。',
    waitingBadge: (duration) => `等你 ${duration}`,
    runningBadge: '运行中',
    offlineBadge: '机器离线',
    openSession: '打开',
    inspectTrace: 'Trace',
    stopSession: '停止',
  },
  trace: {
    pickSession: '选择会话',
    noSessionSelected: '选择一个会话以解剖它的执行时间轴。',
    filterNotable: '关键节点',
    filterAll: '全部步骤',
    summaryLine: (turns, steps, failed) =>
      failed > 0
        ? `${turns} 轮 · ${steps} 步 · ${failed} 步失败`
        : `${turns} 轮 · ${steps} 步`,
    routineFolded: (count, duration) => `已折叠 ${count} 个常规快速步骤（共 ${duration}）`,
    remoteTag: '跨机器',
    compactionLabel: '上下文压缩',
    retryLabel: '运行时重试',
    waitingLabel: '等待你审批 / 回答',
    openChild: '打开委派子会话',
    forkBeforeTurn: '从此轮 Fork',
    copyCommand: '复制命令',
    copied: '已复制到剪贴板',
    subagentSteps: (count) => `含 ${count} 个子代理工具步骤`,
    unreportedNote: (count) =>
      `有 ${count} 个旧历史工具步骤早于精细时间戳埋点，已按所属轮次区间对齐展示。`,
    emptySteps: '该会话目前还没有工具调用、子代理或跨会话委派记录。',
    stepsListLabel: '执行步骤',
    idleBadge: '空闲',
  },
  close: '关闭',
  modelLabels: {
    unknownModel: '未知模型',
    contextCompacted: '上下文已压缩',
    runtimeRetry: '运行时重试',
    waitingOnAnswer: '等待你的回复',
    delegatedSession: '委派的会话',
    agent: 'Agent',
    subagent: '子 Agent',
  },
  methodology: {
    title: '统计口径说明',
    body: (sampled, total, isSampling) =>
      `Agent 工时累加每轮从开始到结束的跨度；5 个代理并行工作 1 小时记为 5h。当前${
        isSampling ? '正在增量读取' : '已本地解剖'
      }时间窗内 ${sampled} / ${total} 个会话的轮次明细，所有计算均在本机内存完成，不向任何外部服务上传。`,
    inspectAll: (remaining) => `继续扫描剩余 ${remaining} 个会话`,
  },
};

export function getPulseCopy(language?: string | null): PulseCopy {
  if (language && language.toLowerCase().startsWith('zh')) {
    return ZH_COPY;
  }
  return EN_COPY;
}
