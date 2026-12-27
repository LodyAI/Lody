import type { PlatformCapability } from '@lody/platform';
import type { SettingsTabId } from './settings-tab-ids';

export type SettingsEncryptionTarget = 'devices' | 'recovery' | 'security';

export interface SettingsSearchItemDefinition {
  readonly id: string;
  readonly tabId: SettingsTabId;
  /** DOM `data-settings-search-id` (or `#id`) to scroll & highlight after navigating. */
  readonly anchorId?: string;
  /** Expand the collapsed "Advanced" disclosure in Preferences before scrolling. */
  readonly requiresAdvanced?: boolean;
  /** Initial sub-section when navigating into Settings > Encryption. */
  readonly encryptionSection?: SettingsEncryptionTarget;
  readonly labelKey: string;
  readonly defaultLabel: string;
  readonly descriptionKey?: string;
  readonly defaultDescription?: string;
  /** Optional parent section heading inside the tab (for breadcrumb context and matching). */
  readonly sectionKey?: string;
  readonly defaultSection?: string;
  /** Search-only aliases (technical terms & common synonyms). Not displayed as UI copy. */
  readonly keywords?: readonly string[];
  readonly electronOnly?: boolean;
  readonly desktopOnly?: boolean;
  readonly nativeOnly?: boolean;
  readonly nativeIosOnly?: boolean;
  readonly requiresDeveloperMode?: boolean;
  readonly requiresBotMode?: boolean;
  readonly requiresSchedules?: boolean;
  readonly requiresConversationSearch?: boolean;
  readonly requiresQueuedGuide?: boolean;
  readonly requiresE2eeWorkspaces?: boolean;
  readonly requiresCapability?: PlatformCapability;
}

export interface SettingsSearchTabDescriptor {
  readonly id: SettingsTabId;
  readonly labelKey: string;
  readonly descriptionKey: string;
  readonly parent?: SettingsTabId;
  readonly desktopOnly?: boolean;
}

export interface SettingsSearchContext {
  readonly isElectron: boolean;
  readonly isMobile: boolean;
  readonly isNative: boolean;
  readonly isNativeIOS: boolean;
  readonly developerModeEnabled: boolean;
  readonly botModeEnabled: boolean;
  readonly schedulesAllowed: boolean;
  readonly conversationSearchAvailable: boolean;
  readonly queuedMessageBehavior: 'queue' | 'guide';
  readonly e2eeWorkspacesAvailable: boolean;
  readonly hasCapability: (capability: PlatformCapability) => boolean;
}

export interface SettingsSearchEntry {
  readonly id: string;
  readonly kind: 'tab' | 'setting';
  readonly tabId: SettingsTabId;
  readonly anchorId?: string;
  readonly requiresAdvanced?: boolean;
  readonly encryptionSection?: SettingsEncryptionTarget;
  readonly label: string;
  readonly description: string;
  readonly tabLabel: string;
  readonly sectionLabel: string;
  readonly breadcrumb: string;
  readonly keywords: readonly string[];
}

export interface SettingsSearchResult {
  readonly entry: SettingsSearchEntry;
  readonly score: number;
}

export interface TextHighlightSegment {
  readonly text: string;
  readonly match: boolean;
}

export type SettingsSearchTranslate = (key: string, defaultValue?: string) => string;

/** Search-only keywords attached to tabs so common aliases match even without repeating labels. */
export const SETTINGS_TAB_KEYWORDS: Partial<Record<SettingsTabId, readonly string[]>> = {
  account: ['profile', 'email', 'avatar', 'sign out', 'logout', '个人资料', '账号', '头像', '退出'],
  preferences: ['general', 'appearance', 'theme', 'font', '通用', '偏好', '外观'],
  'keyboard-shortcuts': ['hotkey', 'keybinding', 'shortcut', 'keys', '快捷键', '热键'],
  workspace: ['organization', 'team', 'slug', '工作区', '团队'],
  people: ['members', 'invite', 'role', 'permissions', '成员', '邀请', '权限'],
  encryption: ['e2ee', 'end-to-end', 'keys', 'recovery', '加密', '密钥', '恢复'],
  shares: ['share', 'links', 'public', 'published', '分享', '公开链接'],
  data: ['export', 'import', 'backup', 'bundle', '导出', '导入', '备份'],
  machines: ['host', 'daemon', 'device', 'computer', 'remote', '机器', '设备', '主机'],
  projects: ['repo', 'repository', 'folder', 'worktree', 'skills', '项目', '仓库', '目录'],
  github: ['git', 'gitlab', 'oauth', 'pr', 'pull request', '集成'],
  agents: ['provider', 'model', 'claude', 'codex', 'deepseek', 'gemini', 'api key', '模型', '供应商'],
  'lody-agent': ['harness', 'sorbet', 'agent'],
  bot: ['connector', 'feishu', 'discord', '飞书', '机器人'],
  memory: ['nmem', 'knowledge', 'context', '记忆'],
  'agent-roles': ['persona', 'system prompt', 'role', '角色', '提示词'],
  'prompt-shortcuts': ['slash', 'template', 'snippet', '指令', '模板', '快捷指令'],
  mcp: ['model context protocol', 'tools', 'server', 'stdio', 'oauth', '插件', '工具'],
  'ai-usage': ['stats', 'tokens', 'cost', 'analytics', '用量', '统计', '费用'],
  billing: ['plan', 'subscription', 'invoice', 'payment', 'pro', '账单', '订阅', '发票'],
  plugins: ['extensions', 'workflow', '扩展', '插件'],
  feedback: ['bug', 'report', 'issue', '反馈', '建议'],
  about: ['version', 'update', 'license', 'changelog', '关于', '版本', '更新'],
};

/**
 * Individual configuration items indexed across Settings pages.
 * All visible text reuses the exact i18n keys already owned by each page.
 */
export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItemDefinition[] = [
  // ── Preferences › Appearance ───────────────────────────────────────────────
  {
    id: 'pref-theme',
    tabId: 'preferences',
    anchorId: 'pref-theme',
    labelKey: 'settings.theme.label',
    defaultLabel: 'Theme',
    sectionKey: 'settings.tabs.appearance',
    defaultSection: 'Appearance',
    keywords: ['dark', 'light', 'system', 'color', 'appearance', '主题', '深色', '暗色', '浅色', '外观'],
  },
  {
    id: 'pref-language',
    tabId: 'preferences',
    anchorId: 'pref-language',
    labelKey: 'settings.language.label',
    defaultLabel: 'Language',
    sectionKey: 'settings.tabs.appearance',
    defaultSection: 'Appearance',
    keywords: ['locale', 'i18n', 'english', 'chinese', 'japanese', '语言', '中文', '英文'],
  },
  {
    id: 'pref-font-size',
    tabId: 'preferences',
    anchorId: 'pref-font-size',
    labelKey: 'settings.conversationFontSize.label',
    defaultLabel: 'Font size',
    sectionKey: 'settings.tabs.appearance',
    defaultSection: 'Appearance',
    keywords: ['text size', 'scale', 'zoom', 'typography', '字号', '字体大小'],
  },
  {
    id: 'pref-wide-mode',
    tabId: 'preferences',
    anchorId: 'pref-wide-mode',
    labelKey: 'settings.conversationWideMode.label',
    defaultLabel: 'Full width',
    sectionKey: 'settings.tabs.appearance',
    defaultSection: 'Appearance',
    keywords: ['wide', 'width', 'layout', 'column', '宽屏', '全宽', '布局'],
  },

  // ── Preferences › Input (mobile / native) ──────────────────────────────────
  {
    id: 'pref-mobile-keyboard-action',
    tabId: 'preferences',
    anchorId: 'pref-mobile-keyboard-action',
    labelKey: 'settings.input.mobileKeyboardAction.label',
    defaultLabel: 'Keyboard return key',
    sectionKey: 'settings.input.title',
    defaultSection: 'Input',
    nativeOnly: true,
    keywords: ['enter', 'return', 'send', 'newline', '回车', '换行', '发送'],
  },
  {
    id: 'pref-ios-live-activities',
    tabId: 'preferences',
    anchorId: 'pref-ios-live-activities',
    labelKey: 'settings.liveActivities.enableToggle',
    defaultLabel: 'Enable Dynamic Island',
    descriptionKey: 'settings.liveActivities.description',
    defaultDescription: 'Show running conversations and permission requests in Live Activities.',
    sectionKey: 'settings.liveActivities.title',
    defaultSection: 'Dynamic Island',
    nativeIosOnly: true,
    keywords: ['live activity', 'dynamic island', 'ios', '灵动岛', '实时活动'],
  },

  // ── Preferences › Conversations ────────────────────────────────────────────
  {
    id: 'pref-queued-message-behavior',
    tabId: 'preferences',
    anchorId: 'pref-queued-message-behavior',
    labelKey: 'settings.general.sessions.queuedMessageBehavior.label',
    defaultLabel: 'Queued message behavior',
    descriptionKey: 'settings.general.sessions.queuedMessageBehavior.helper',
    defaultDescription: 'For messages you send while the agent is working.',
    sectionKey: 'settings.general.sections.conversations',
    defaultSection: 'Conversations',
    keywords: ['queue', 'steer', 'guide', 'follow-up', '排队', '引导', '插队'],
  },
  {
    id: 'pref-steer-force-interrupt',
    tabId: 'preferences',
    anchorId: 'pref-steer-force-interrupt',
    labelKey: 'settings.general.sessions.queuedMessageBehavior.forceInterrupt.label',
    defaultLabel: "Force interrupt and send when steering isn't supported",
    descriptionKey: 'settings.general.sessions.queuedMessageBehavior.forceInterrupt.helper',
    defaultDescription:
      'For protocols that do not support mid-run steering, cancel the active turn and send your message instead of waiting for it to finish.',
    sectionKey: 'settings.general.sections.conversations',
    defaultSection: 'Conversations',
    requiresQueuedGuide: true,
    keywords: ['interrupt', 'cancel', 'steer', '打断', '中断'],
  },
  {
    id: 'pref-pr-link-destination',
    tabId: 'preferences',
    anchorId: 'pref-pr-link-destination',
    labelKey: 'settings.general.prLinkDestination.label',
    defaultLabel: 'Pull request links',
    descriptionKey: 'settings.general.prLinkDestination.helper',
    defaultDescription: 'Where pull request links open by default.',
    sectionKey: 'settings.general.sections.conversations',
    defaultSection: 'Conversations',
    keywords: ['pr', 'pull request', 'browser', 'panel', '链接', '浏览器'],
  },
  {
    id: 'pref-conversation-search',
    tabId: 'preferences',
    anchorId: 'pref-conversation-search',
    labelKey: 'settings.general.conversationSearch.label',
    defaultLabel: 'Conversation content search',
    descriptionKey: 'settings.general.conversationSearch.helper',
    defaultDescription:
      'Index messages on this computer for fast search. Turning this off deletes the local search index.',
    sectionKey: 'settings.general.sections.conversations',
    defaultSection: 'Conversations',
    requiresConversationSearch: true,
    keywords: ['full-text', 'index', 'search', 'fts', '全文搜索', '索引'],
  },
  {
    id: 'pref-notifications',
    tabId: 'preferences',
    anchorId: 'pref-notifications',
    labelKey: 'settings.notifications.enableToggleDesktop',
    defaultLabel: 'Enable desktop notifications',
    sectionKey: 'settings.general.sections.conversations',
    defaultSection: 'Conversations',
    desktopOnly: true,
    keywords: ['notification', 'alert', 'push', 'sound', '通知', '提醒', '推送'],
  },
  {
    id: 'pref-notifications-mobile',
    tabId: 'preferences',
    anchorId: 'pref-notifications',
    labelKey: 'settings.notifications.enableToggle',
    defaultLabel: 'Enable push notifications',
    sectionKey: 'settings.general.sections.conversations',
    defaultSection: 'Conversations',
    nativeOnly: true,
    keywords: ['notification', 'alert', 'push', '通知', '提醒', '推送'],
  },
  {
    id: 'pref-suppress-mobile-push',
    tabId: 'preferences',
    anchorId: 'pref-suppress-mobile-push',
    labelKey: 'settings.general.suppressMobilePushWhenFocused.label',
    defaultLabel: 'Pause phone notifications while Lody is open on this computer',
    descriptionKey: 'settings.general.suppressMobilePushWhenFocused.helper',
    defaultDescription:
      'While the Lody app is open on this computer, your phone gets no notifications.',
    sectionKey: 'settings.general.sections.conversations',
    defaultSection: 'Conversations',
    electronOnly: true,
    requiresCapability: 'notifications',
    keywords: ['phone', 'mobile', 'push', 'mute', 'focus', '手机通知', '静音'],
  },

  // ── Preferences › Sidebar ──────────────────────────────────────────────────
  {
    id: 'pref-sidebar-bot',
    tabId: 'preferences',
    anchorId: 'pref-sidebar-bot',
    labelKey: 'bot.nav',
    defaultLabel: 'Bot',
    sectionKey: 'settings.general.sections.sidebar',
    defaultSection: 'Sidebar',
    requiresBotMode: true,
    keywords: ['sidebar', 'navigation', 'hide', 'show', '侧边栏', '导航'],
  },
  {
    id: 'pref-sidebar-today',
    tabId: 'preferences',
    anchorId: 'pref-sidebar-today',
    labelKey: 'today.nav',
    defaultLabel: 'Today',
    sectionKey: 'settings.general.sections.sidebar',
    defaultSection: 'Sidebar',
    keywords: ['sidebar', 'navigation', 'daily', 'notes', '侧边栏', '导航', '今日'],
  },
  {
    id: 'pref-sidebar-prs',
    tabId: 'preferences',
    anchorId: 'pref-sidebar-prs',
    labelKey: 'prs.nav',
    defaultLabel: 'Pull Requests',
    sectionKey: 'settings.general.sections.sidebar',
    defaultSection: 'Sidebar',
    keywords: ['sidebar', 'navigation', 'pr', 'github', '侧边栏', '导航'],
  },
  {
    id: 'pref-sidebar-schedules',
    tabId: 'preferences',
    anchorId: 'pref-sidebar-schedules',
    labelKey: 'schedules.title',
    defaultLabel: 'Schedules',
    sectionKey: 'settings.general.sections.sidebar',
    defaultSection: 'Sidebar',
    requiresSchedules: true,
    keywords: ['sidebar', 'navigation', 'cron', 'recurring', '侧边栏', '定时任务'],
  },

  // ── Preferences › This computer (Electron) ─────────────────────────────────
  {
    id: 'pref-cli-auto-start',
    tabId: 'preferences',
    anchorId: 'cli-auto-start',
    labelKey: 'settings.general.cliAutoStart.label',
    defaultLabel: 'Run local agent',
    descriptionKey: 'settings.general.cliAutoStart.helper',
    defaultDescription: 'Turn off to use Lody only to control agents on other machines.',
    sectionKey: 'settings.general.sections.thisComputer',
    defaultSection: 'This computer',
    electronOnly: true,
    keywords: ['daemon', 'local', 'agent', 'startup', '本地代理', '后台进程'],
  },
  {
    id: 'pref-auto-launch',
    tabId: 'preferences',
    anchorId: 'pref-auto-launch',
    labelKey: 'settings.general.autoLaunch.label',
    defaultLabel: 'Launch at startup',
    sectionKey: 'settings.general.sections.thisComputer',
    defaultSection: 'This computer',
    electronOnly: true,
    keywords: ['login', 'boot', 'autostart', '开机自启', '自启动'],
  },
  {
    id: 'pref-auto-launch-hide',
    tabId: 'preferences',
    anchorId: 'pref-auto-launch-hide',
    labelKey: 'settings.general.autoLaunch.hideWindowLabel',
    defaultLabel: 'Hide window on auto-launch',
    sectionKey: 'settings.general.sections.thisComputer',
    defaultSection: 'This computer',
    electronOnly: true,
    keywords: ['login', 'minimize', 'tray', 'background', '隐藏窗口', '静默启动'],
  },
  {
    id: 'pref-path-launchers',
    tabId: 'preferences',
    anchorId: 'path-launchers',
    labelKey: 'settings.pathLaunchers.title',
    defaultLabel: 'Open with',
    descriptionKey: 'settings.pathLaunchers.description',
    defaultDescription: "The app a session header's Open button uses.",
    sectionKey: 'settings.general.sections.thisComputer',
    defaultSection: 'This computer',
    electronOnly: true,
    keywords: ['vscode', 'cursor', 'ide', 'editor', 'finder', 'terminal', 'launcher', '打开方式', '编辑器'],
  },

  // ── Preferences › Advanced › Text & Terminal ───────────────────────────────
  {
    id: 'pref-interface-font',
    tabId: 'preferences',
    anchorId: 'pref-interface-font',
    requiresAdvanced: true,
    labelKey: 'settings.interfaceFontFamily.label',
    defaultLabel: 'Interface font',
    descriptionKey: 'settings.interfaceFontFamily.helper',
    defaultDescription: 'Choose an installed font for the interface and conversation content.',
    sectionKey: 'settings.appearance.sections.text',
    defaultSection: 'Text',
    electronOnly: true,
    keywords: ['font', 'family', 'typeface', 'ui font', '界面字体', '字体'],
  },
  {
    id: 'pref-inline-math',
    tabId: 'preferences',
    anchorId: 'pref-inline-math',
    requiresAdvanced: true,
    labelKey: 'settings.inlineMath.label',
    defaultLabel: 'Render inline math',
    descriptionKey: 'settings.inlineMath.helper',
    defaultDescription: 'Typeset $...$ and \\(...\\) in Markdown.',
    sectionKey: 'settings.appearance.sections.text',
    defaultSection: 'Text',
    keywords: ['latex', 'katex', 'formula', 'math', 'markdown', '公式', '数学'],
  },
  {
    id: 'pref-extended-code-languages',
    tabId: 'preferences',
    anchorId: 'pref-extended-code-languages',
    requiresAdvanced: true,
    labelKey: 'settings.extendedCodeLanguages.label',
    defaultLabel: 'Extended code languages',
    descriptionKey: 'settings.extendedCodeLanguages.helper',
    defaultDescription:
      'Adds syntax grammars for more code languages. Each grammar loads when first used and can slow that render.',
    sectionKey: 'settings.appearance.sections.text',
    defaultSection: 'Text',
    keywords: ['syntax', 'highlight', 'grammar', 'shiki', 'code block', '语法高亮', '代码高亮'],
  },
  {
    id: 'pref-font-ligatures',
    tabId: 'preferences',
    anchorId: 'pref-font-ligatures',
    requiresAdvanced: true,
    labelKey: 'settings.fontLigatures.label',
    defaultLabel: 'Font ligatures',
    descriptionKey: 'settings.fontLigatures.helper',
    defaultDescription: 'Applies to conversation, code, and tool output.',
    sectionKey: 'settings.appearance.sections.text',
    defaultSection: 'Text',
    keywords: ['font', 'ligature', 'fira code', 'jetbrains mono', '连字', '字体连字'],
  },
  {
    id: 'pref-terminal-font',
    tabId: 'preferences',
    anchorId: 'pref-terminal-font',
    requiresAdvanced: true,
    labelKey: 'settings.terminal.fontFamily.label',
    defaultLabel: 'Font',
    sectionKey: 'settings.terminal.title',
    defaultSection: 'Terminal',
    electronOnly: true,
    keywords: ['terminal', 'monospace', 'font', 'console', 'pty', '终端字体', '等宽字体'],
  },
  {
    id: 'pref-terminal-font-size',
    tabId: 'preferences',
    anchorId: 'pref-terminal-font-size',
    requiresAdvanced: true,
    labelKey: 'settings.terminal.fontSize.label',
    defaultLabel: 'Font size',
    sectionKey: 'settings.terminal.title',
    defaultSection: 'Terminal',
    electronOnly: true,
    keywords: ['terminal', 'font size', 'pty', '终端字号', '终端字体大小'],
  },

  // ── Preferences › Advanced › Other & Git ───────────────────────────────────
  {
    id: 'pref-code-only-line-changes',
    tabId: 'preferences',
    anchorId: 'pref-code-only-line-changes',
    requiresAdvanced: true,
    labelKey: 'settings.general.sessions.codeOnlyLineChanges.label',
    defaultLabel: 'Show code-only line changes',
    descriptionKey: 'settings.general.sessions.codeOnlyLineChanges.helper',
    defaultDescription: 'Sidebar line counts skip docs, tests, and dev config.',
    sectionKey: 'settings.general.sections.other',
    defaultSection: 'Other',
    keywords: ['diff', 'lines', 'sidebar', 'stats', '代码行数', '变更统计'],
  },
  {
    id: 'pref-prevent-sleep',
    tabId: 'preferences',
    anchorId: 'prevent-sleep',
    requiresAdvanced: true,
    labelKey: 'settings.general.preventSleep.label',
    defaultLabel: 'Prevent sleep',
    sectionKey: 'settings.general.sections.other',
    defaultSection: 'Other',
    electronOnly: true,
    keywords: ['awake', 'caffeine', 'idle', 'power', '休眠', '防休眠', '保持唤醒'],
  },
  {
    id: 'pref-pr-images',
    tabId: 'preferences',
    anchorId: 'pref-pr-images',
    requiresAdvanced: true,
    labelKey: 'settings.general.prImages.label',
    defaultLabel: 'Automatically load PR images',
    descriptionKey: 'settings.general.prImages.helper',
    defaultDescription:
      'When off, load images individually. Image websites can see your IP address.',
    sectionKey: 'settings.general.sections.other',
    defaultSection: 'Other',
    electronOnly: true,
    keywords: ['pr', 'images', 'privacy', 'ip', '图片', '隐私'],
  },
  {
    id: 'pref-cli-daemon',
    tabId: 'preferences',
    anchorId: 'cli-daemon',
    requiresAdvanced: true,
    labelKey: 'settings.general.cliDaemon.label',
    defaultLabel: 'Daemon',
    descriptionKey: 'settings.general.cliDaemon.helper',
    defaultDescription: 'The background process that runs local agents and terminals.',
    sectionKey: 'settings.general.sections.other',
    defaultSection: 'Other',
    electronOnly: true,
    keywords: ['restart', 'stop', 'cli', 'background', '守护进程', '重启'],
  },
  {
    id: 'pref-native-engine',
    tabId: 'preferences',
    anchorId: 'pref-native-engine',
    requiresAdvanced: true,
    labelKey: 'settings.nativeEngine.label',
    defaultLabel: 'Experimental: native engine',
    sectionKey: 'settings.general.sections.other',
    defaultSection: 'Other',
    electronOnly: true,
    keywords: ['rust', 'native', 'engine', 'sync', '原生引擎'],
  },
  {
    id: 'pref-clear-cache',
    tabId: 'preferences',
    anchorId: 'pref-clear-cache',
    requiresAdvanced: true,
    labelKey: 'settings.cache.clearCache.label',
    defaultLabel: 'Clear local cache',
    descriptionKey: 'settings.cache.clearCache.description',
    defaultDescription:
      'Fixes some loading or sync issues. Synced data downloads again; you stay signed in.',
    sectionKey: 'settings.general.sections.other',
    defaultSection: 'Other',
    keywords: ['reset', 'storage', 'indexeddb', '清理缓存', '清空缓存', '重置'],
  },
  {
    id: 'pref-git-commit-identity',
    tabId: 'preferences',
    anchorId: 'pref-git-commit-identity',
    requiresAdvanced: true,
    labelKey: 'settings.general.gitIdentity.title',
    defaultLabel: 'Git commit identity',
    sectionKey: 'settings.general.sections.advanced',
    defaultSection: 'Advanced',
    keywords: ['git', 'author', 'committer', 'name', 'email', 'noreply', '提交身份', '作者'],
  },

  // ── Account ────────────────────────────────────────────────────────────────
  {
    id: 'account-profile-name',
    tabId: 'account',
    anchorId: 'account-profile-name',
    labelKey: 'settings.profile.name',
    defaultLabel: 'Name',
    sectionKey: 'settings.tabs.account',
    defaultSection: 'Account',
    requiresCapability: 'cloudAccount',
    keywords: ['display name', 'username', 'profile', '昵称', '用户名'],
  },
  {
    id: 'account-profile-avatar',
    tabId: 'account',
    anchorId: 'account-profile-avatar',
    labelKey: 'settings.profile.avatar.label',
    defaultLabel: 'Avatar',
    sectionKey: 'settings.tabs.account',
    defaultSection: 'Account',
    requiresCapability: 'cloudAccount',
    keywords: ['photo', 'picture', 'profile', '头像'],
  },
  {
    id: 'account-linked-accounts',
    tabId: 'account',
    anchorId: 'account-linked-accounts',
    labelKey: 'settings.profile.bindings.label',
    defaultLabel: 'Connected accounts',
    sectionKey: 'settings.tabs.account',
    defaultSection: 'Account',
    requiresCapability: 'cloudAccount',
    keywords: ['oauth', 'google', 'github', 'apple', 'sso', '绑定账号', '第三方登录'],
  },
  {
    id: 'account-cli-tokens',
    tabId: 'account',
    anchorId: 'account-cli-tokens',
    labelKey: 'settings.account.cliAuth.title',
    defaultLabel: 'CLI Token',
    descriptionKey: 'settings.account.cliAuth.description',
    defaultDescription: 'Generate and revoke tokens for headless CLI login.',
    sectionKey: 'settings.tabs.account',
    defaultSection: 'Account',
    requiresCapability: 'cloudAccount',
    keywords: ['api key', 'token', 'headless', 'ci', 'ssh', '令牌'],
  },
  {
    id: 'account-password',
    tabId: 'account',
    anchorId: 'account-password',
    labelKey: 'settings.profile.password.label',
    defaultLabel: 'Password',
    descriptionKey: 'settings.profile.password.helper',
    defaultDescription: 'Update your account password.',
    sectionKey: 'settings.account.signIn.title',
    defaultSection: 'Sign-in',
    requiresCapability: 'cloudAccount',
    keywords: ['password', 'security', 'credential', '密码', '修改密码'],
  },
  {
    id: 'account-sign-out',
    tabId: 'account',
    anchorId: 'account-sign-out',
    labelKey: 'settings.account.signOut',
    defaultLabel: 'Sign Out',
    sectionKey: 'settings.account.signIn.title',
    defaultSection: 'Sign-in',
    requiresCapability: 'cloudAccount',
    keywords: ['logout', 'sign out', 'exit', '退出登录', '登出'],
  },

  // ── Workspace & Encryption ─────────────────────────────────────────────────
  {
    id: 'workspace-name',
    tabId: 'workspace',
    anchorId: 'workspace-name-row',
    labelKey: 'settings.account.workspaceName',
    defaultLabel: 'Workspace name',
    sectionKey: 'settings.workspace.title',
    defaultSection: 'Workspace',
    requiresCapability: 'cloudAccount',
    keywords: ['rename', 'organization', '工作区名称', '重命名'],
  },
  {
    id: 'workspace-logo',
    tabId: 'workspace',
    anchorId: 'workspace-logo-row',
    labelKey: 'settings.workspace.avatar.label',
    defaultLabel: 'Workspace logo',
    sectionKey: 'settings.workspace.title',
    defaultSection: 'Workspace',
    requiresCapability: 'cloudAccount',
    keywords: ['icon', 'avatar', 'brand', '图标', '标志'],
  },
  {
    id: 'encryption-devices',
    tabId: 'encryption',
    encryptionSection: 'devices',
    labelKey: 'e2ee.security.devices',
    defaultLabel: 'Authorized devices and machines',
    sectionKey: 'settings.tabs.encryption',
    defaultSection: 'Encryption',
    requiresCapability: 'cloudAccount',
    keywords: ['e2ee', 'device', 'trust', 'revoke', '授权设备', '加密设备'],
  },

  // ── About, Early Access & Developer Beta ───────────────────────────────────
  {
    id: 'about-default-link-handler',
    tabId: 'about',
    anchorId: 'about-default-link-handler',
    labelKey: 'deepLink.defaultHandler',
    defaultLabel: 'Open Lody links with this app',
    descriptionKey: 'deepLink.defaultHandlerHelp',
    defaultDescription: 'Choose which installed version opens links from other apps.',
    sectionKey: 'settings.tabs.about',
    defaultSection: 'About',
    electronOnly: true,
    keywords: ['protocol', 'deep link', 'url', 'default app', '默认应用', '协议'],
  },
  {
    id: 'about-updates',
    tabId: 'about',
    anchorId: 'about-updates',
    labelKey: 'settings.about.checkForUpdates',
    defaultLabel: 'Check for Updates',
    sectionKey: 'settings.tabs.about',
    defaultSection: 'About',
    keywords: ['version', 'upgrade', 'release', 'auto-update', '检查更新', '升级', '版本'],
  },
  {
    id: 'about-community',
    tabId: 'about',
    anchorId: 'about-community',
    labelKey: 'settings.about.community',
    defaultLabel: 'Community',
    sectionKey: 'settings.tabs.about',
    defaultSection: 'About',
    keywords: ['discord', 'feishu', 'lark', 'wechat', '社区', '飞书群'],
  },
  {
    id: 'about-download-apps',
    tabId: 'about',
    anchorId: 'about-download-apps',
    labelKey: 'settings.about.downloadApps',
    defaultLabel: 'Download apps',
    sectionKey: 'settings.tabs.about',
    defaultSection: 'About',
    keywords: ['nightly', 'stable', 'installer', 'mobile', 'desktop', '下载', '安装包'],
  },
  {
    id: 'about-open-source-licenses',
    tabId: 'about',
    anchorId: 'about-open-source-licenses',
    labelKey: 'settings.about.openSourceAttributions',
    defaultLabel: 'Open Source Licenses',
    sectionKey: 'settings.tabs.about',
    defaultSection: 'About',
    keywords: ['attributions', 'notices', 'mit', 'apache', '开源许可', '协议'],
  },
  {
    id: 'about-usage-sharing',
    tabId: 'about',
    anchorId: 'about-usage-sharing',
    labelKey: 'settings.general.usageSharing.label',
    defaultLabel: 'Share app usage data',
    descriptionKey: 'settings.general.usageSharing.helper',
    defaultDescription: 'Applies to your account across desktop, web, mobile, and CLI.',
    sectionKey: 'settings.tabs.about',
    defaultSection: 'About',
    requiresCapability: 'telemetry',
    keywords: ['telemetry', 'analytics', 'posthog', 'privacy', '遥测', '隐私', '数据共享'],
  },
  {
    id: 'about-sync-diagnostics',
    tabId: 'about',
    anchorId: 'about-sync-diagnostics',
    labelKey: 'settings.about.syncDiagnostics.label',
    defaultLabel: 'On-demand sync diagnostics',
    descriptionKey: 'settings.about.syncDiagnostics.helper',
    defaultDescription: 'Off by default with zero automatic uploads.',
    sectionKey: 'settings.tabs.about',
    defaultSection: 'About',
    keywords: ['logs', 'sync', 'export', 'debug', '同步诊断', '日志'],
  },
  {
    id: 'about-experimental-features',
    tabId: 'about',
    anchorId: 'about-experimental-features',
    labelKey: 'settings.experimental.enable',
    defaultLabel: 'Enable experimental features',
    sectionKey: 'settings.about.earlyAccess',
    defaultSection: 'Early access',
    keywords: ['labs', 'preview', 'early access', '实验性功能'],
  },
  {
    id: 'about-developer-mode',
    tabId: 'about',
    anchorId: 'about-developer-mode',
    labelKey: 'settings.about.developerMode',
    defaultLabel: 'Developer mode',
    descriptionKey: 'settings.about.developerModeHelper',
    defaultDescription: 'Shows local diagnostic controls in settings.',
    sectionKey: 'settings.about.earlyAccess',
    defaultSection: 'Early access',
    requiresDeveloperMode: true,
    keywords: ['dev', 'diagnostics', 'devbar', '开发者模式'],
  },
  {
    id: 'beta-internal-extensions',
    tabId: 'about',
    anchorId: 'beta-internal-extensions',
    labelKey: 'settings.beta.internalExtensions',
    defaultLabel: 'Internal extensions',
    sectionKey: 'settings.beta.title',
    defaultSection: 'Beta features',
    requiresDeveloperMode: true,
    keywords: ['plugins', 'extensions', 'beta', '内部扩展'],
  },
  {
    id: 'beta-lody-agent',
    tabId: 'about',
    anchorId: 'beta-lody-agent',
    labelKey: 'settings.beta.lodyAgent',
    defaultLabel: 'Lody Agent',
    sectionKey: 'settings.beta.title',
    defaultSection: 'Beta features',
    requiresDeveloperMode: true,
    keywords: ['harness', 'beta'],
  },
  {
    id: 'beta-bot',
    tabId: 'about',
    anchorId: 'beta-bot',
    labelKey: 'settings.beta.bot',
    defaultLabel: 'Bot',
    descriptionKey: 'settings.beta.botHelper',
    defaultDescription:
      'Standalone personal assistant, Bot Memory, and floating Inbox across all your machines and projects.',
    sectionKey: 'settings.beta.title',
    defaultSection: 'Beta features',
    requiresDeveloperMode: true,
    keywords: ['assistant', 'inbox', 'beta'],
  },
  {
    id: 'beta-e2ee-workspace',
    tabId: 'about',
    anchorId: 'beta-e2ee-workspace',
    labelKey: 'settings.beta.e2eeWorkspace',
    defaultLabel: 'Encrypted workspace creation',
    descriptionKey: 'settings.beta.e2eeWorkspaceHelper',
    defaultDescription:
      'Create a workspace with a device identity and signed permission history. Existing workspaces are unchanged.',
    sectionKey: 'settings.beta.title',
    defaultSection: 'Beta features',
    requiresDeveloperMode: true,
    requiresE2eeWorkspaces: true,
    keywords: ['e2ee', 'encryption', 'beta', '加密工作区'],
  },
  {
    id: 'beta-inbox',
    tabId: 'about',
    anchorId: 'beta-inbox',
    labelKey: 'settings.beta.inbox',
    defaultLabel: 'Inbox',
    descriptionKey: 'settings.beta.inboxHelper',
    defaultDescription: 'Show the unfinished mobile Inbox tab.',
    sectionKey: 'settings.beta.title',
    defaultSection: 'Beta features',
    requiresDeveloperMode: true,
    keywords: ['beta', '收件箱'],
  },
  {
    id: 'beta-semantic-shortcuts',
    tabId: 'about',
    anchorId: 'beta-semantic-shortcuts',
    labelKey: 'settings.beta.semanticShortcuts',
    defaultLabel: 'Pointer-aware close shortcut',
    descriptionKey: 'settings.beta.semanticShortcutsHelper',
    defaultDescription:
      'On desktop, close the tab where you last opened content, clicked, typed, or scrolled.',
    sectionKey: 'settings.beta.title',
    defaultSection: 'Beta features',
    requiresDeveloperMode: true,
    keywords: ['close', 'shortcut', 'tab', 'beta'],
  },
  {
    id: 'beta-roost-history',
    tabId: 'about',
    anchorId: 'beta-roost-history',
    labelKey: 'settings.experimental.roostHistory',
    defaultLabel: 'Roost history',
    descriptionKey: 'settings.experimental.roostHistoryHelper',
    defaultDescription: 'Use Roost for new conversations.',
    sectionKey: 'settings.beta.title',
    defaultSection: 'Beta features',
    requiresDeveloperMode: true,
    keywords: ['roost', 'history', 'beta'],
  },
  {
    id: 'beta-rust-daemon',
    tabId: 'about',
    anchorId: 'beta-rust-daemon',
    labelKey: 'settings.beta.rustDaemon',
    defaultLabel: 'Install the Rust version of Lody on new machines (experimental)',
    descriptionKey: 'settings.beta.rustDaemonHelper',
    defaultDescription:
      'Install commands you copy for macOS and Linux machines install the experimental Rust version from the nightly channel.',
    sectionKey: 'settings.beta.title',
    defaultSection: 'Beta features',
    requiresDeveloperMode: true,
    keywords: ['rust', 'daemon', 'cli-rs', 'beta'],
  },
];

function normalizeSearchText(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim();
}

export function tokenizeSearchQuery(query: string): string[] {
  const normalized = normalizeSearchText(query);
  if (!normalized) return [];
  return normalized.split(/\s+/).filter(Boolean);
}

function isItemVisible(
  item: SettingsSearchItemDefinition,
  visibleTabIds: ReadonlySet<SettingsTabId>,
  context: SettingsSearchContext
): boolean {
  if (!visibleTabIds.has(item.tabId)) return false;
  if (item.electronOnly && !context.isElectron) return false;
  if (item.desktopOnly && context.isMobile) return false;
  if (item.nativeOnly && !context.isNative && !context.isMobile) return false;
  if (item.nativeIosOnly && !context.isNativeIOS) return false;
  if (item.requiresDeveloperMode && !context.developerModeEnabled) return false;
  if (item.requiresBotMode && !context.botModeEnabled) return false;
  if (item.requiresSchedules && !context.schedulesAllowed) return false;
  if (item.requiresConversationSearch && !context.conversationSearchAvailable) return false;
  if (item.requiresQueuedGuide && context.queuedMessageBehavior !== 'guide') return false;
  if (item.requiresE2eeWorkspaces && !context.e2eeWorkspacesAvailable) return false;
  if (item.requiresCapability && !context.hasCapability(item.requiresCapability)) return false;
  return true;
}

export function buildSettingsSearchEntries(
  visibleTabs: readonly SettingsSearchTabDescriptor[],
  context: SettingsSearchContext,
  t: SettingsSearchTranslate
): SettingsSearchEntry[] {
  const effectiveTabs = context.isMobile
    ? visibleTabs.filter((tab) => tab.desktopOnly !== true)
    : visibleTabs;
  const tabById = new Map<SettingsTabId, SettingsSearchTabDescriptor>();
  const tabLabelById = new Map<SettingsTabId, string>();
  for (const tab of effectiveTabs) {
    tabById.set(tab.id, tab);
    tabLabelById.set(tab.id, t(tab.labelKey));
  }
  const visibleTabIds = new Set<SettingsTabId>(tabById.keys());

  const entries: SettingsSearchEntry[] = [];

  for (const tab of effectiveTabs) {
    const label = tabLabelById.get(tab.id) ?? t(tab.labelKey);
    const parentLabel = tab.parent ? (tabLabelById.get(tab.parent) ?? '') : '';
    const description = t(tab.descriptionKey, '');
    entries.push({
      id: `tab:${tab.id}`,
      kind: 'tab',
      tabId: tab.id,
      label,
      description,
      tabLabel: parentLabel || label,
      sectionLabel: '',
      breadcrumb: parentLabel,
      keywords: SETTINGS_TAB_KEYWORDS[tab.id] ?? [],
    });
  }

  for (const item of SETTINGS_SEARCH_ITEMS) {
    if (!isItemVisible(item, visibleTabIds, context)) continue;
    const label = t(item.labelKey, item.defaultLabel);
    const description = item.descriptionKey
      ? t(item.descriptionKey, item.defaultDescription ?? '')
      : '';
    const tabLabel = tabLabelById.get(item.tabId) ?? item.tabId;
    const sectionLabel = item.sectionKey ? t(item.sectionKey, item.defaultSection ?? '') : '';
    const breadcrumbParts = [tabLabel];
    if (sectionLabel && normalizeSearchText(sectionLabel) !== normalizeSearchText(tabLabel)) {
      breadcrumbParts.push(sectionLabel);
    }
    entries.push({
      id: item.id,
      kind: 'setting',
      tabId: item.tabId,
      anchorId: item.anchorId,
      requiresAdvanced: item.requiresAdvanced,
      encryptionSection: item.encryptionSection,
      label,
      description,
      tabLabel,
      sectionLabel,
      breadcrumb: breadcrumbParts.join(' › '),
      keywords: item.keywords ?? [],
    });
  }

  return entries;
}

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1] ?? '';
  return /[\s\-_/.:›]/.test(prev);
}

function scoreField(field: string, token: string, exactWeight: number, prefixWeight: number, wordWeight: number, containsWeight: number): number {
  if (!field) return 0;
  if (field === token) return exactWeight;
  if (field.startsWith(token)) return prefixWeight;
  const idx = field.indexOf(token);
  if (idx < 0) return 0;
  return isWordBoundary(field, idx) ? wordWeight : containsWeight;
}

export function searchSettingsEntries(
  entries: readonly SettingsSearchEntry[],
  query: string
): SettingsSearchResult[] {
  const normalizedQuery = normalizeSearchText(query);
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return [];

  const results: SettingsSearchResult[] = [];

  for (const entry of entries) {
    const label = normalizeSearchText(entry.label);
    const tabLabel = normalizeSearchText(entry.tabLabel);
    const sectionLabel = normalizeSearchText(entry.sectionLabel);
    const description = normalizeSearchText(entry.description);
    const keywords = entry.keywords.map(normalizeSearchText);

    let totalScore = 0;
    let allTokensMatched = true;

    for (const token of tokens) {
      let bestTokenScore = 0;
      bestTokenScore = Math.max(bestTokenScore, scoreField(label, token, 120, 85, 65, 50));
      bestTokenScore = Math.max(bestTokenScore, scoreField(sectionLabel, token, 45, 38, 32, 26));
      bestTokenScore = Math.max(bestTokenScore, scoreField(tabLabel, token, 42, 35, 30, 24));
      bestTokenScore = Math.max(bestTokenScore, scoreField(description, token, 24, 22, 18, 14));
      for (const keyword of keywords) {
        bestTokenScore = Math.max(bestTokenScore, scoreField(keyword, token, 40, 32, 24, 18));
      }
      if (bestTokenScore === 0) {
        allTokensMatched = false;
        break;
      }
      totalScore += bestTokenScore;
    }

    if (!allTokensMatched) continue;

    // Bonus when the full multi-word phrase appears verbatim in the label.
    if (tokens.length > 1) {
      if (label === normalizedQuery) totalScore += 60;
      else if (label.startsWith(normalizedQuery)) totalScore += 40;
      else if (label.includes(normalizedQuery)) totalScore += 25;
    }

    // Prefer exact page match when searching a page's exact name, otherwise prefer specific settings slightly.
    if (entry.kind === 'tab' && label === normalizedQuery) {
      totalScore += 30;
    } else if (entry.kind === 'setting') {
      totalScore += 2;
    }

    results.push({ entry, score: totalScore });
  }

  results.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (left.entry.kind !== right.entry.kind) return left.entry.kind === 'tab' ? -1 : 1;
    return left.entry.label.localeCompare(right.entry.label);
  });

  return results;
}

/** Splits `text` into matched and unmatched segments for rendering subtle query highlights. */
export function buildHighlightSegments(text: string, query: string): TextHighlightSegment[] {
  const tokens = tokenizeSearchQuery(query);
  if (!text || tokens.length === 0) {
    return [{ text, match: false }];
  }

  const lower = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const token of tokens) {
    let startIndex = 0;
    while (startIndex < lower.length) {
      const idx = lower.indexOf(token, startIndex);
      if (idx < 0) break;
      ranges.push([idx, idx + token.length]);
      startIndex = idx + token.length;
    }
  }

  if (ranges.length === 0) {
    return [{ text, match: false }];
  }

  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const prev = merged.at(-1);
    if (prev && start <= prev[1]) {
      prev[1] = Math.max(prev[1], end);
    } else {
      merged.push([start, end]);
    }
  }

  const segments: TextHighlightSegment[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), match: false });
    }
    segments.push({ text: text.slice(start, end), match: true });
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false });
  }

  return segments;
}
