export type Locale = 'en' | 'zh'

export const LANGUAGE_STORAGE_KEY = 'lody-language'

export function parseStoredLocale(value: unknown): Locale | null {
  return value === 'en' || value === 'zh' ? value : null
}

export function detectSystemLocale(): Locale {
  if (typeof navigator === 'undefined') return 'en'
  const lang = (navigator.language || '').toLowerCase()
  return lang.startsWith('zh') ? 'zh' : 'en'
}

export function detectLocale(): Locale {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(LANGUAGE_STORAGE_KEY)
      if (raw !== null) {
        const parsed = parseStoredLocale(JSON.parse(raw))
        if (parsed !== null) return parsed
      }
    }
  } catch {
    // Ignore unreadable storage and fall back to the system locale.
  }
  return detectSystemLocale()
}

export interface Copy {
  appName: string
  searchPlaceholder: string
  clearSearch: string
  activeOnly: string
  archived: string
  sortLabel: string
  sortUpdated: string
  sortCreated: string
  sortTitle: string
  groupLabel: string
  groupNone: string
  groupProject: string
  groupStatus: string
  statusAll: string
  statusRunning: string
  statusIdle: string
  statusError: string
  projectFilterLabel: string
  projectAll: string
  noProject: string
  untitledSession: string
  noSessions: string
  noMatchingSessions: string
  prevPage: string
  nextPage: string
  selectSession: string
  loadingMessages: string
  noMessages: string
  messageUnavailable: string
  loadOlder: string
  loadNewer: string
  backToLatest: string
  historyCatchingUp: string
  stop: string
  stopping: string
  composerPlaceholder: string
  send: string
  truncated: string
  loadMoreBody: string
  loadingMoreBody: string
  prevSlice: string
  collapseBody: string
  bodyLoadFailed: string
  roleUser: string
  roleAssistant: string
  roleSystem: string
  copyCode: string
  copyMessageId: string
  copiedMessageId: string
  copyMessageIdFailed: string
  jumpMessage: string
  jumpMessagePlaceholder: string
  jumpMessageSubmit: string
  jumpingMessage: string
  jumpMessageInvalid: string
  jumpMessageNotFound: string
  jumpMessageStale: string
  jumpMessageUnauthorized: string
  jumpMessageFailed: string
  connected: string
  connecting: string
  disconnected: string
  reconnect: string
  connectionFailed: string
  sendUnknown: string
  sendRejected: string
  messageTooLarge: string
  checkStatus: string
  checking: string
  newInput: string
  restoreDraft: string
  dismiss: string
  sendConfirmed: string
  sendStillUnknown: string
  statusQueued: string
  statusWaiting: string
  statusUnknown: string
  newSession: string
  closeNewSession: string
  newTitlePlaceholder: string
  newProjectLabel: string
  newAgentLabel: string
  selectProject: string
  selectAgent: string
  noProjects: string
  noAgents: string
  firstPage: string
  retry: string
  createSession: string
  creatingSession: string
  createFailed: string
  choicesLoadFailed: string
  openInNewWindow: string
  fileSuggestLabel: string
  fileSuggestSearching: string
  fileSuggestEmpty: string
  fileSuggestFailed: string
  now: string
  minutesAgo: (n: number) => string
  hoursAgo: (n: number) => string
  daysAgo: (n: number) => string
}

const EN: Copy = {
  appName: 'Lody',
  searchPlaceholder: 'Search sessions',
  clearSearch: 'Clear search',
  activeOnly: 'Active',
  archived: 'Archived',
  sortLabel: 'Sort',
  sortUpdated: 'Updated',
  sortCreated: 'Created',
  sortTitle: 'Title',
  groupLabel: 'Group',
  groupNone: 'Flat',
  groupProject: 'Project',
  groupStatus: 'Status',
  statusAll: 'All statuses',
  statusRunning: 'Running',
  statusIdle: 'Idle',
  statusError: 'Error',
  projectFilterLabel: 'Filter by project',
  projectAll: 'All projects',
  noProject: 'General',
  untitledSession: 'Untitled session',
  noSessions: 'No sessions yet',
  noMatchingSessions: 'No matching sessions',
  prevPage: 'Previous',
  nextPage: 'Next',
  selectSession: 'Select a session',
  loadingMessages: 'Loading messages…',
  noMessages: 'No messages yet',
  messageUnavailable: 'The latest version of this message is unavailable.',
  loadOlder: 'Older',
  loadNewer: 'Newer',
  backToLatest: 'Latest',
  historyCatchingUp: 'History is still catching up. Click again to continue.',
  stop: 'Stop',
  stopping: 'Stopping…',
  composerPlaceholder: 'Message…',
  send: 'Send',
  truncated: 'Truncated',
  loadMoreBody: 'Load more',
  loadingMoreBody: 'Loading…',
  prevSlice: 'Previous part',
  collapseBody: 'Collapse',
  bodyLoadFailed: 'Could not load more text.',
  roleUser: 'You',
  roleAssistant: 'Assistant',
  roleSystem: 'System',
  copyCode: 'Copy code',
  copyMessageId: 'Copy ID',
  copiedMessageId: 'Copied',
  copyMessageIdFailed: 'Copy failed',
  jumpMessage: 'Locate',
  jumpMessagePlaceholder: 'Message ID',
  jumpMessageSubmit: 'Go',
  jumpingMessage: 'Locating…',
  jumpMessageInvalid: 'Enter a valid message ID.',
  jumpMessageNotFound: 'Message not found in this session.',
  jumpMessageStale: 'Message history changed. Try again.',
  jumpMessageUnauthorized: 'Not authorized to access this message.',
  jumpMessageFailed: 'Could not locate message.',
  connected: 'Connected',
  connecting: 'Connecting…',
  disconnected: 'Disconnected',
  reconnect: 'Reconnect',
  connectionFailed: 'Unable to connect',
  sendUnknown: 'Delivery unconfirmed. Check status before sending again.',
  sendRejected: 'Message was rejected.',
  messageTooLarge: 'Message too long. Shorten it and try again.',
  checkStatus: 'Check status',
  checking: 'Checking…',
  newInput: 'Start new input',
  restoreDraft: 'Restore',
  dismiss: 'Dismiss',
  sendConfirmed: 'Message delivered.',
  sendStillUnknown: 'Still unconfirmed.',
  statusQueued: 'Queued',
  statusWaiting: 'Waiting',
  statusUnknown: 'Other',
  newSession: 'New session',
  closeNewSession: 'Close new session',
  newTitlePlaceholder: 'Session title',
  newProjectLabel: 'Project',
  newAgentLabel: 'Agent',
  selectProject: 'Select project',
  selectAgent: 'Select agent',
  noProjects: 'No local projects configured',
  noAgents: 'No agents configured',
  firstPage: 'First page',
  retry: 'Retry',
  createSession: 'Create',
  creatingSession: 'Creating…',
  createFailed: 'Could not create session.',
  choicesLoadFailed: 'Could not load options.',
  openInNewWindow: 'Open in new window',
  fileSuggestLabel: 'Project files',
  fileSuggestSearching: 'Searching project files…',
  fileSuggestEmpty: 'No matching files',
  fileSuggestFailed: 'File search unavailable',
  now: 'now',
  minutesAgo: (n) => `${n}m`,
  hoursAgo: (n) => `${n}h`,
  daysAgo: (n) => `${n}d`
}

const ZH: Copy = {
  appName: 'Lody',
  searchPlaceholder: '搜索会话',
  clearSearch: '清除搜索',
  activeOnly: '进行中',
  archived: '已归档',
  sortLabel: '排序',
  sortUpdated: '最近更新',
  sortCreated: '创建时间',
  sortTitle: '标题',
  groupLabel: '分组',
  groupNone: '不分组',
  groupProject: '项目',
  groupStatus: '状态',
  statusAll: '全部状态',
  statusRunning: '运行中',
  statusIdle: '空闲',
  statusError: '错误',
  projectFilterLabel: '按项目筛选',
  projectAll: '全部项目',
  noProject: '未关联项目',
  untitledSession: '未命名会话',
  noSessions: '暂无会话',
  noMatchingSessions: '无匹配会话',
  prevPage: '上一页',
  nextPage: '下一页',
  selectSession: '选择一个会话',
  loadingMessages: '正在加载消息…',
  noMessages: '暂无消息',
  messageUnavailable: '暂时无法读取这条消息的最新版本。',
  loadOlder: '更早',
  loadNewer: '较新',
  backToLatest: '回到最新',
  historyCatchingUp: '历史索引仍在追赶进度，请再次点击继续翻页。',
  stop: '停止',
  stopping: '正在停止…',
  composerPlaceholder: '输入消息…',
  send: '发送',
  truncated: '已截断',
  loadMoreBody: '加载更多',
  loadingMoreBody: '正在加载…',
  prevSlice: '上一段',
  collapseBody: '收起',
  bodyLoadFailed: '无法加载更多正文。',
  roleUser: '你',
  roleAssistant: '助手',
  roleSystem: '系统',
  copyCode: '复制代码',
  copyMessageId: '复制 ID',
  copiedMessageId: '已复制',
  copyMessageIdFailed: '复制失败',
  jumpMessage: '定位',
  jumpMessagePlaceholder: '输入消息 ID',
  jumpMessageSubmit: '跳转',
  jumpingMessage: '定位中…',
  jumpMessageInvalid: '请输入有效的消息 ID。',
  jumpMessageNotFound: '当前会话中未找到该消息。',
  jumpMessageStale: '消息历史已更新，请重试。',
  jumpMessageUnauthorized: '无权访问该消息。',
  jumpMessageFailed: '无法定位该消息。',
  connected: '已连接',
  connecting: '正在连接…',
  disconnected: '已断开',
  reconnect: '重新连接',
  connectionFailed: '连接失败',
  sendUnknown: '发送结果未确认，请先查证再决定是否重发。',
  sendRejected: '消息被拒绝。',
  messageTooLarge: '消息过长，请缩短后重试。',
  checkStatus: '查证状态',
  checking: '查证中…',
  newInput: '另起新输入',
  restoreDraft: '放回草稿',
  dismiss: '关闭',
  sendConfirmed: '消息已送达。',
  sendStillUnknown: '仍未确认送达。',
  statusQueued: '排队中',
  statusWaiting: '等待中',
  statusUnknown: '其他',
  newSession: '新建对话',
  closeNewSession: '收起新建对话',
  newTitlePlaceholder: '对话标题',
  newProjectLabel: '本机项目',
  newAgentLabel: 'Agent',
  selectProject: '选择项目',
  selectAgent: '选择 Agent',
  noProjects: '未配置本机项目',
  noAgents: '未配置 Agent',
  firstPage: '第一页',
  retry: '重试',
  createSession: '创建',
  creatingSession: '创建中…',
  createFailed: '创建对话失败。',
  choicesLoadFailed: '加载选项失败。',
  openInNewWindow: '在新窗口打开',
  fileSuggestLabel: '项目文件',
  fileSuggestSearching: '正在搜索项目文件…',
  fileSuggestEmpty: '未找到匹配文件',
  fileSuggestFailed: '文件搜索暂不可用',
  now: '刚刚',
  minutesAgo: (n) => `${n}分钟`,
  hoursAgo: (n) => `${n}小时`,
  daysAgo: (n) => `${n}天`
}

export function getCopy(locale: Locale): Copy {
  return locale === 'zh' ? ZH : EN
}

export function formatRelativeTime(epochMs: number, copy: Copy, nowMs = Date.now()): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return ''
  const normalizedMs = epochMs < 1e12 ? epochMs * 1000 : epochMs
  const diffSec = Math.max(0, Math.floor((nowMs - normalizedMs) / 1000))
  if (diffSec < 60) return copy.now
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return copy.minutesAgo(diffMin)
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return copy.hoursAgo(diffHr)
  return copy.daysAgo(Math.floor(diffHr / 24))
}

export function formatHistoryError(error: string, copy: Copy): string {
  if (error.trim() === 'catchingUp') return copy.historyCatchingUp
  return error
}

export function formatStatusLabel(status: string, copy: Copy): string {
  switch (status.toLowerCase()) {
    case 'running':
    case 'busy':
    case 'initializing':
    case 'settling':
      return copy.statusRunning
    case 'idle':
      return copy.statusIdle
    case 'error':
    case 'failed':
      return copy.statusError
    case 'queued':
      return copy.statusQueued
    case 'waiting':
    case 'requestpermission':
    case 'waiting_permission':
      return copy.statusWaiting
    default:
      return copy.statusUnknown
  }
}
