import { founderCallUrl } from '@site/lib/founder-call';
import { GITHUB_REPO_URL } from '@site/lib/github';
import { localizeSitePath, type SiteLocale } from '@site/src/site-pages/shared';
import type { AgentsSectionCopy } from './landing-agents-section';
import type { CommunitySectionCopy } from './landing-community-section';
import type { LandingCtaCopy } from './landing-cta-section';
import type { DailyNotesSectionCopy } from './landing-daily-notes-section';
import type { MobileSectionCopy } from './landing-mobile-section';
import type { RemoteSectionCopy } from './landing-remote-section';
import type { RolesSectionCopy } from './landing-roles-section';
import type { SecuritySectionCopy } from './landing-security-section';
import type { TeamSectionCopy } from './landing-team-section';

export type StageLegendItem = {
  code: string;
  label: string;
  detail: string;
};

export type LandingCopy = {
  skipToContent: string;
  hero: {
    eyebrow: string;
    prefix: string;
    suffix: string;
    lead: string;
    secondary: string;
    secondaryHref: string;
    secondaryExternal?: boolean;
    labels: LandingCtaCopy['labels'];
    otherDownloads: string;
    otherDownloadsHref: string;
  };
  stage: {
    productDemo: string;
    alt: string;
    legend: readonly [StageLegendItem, StageLegendItem, StageLegendItem];
  };
  mobile: MobileSectionCopy;
  community: CommunitySectionCopy;
  remote: RemoteSectionCopy;
  dailyNotes: DailyNotesSectionCopy;
  roles: RolesSectionCopy;
  team: TeamSectionCopy;
  agents: AgentsSectionCopy;
  security: SecuritySectionCopy;
  cta: LandingCtaCopy;
};

type LocaleStrings = {
  skipToContent: string;
  labels: LandingCtaCopy['labels'];
  hero: {
    eyebrow: string;
    prefix: string;
    suffix: string;
    lead: string;
    otherDownloads: string;
  };
  stage: LandingCopy['stage'];
  mobile: {
    eyebrow: string;
    title: string;
    body: string;
    docsLabel: string;
    downloadLabel: string;
    banner: MobileSectionCopy['banner'];
    qr: MobileSectionCopy['qr'];
    pillars: MobileSectionCopy['pillars'];
  };
  community: CommunitySectionCopy;
  remote: {
    eyebrow: string;
    title: string;
    body: string;
    docsLabel: string;
    diagram: RemoteSectionCopy['diagram'];
    pillars: RemoteSectionCopy['pillars'];
  };
  dailyNotes: {
    eyebrow: string;
    title: string;
    body: string;
    docsLabel: string;
    pillars: DailyNotesSectionCopy['pillars'];
  };
  roles: {
    eyebrow: string;
    title: string;
    body: string;
    docsLabel: string;
    pillars: RolesSectionCopy['pillars'];
  };
  team: {
    eyebrow: string;
    title: string;
    body: string;
    docsLabel: string;
    compareLabel: string;
    tiers: TeamSectionCopy['tiers'];
  };
  agents: {
    eyebrow: string;
    title: string;
    body: string;
    footnote: string;
    docsLabel: string;
    migrateLabel: string;
    wall: AgentsSectionCopy['wall'];
  };
  security: {
    eyebrow: string;
    badge: string;
    title: string;
    body: string;
    docsLabel: string;
    ledgerLabel: string;
    diagramTitle: string;
    diagramLabels: SecuritySectionCopy['diagramLabels'];
    pillars: SecuritySectionCopy['pillars'];
  };
  cta: {
    slogan: string;
    lead: string;
    allPlatforms: string;
    github: string;
    bookCall: string;
  };
};

function buildLandingCopy(locale: SiteLocale, s: LocaleStrings): LandingCopy {
  const doc = (slug: string) => localizeSitePath(`/docs/${slug}`, locale);
  const downloadHref = localizeSitePath('/download', locale);

  return {
    skipToContent: s.skipToContent,
    hero: {
      eyebrow: s.hero.eyebrow,
      prefix: s.hero.prefix,
      suffix: s.hero.suffix,
      lead: s.hero.lead,
      secondary: 'GitHub',
      secondaryHref: GITHUB_REPO_URL,
      secondaryExternal: true,
      otherDownloads: s.hero.otherDownloads,
      otherDownloadsHref: downloadHref,
      labels: s.labels,
    },
    stage: s.stage,
    mobile: {
      eyebrow: s.mobile.eyebrow,
      title: s.mobile.title,
      body: s.mobile.body,
      docsLink: { href: doc('mobile'), label: s.mobile.docsLabel },
      downloadLink: { href: downloadHref, label: s.mobile.downloadLabel },
      banner: s.mobile.banner,
      qr: s.mobile.qr,
      pillars: s.mobile.pillars,
    },
    community: s.community,
    remote: {
      eyebrow: s.remote.eyebrow,
      title: s.remote.title,
      body: s.remote.body,
      docsLink: { href: doc('cli'), label: s.remote.docsLabel },
      diagram: s.remote.diagram,
      cliCommand: 'npx lody daemon start',
      pillars: s.remote.pillars,
    },
    dailyNotes: {
      eyebrow: s.dailyNotes.eyebrow,
      title: s.dailyNotes.title,
      body: s.dailyNotes.body,
      docsLink: { href: doc('workflow'), label: s.dailyNotes.docsLabel },
      pillars: s.dailyNotes.pillars,
    },
    roles: {
      eyebrow: s.roles.eyebrow,
      title: s.roles.title,
      body: s.roles.body,
      docsLink: { href: doc('agent-roles'), label: s.roles.docsLabel },
      pillars: s.roles.pillars,
    },
    team: {
      eyebrow: s.team.eyebrow,
      title: s.team.title,
      body: s.team.body,
      docsLink: { href: doc('team'), label: s.team.docsLabel },
      compareLink: {
        href: doc('compare/share-link-vs-live-handoff'),
        label: s.team.compareLabel,
      },
      tiers: s.team.tiers,
    },
    agents: {
      eyebrow: s.agents.eyebrow,
      title: s.agents.title,
      body: s.agents.body,
      footnote: s.agents.footnote,
      docsLink: { href: doc('claude-codex-capabilities'), label: s.agents.docsLabel },
      migrateLink: { href: doc('from-codex-claude-code'), label: s.agents.migrateLabel },
      wall: s.agents.wall,
    },
    security: {
      eyebrow: s.security.eyebrow,
      badge: s.security.badge,
      title: s.security.title,
      body: s.security.body,
      docsLink: { href: doc('encrypted-workspaces'), label: s.security.docsLabel },
      ledgerLink: { href: doc('encrypted-workspaces-ledger'), label: s.security.ledgerLabel },
      diagramTitle: s.security.diagramTitle,
      diagramLabels: s.security.diagramLabels,
      pillars: s.security.pillars,
    },
    cta: {
      slogan: s.cta.slogan,
      lead: s.cta.lead,
      allPlatforms: s.cta.allPlatforms,
      allPlatformsHref: downloadHref,
      github: s.cta.github,
      githubHref: GITHUB_REPO_URL,
      bookCall: s.cta.bookCall,
      bookCallHref: founderCallUrl('landing'),
      labels: s.labels,
    },
  };
}

const RAW_COPY: Record<SiteLocale, LocaleStrings> = {
  en: {
    skipToContent: 'Skip to content',
    labels: {
      macArm: 'Download for macOS',
      macIntel: 'Intel Mac',
      win: 'Download for Windows',
      linux: 'Download for Linux',
      ios: 'Get on the App Store',
      android: 'Download Android APK',
      browser: 'Open Web App',
    },
    hero: {
      eyebrow: 'AI Agent Workspace',
      prefix: 'Run every AI agent.',
      suffix: 'Steer from anywhere.',
      lead: 'Bring your own Claude Code, Codex, Antigravity, and more. Run parallel sessions on desktop, stay in control from native mobile, and share live with your team when needed.',
      otherDownloads: 'All downloads',
    },
    stage: {
      productDemo: 'Workspace',
      alt: 'Lody desktop: Status sidebar with parent and child sessions, Today daily notes with mentions, and Engineer and Reviewer Agent Roles.',
      legend: [
        {
          code: 'A',
          label: 'Parallel sessions',
          detail: 'Isolated worktrees across local & remote hosts',
        },
        {
          code: 'B',
          label: 'Daily Notes',
          detail: 'Live @session and @teammate links beside chat',
        },
        { code: 'C', label: 'Agent Roles', detail: '@Engineer and @Reviewer running together' },
      ],
    },
    mobile: {
      eyebrow: 'Native mobile',
      title: 'Silky native iOS and Android.',
      body: 'Approve from Dynamic Island, preview remote browsers and mobile simulators, and stay instant with local-first sync.',
      docsLabel: 'Mobile guide',
      downloadLabel: 'All downloads',
      banner: {
        ariaLabel: 'Native mobile app screens',
        pauseLabel: 'Pause scrolling banner',
        playLabel: 'Resume scrolling banner',
        slides: [
          {
            id: 'island',
            label: 'Dynamic Island',
            alt: 'Lody expanded Dynamic Island card with one-tap Deny and Allow permission controls',
          },
          {
            id: 'activity',
            label: 'Live Activity',
            alt: 'Lody iOS Lock Screen Live Activity displaying running, waiting, and completed agent sessions',
          },
          {
            id: 'chats',
            label: 'Chats',
            alt: 'Lody native mobile conversation list showing running, waiting, and PR-linked sessions',
          },
          {
            id: 'chat',
            label: 'Conversation',
            alt: 'Lody native mobile conversation view with Agent Role collaboration, tool edits, and remote previews',
          },
          {
            id: 'today',
            label: 'Daily Notes',
            alt: 'Lody native mobile Daily Notes outline with todos and live session mentions',
          },
        ],
      },
      qr: {
        iosTab: 'iOS',
        androidTab: 'Android',
        iosHint: 'Scan to open App Store',
        androidHint: 'Scan to open Google Play',
        iosQrAlt: 'QR code to download Lody for iOS on the App Store',
        androidQrAlt: 'QR code to download Lody for Android',
        appStoreLabel: 'App Store',
        googlePlayLabel: 'Google Play',
      },
      pillars: [
        {
          title: 'Dynamic Island approvals',
          body: 'Watch progress and tap Allow or Deny from your Lock Screen.',
        },
        {
          title: 'Remote browser & mobile simulators',
          body: 'Inspect remote dev browsers, iOS Simulator, and Android Emulator live from your phone.',
        },
        {
          title: 'Local-first by design',
          body: 'Chats, notes, and state live on-device for instant launch and offline reading, syncing automatically online.',
        },
      ],
    },
    community: {
      eyebrow: 'Community voices',
      title: 'Loved by builders shipping with agents.',
      body: 'Real workflows shared on X, Discord, and GitHub.',
      wallAriaLabel: 'Scrolling wall of community feedback',
      pauseLabel: 'Pause',
      playLabel: 'Resume',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      eyebrow: 'Local-first real-time sync',
      title: 'Local-first sync across unlimited devices.',
      body: 'Connect as many laptops, phones, and remote hosts as you need. Every device stays instant offline, while our sync engine handles reconnection, merging, and end-to-end encryption automatically.',
      docsLabel: 'Sync & CLI architecture',
      diagram: {
        barTitle: 'Real-Time Sync Engine',
        liveStatus: 'Live sync',
        engineName: 'LODY SYNC',
        unlimitedBadge: 'Unlimited devices',
        e2eeBadge: 'End-to-end encrypted',
        localFirstTag: 'Local-first',
        syncedTag: 'Synced',
        ariaLabel:
          'Local-first real-time sync engine connecting unlimited devices with end-to-end encryption',
        devices: {
          macbook: { name: 'MacBook', meta: '0ms local' },
          studio: { name: 'Mac Studio', meta: 'Daemon' },
          iphone: { name: 'iPhone', meta: 'Native iOS' },
          linux: { name: 'Linux Host', meta: 'Remote CLI' },
          android: { name: 'Android', meta: 'Compose' },
          cloud: { name: 'Web & Cloud', meta: 'Anywhere' },
        },
      },
      pillars: [
        {
          title: 'Local-first speed, zero dropped state',
          body: 'Every device keeps a full local copy. Work offline or switch networks and your changes sync back automatically without conflicts.',
        },
        {
          title: 'Connect unlimited devices',
          body: 'Link laptops, desktop workstations, remote Linux servers, phones, and browsers into one mesh. The sync engine coordinates everything.',
        },
        {
          title: 'End-to-end encrypted in transit',
          body: 'Updates are encrypted on your devices before reaching the relay, keeping live sessions and history private across every hop.',
        },
      ],
    },
    dailyNotes: {
      eyebrow: 'Daily notes (Today)',
      title: 'Daily notes linked to live sessions.',
      body: 'Open a fast outliner beside every chat with ⌘⇧D. Connect @sessions and @teammates in one stream.',
      docsLabel: 'Daily workflow',
      pillars: [
        {
          title: 'Direct @session mentions',
          body: 'Reference any active @session inline, track live status, and jump straight into the conversation.',
        },
        {
          title: 'Instant window (⌘⇧D)',
          body: 'Zero-lag capture on desktop and mobile, always in sync.',
        },
        {
          title: 'Team streams, zero standups',
          body: 'Glance at teammates’ Today pages to see what is moving.',
        },
      ],
    },
    roles: {
      eyebrow: 'Agent Team',
      title: 'Work with an agent team using @mentions.',
      body: 'Mention saved Roles in any conversation to split work into parallel child sessions and collect the result.',
      docsLabel: 'Agent Roles docs',
      pillars: [
        {
          title: 'Save any setup as a @Role',
          body: 'Bundle model, machine, permissions, and brief once, then mention it like a teammate.',
        },
        {
          title: 'Parallel child sessions, one summary',
          body: 'Each Role works in its own child session, cross-checks peers, and reports back here.',
        },
        {
          title: 'Memory, shortcuts & schedules',
          body: 'Keep team guidelines in Role memory and trigger recurring workflows unattended.',
        },
      ],
    },
    team: {
      eyebrow: 'Work with teammates',
      title: 'Invite teammates, hand off live.',
      body: 'Private by default. Share live conversations, toggle access on machines and projects, and @mention teammates in Today.',
      docsLabel: 'Team collaboration',
      compareLabel: 'Share Link vs Live Handoff',
      tiers: [
        {
          tabId: 'chat',
          level: 'Shared live sessions',
          scope: 'Private, View, Edit',
          summary:
            'Invite colleagues into an active conversation to follow along or continue together.',
        },
        {
          tabId: 'resources',
          level: 'Machines & projects',
          scope: 'Private by default',
          summary:
            'Flip a switch to share a host or project while keeping personal folders and keys isolated.',
        },
        {
          tabId: 'members',
          level: 'Members & Today notes',
          scope: 'Email invites & @mentions',
          summary: 'Manage workspace members by email and @mention teammates inside Today notes.',
        },
      ],
    },
    agents: {
      eyebrow: 'Multi-agent layer',
      title: 'Full native power. Beyond ACP.',
      body: 'Keep every native mode across all 10 built-in harnesses, plus the entire open ACP ecosystem.',
      footnote: 'Use your own subscriptions, API keys, or local Magpie gateway. Zero markup.',
      docsLabel: 'Native capability matrix',
      migrateLabel: 'From Claude Code & Codex',
      wall: {
        title: '…plus every agent that speaks ACP',
        body: 'Cursor, Gemini CLI, OpenCode, Cline, Goose, Qwen, Copilot, and any custom stdio ACP command.',
        label: 'Additional agents supported through the Agent Client Protocol',
      },
    },
    security: {
      eyebrow: 'Security & E2EE',
      badge: 'E2EE coming soon',
      title: 'End-to-end encrypted by math.',
      body: 'Device-only keys and a signed permission ledger keep code unreadable to relays.',
      docsLabel: 'E2EE architecture',
      ledgerLabel: 'Signed permission ledger',
      diagramTitle: 'e2ee://signed-ledger.verify',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: 'Sync Relay',
        relaySub: 'ciphertext only',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: 'Tamper-evident signed ledger',
        verified: 'LEDGER VERIFIED',
      },
      pillars: [
        {
          title: 'Zero-knowledge keys',
          body: 'Chats, diffs, and files encrypt strictly on authorized devices.',
        },
        {
          title: 'Signed permission ledger',
          body: 'Hash-chained grants block silent member or device injection.',
        },
        {
          title: 'Passkey & OS keychain',
          body: 'Security-code pairing, Passkey recovery, and local-only MCP tokens.',
        },
      ],
    },
    cta: {
      slogan: 'Your agents. Everywhere.',
      lead: 'Desktop, native mobile, and remote hosts in one workspace.',
      allPlatforms: 'All platforms',
      github: 'Star on GitHub',
      bookCall: 'Book a founder call',
    },
  },

  zh: {
    skipToContent: '跳到正文',
    labels: {
      macArm: '下载 macOS 版',
      macIntel: 'Intel Mac',
      win: '下载 Windows 版',
      linux: '下载 Linux 版',
      ios: '前往 App Store',
      android: '下载 Android APK',
      browser: '打开 Web App',
    },
    hero: {
      eyebrow: 'AI Agent 工作区',
      prefix: '并行驾驭所有 Agent',
      suffix: '随时随地掌控',
      lead: '沿用你的 Claude Code、Codex 与 Antigravity 等订阅。桌面多开并行，原生手机随时远程掌控，需要时一键共享给团队。',
      otherDownloads: '全部下载',
    },
    stage: {
      productDemo: '工作区',
      alt: 'Lody 桌面端：状态视图侧边栏里的父对话和子对话，带成员和对话提及的每日笔记，以及把任务交给工程师和审查员两个 Agent Role 的对话。',
      legend: [
        { code: 'A', label: '多开会话流', detail: '跨本机与远端主机的隔离 Worktree' },
        { code: 'B', label: '每日笔记', detail: '@会话 与 @成员 实时固定在对话旁' },
        { code: 'C', label: 'Agent Role', detail: '@工程师 与 @审查员 并行协作' },
      ],
    },
    mobile: {
      eyebrow: '原生移动端',
      title: '原生双端，极致丝滑。',
      body: '灵动岛即时审批，手机直连远端浏览器与模拟器，本地优先随时随地顺畅掌控。',
      docsLabel: '移动端指南',
      downloadLabel: '全部下载',
      banner: {
        ariaLabel: '原生移动端界面展示',
        pauseLabel: '暂停轮播滚动',
        playLabel: '恢复自动滚动',
        slides: [
          {
            id: 'island',
            label: '灵动岛',
            alt: 'Lody 灵动岛展开审批卡片，支持一键拒绝或允许 Agent 执行命令',
          },
          {
            id: 'activity',
            label: '实时活动',
            alt: 'Lody iOS 锁屏实时活动卡片，一览权限审批、运行中与已完成的多路 Agent 会话',
          },
          {
            id: 'chats',
            label: '对话列表',
            alt: 'Lody 原生移动端对话列表，展示运行中、待审批与关联 PR 的会话',
          },
          {
            id: 'chat',
            label: '对话内容',
            alt: 'Lody 原生移动端对话内容页，展示多角色协作、文件改动与远端预览胶囊',
          },
          {
            id: 'today',
            label: '每日笔记',
            alt: 'Lody 原生移动端每日笔记大纲页，展示待办事项与实时 @会话 关联',
          },
        ],
      },
      qr: {
        iosTab: 'iOS',
        androidTab: 'Android',
        iosHint: '扫码前往 App Store 安装',
        androidHint: '扫码前往 Google Play 安装',
        iosQrAlt: 'Lody iOS App Store 下载二维码',
        androidQrAlt: 'Lody Android 下载二维码',
        appStoreLabel: 'App Store',
        googlePlayLabel: 'Google Play',
      },
      pillars: [
        {
          title: '灵动岛与锁屏审批',
          body: '不解锁、不切 App，一眼盯进度并直接点允许或拒绝。',
        },
        {
          title: '远端预览浏览器与模拟器',
          body: '手机直接查看远端主机的外部浏览器、iOS 模拟器与 Android 模拟器实时画面。',
        },
        {
          title: '本地优先，断网照常使用',
          body: '对话、笔记与状态默认保存在本地，秒开即读，离线照常查阅，联网自动同步。',
        },
      ],
    },
    community: {
      eyebrow: '社区口碑',
      title: '来自 X 与社区的真实声音。',
      body: '桌面并行、手机审批与多 Agent 协作的日常体验分享。',
      wallAriaLabel: '社区用户评价滚动墙',
      pauseLabel: '暂停',
      playLabel: '继续',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      eyebrow: '本地优先与实时同步',
      title: '本地优先，无限设备实时同步。',
      body: '随时接入任意数量的电脑、手机与远端主机。每台设备本地秒开读写，同步引擎自动处理断网重连、状态合并与端到端加密。',
      docsLabel: '了解同步与 CLI 架构',
      diagram: {
        barTitle: '实时同步引擎',
        liveStatus: '毫秒同步中',
        engineName: 'LODY SYNC',
        unlimitedBadge: '无限设备接入',
        e2eeBadge: '端到端加密同步',
        localFirstTag: '本地优先',
        syncedTag: '已同步',
        ariaLabel: '本地优先实时同步引擎示意图，连接无限设备并支持端到端加密',
        devices: {
          macbook: { name: 'MacBook', meta: '本地 0ms' },
          studio: { name: 'Mac Studio', meta: '常驻主机' },
          iphone: { name: 'iPhone', meta: '原生客户端' },
          linux: { name: 'Linux 服务器', meta: '远端守护' },
          android: { name: 'Android', meta: '原生客户端' },
          cloud: { name: 'Web 与云端', meta: '随时接入' },
        },
      },
      pillars: [
        {
          title: '本地优先，断网切网不丢状态',
          body: '每台设备都保留完整本地数据，离线也能流畅读写，重新联网后自动无感合并，极速稳定。',
        },
        {
          title: '几乎无限设备，引擎统一调度',
          body: '随意接入多台电脑、手机、远端开发机与浏览器，无需手工维护状态，同步引擎自动搞定一切。',
        },
        {
          title: '原生支持端到端加密',
          body: '同步数据在离开设备前完成加密，同步服务只高速转发密文，密钥始终留存在你的授权终端。',
        },
      ],
    },
    dailyNotes: {
      eyebrow: '每日笔记（Today）',
      title: '与对话实时联动的每日笔记。',
      body: '⌘⇧D 随时呼出大纲流，用 @会话 与 @成员 串联一天的并行任务。',
      docsLabel: '每日工作流',
      pillars: [
        {
          title: '关联 @会话 与实时状态',
          body: '在笔记里直接 @会话，随时查看运行与审批状态，点击直达对应对话。',
        },
        {
          title: '⌘⇧D 轻量独立窗口',
          body: '桌面零延迟弹出，手机同步记录，随时捕捉想法。',
        },
        {
          title: '团队脉络一眼看清',
          body: '直接切看队友今日笔记流，省去低效站会。',
        },
      ],
    },
    roles: {
      eyebrow: 'Agent 团队',
      title: '像叫队友一样，@\u00A0Agent 团队协作。',
      body: '在对话里直接 @ 不同角色，自动拆分子对话并行推进并把结果汇回这里。',
      docsLabel: 'Agent 角色文档',
      pillars: [
        {
          title: '把常用配置存成 @角色',
          body: '模型、机器、权限与职责一次配好，对话里像叫同事一样随时调用。',
        },
        {
          title: '子对话并行，结论自动回收',
          body: '各角色在独立子对话里分工推进、互相复核，结果直接收口到主对话。',
        },
        {
          title: '记忆、快捷指令与定时续跑',
          body: '挂载角色记忆沉淀规范，配合 / 快捷指令或定时巡检持续运转。',
        },
      ],
    },
    team: {
      eyebrow: '多人协作',
      title: '邀请同事加入，一起实时接力。',
      body: '默认一切私有。按需共享正在进行的对话、拨开关开放机器与项目，还能在每日笔记里直接 @ 同事同步进度。',
      docsLabel: '多人协作文档',
      compareLabel: '分享链接 vs 实时交接',
      tiers: [
        {
          tabId: 'chat',
          level: '共享正在进行的对话',
          scope: '私有、仅查看、可编辑',
          summary: '按同事独立设置只读围观或可编辑接力，不必再靠截图转述上下文。',
        },
        {
          tabId: 'resources',
          level: '按开关共享机器与项目',
          scope: '默认私有，按需开启',
          summary: '用开关控制哪些机器与项目对团队可见，私人目录与本地密钥始终隔离。',
        },
        {
          tabId: 'members',
          level: '成员管理与每日笔记',
          scope: '邮箱邀请，笔记 @ 同事',
          summary: '通过邮箱管理工作区成员，在每日笔记里直接 @ 同事并查看各自进展。',
        },
      ],
    },
    agents: {
      eyebrow: '多 Agent 满血接入',
      title: '满血原生能力，不止于 ACP。',
      body: '内置 10 款主流 Agent 原生运行时，完整保留各自独有特性，同时敞开兼容整个 ACP 生态。',
      footnote: '直接沿用已有订阅、API Key 或本地 Magpie 网关，零加价。',
      docsLabel: '原生能力矩阵',
      migrateLabel: '从 Claude Code / Codex 迁移',
      wall: {
        title: '……同时兼容全部开放 ACP 生态',
        body: 'Cursor、Gemini CLI、OpenCode、Cline、Goose、Qwen、Copilot 及任意自定义 stdio ACP 命令。',
        label: '通过 Agent Client Protocol 接入的其他开放 ACP Agent',
      },
    },
    security: {
      eyebrow: '安全与隐私',
      badge: '端到端加密即将上线',
      title: '端到端加密，由密码学保障。',
      body: '密钥仅留存授权设备，签名权限账本杜绝静默注入，中继全程零明文。',
      docsLabel: '端到端加密架构',
      ledgerLabel: '签名权限账本',
      diagramTitle: 'e2ee://signed-ledger.verify',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: '同步中继',
        relaySub: '全程密文',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: '防篡改签名权限账本',
        verified: '账本校验通过',
      },
      pillars: [
        {
          title: '零知识设备密钥',
          body: '对话、Diff 与附件仅在授权终端加解密。',
        },
        {
          title: '防篡改签名账本',
          body: '成员与设备授权上链签名，杜绝静默注入。',
        },
        {
          title: 'Passkey 与钥匙串',
          body: '安全码配对、Passkey 恢复，MCP 凭证仅存本地钥匙串。',
        },
      ],
    },
    cta: {
      slogan: '你的 Agents，处处在线。',
      lead: '桌面、原生手机与远端主机，同一工作区。',
      allPlatforms: '全部平台',
      github: '去 GitHub 点 Star',
      bookCall: '和创始人聊聊',
    },
  },

  'zh-hant': {
    skipToContent: '跳至主要內容',
    labels: {
      macArm: '下載 macOS 版',
      macIntel: 'Intel Mac',
      win: '下載 Windows 版',
      linux: '下載 Linux 版',
      ios: '前往 App Store',
      android: '下載 Android APK',
      browser: '開啟 Web App',
    },
    hero: {
      eyebrow: 'AI Agent 工作區',
      prefix: '並行駕馭所有 Agent',
      suffix: '隨時隨地掌控',
      lead: '沿用你的 Claude Code、Codex 與 Antigravity 等訂閱。桌面多開並行，原生手機隨時遠端掌控，需要時一鍵共享給團隊。',
      otherDownloads: '全部下載',
    },
    stage: {
      productDemo: '工作區',
      alt: 'Lody 桌面端：狀態檢視側邊欄裡的父對話和子對話，帶成員和對話提及的每日筆記，以及把任務交給工程師和審查員兩個 Agent Role 的對話。',
      legend: [
        { code: 'A', label: '並行工作階段', detail: '跨本機與遠端主機的隔離 Worktree' },
        { code: 'B', label: '每日筆記', detail: '@對話 與 @成員 即時固定在旁' },
        { code: 'C', label: 'Agent Role', detail: '@工程師 與 @審查員 並肩協作' },
      ],
    },
    mobile: {
      eyebrow: '原生行動端',
      title: '原生雙端，極致流暢。',
      body: '動態島即時核准，手機直連遠端瀏覽器與模擬器，本機優先隨時順暢掌控。',
      docsLabel: '行動端指南',
      downloadLabel: '全部下載',
      banner: {
        ariaLabel: '原生行動端介面展示',
        pauseLabel: '暫停輪播捲動',
        playLabel: '恢復自動捲動',
        slides: [
          {
            id: 'island',
            label: '動態島',
            alt: 'Lody 動態島展開審批卡片，支援一鍵拒絕或允許 Agent 執行指令',
          },
          {
            id: 'activity',
            label: '即時動態',
            alt: 'Lody iOS 鎖定畫面即時動態卡片，一眼掌握權限審批、執行中與已完成的多路 Agent 對話',
          },
          {
            id: 'chats',
            label: '對話列表',
            alt: 'Lody 原生行動端對話列表，顯示進行中、待核准與 PR 關聯對話',
          },
          {
            id: 'chat',
            label: '對話內容',
            alt: 'Lody 原生行動端對話內容頁，呈現多角色協作、檔案變更與遠端預覽',
          },
          {
            id: 'today',
            label: '每日筆記',
            alt: 'Lody 原生行動端每日筆記大綱頁，呈現待辦清單與即時 @對話 連結',
          },
        ],
      },
      qr: {
        iosTab: 'iOS',
        androidTab: 'Android',
        iosHint: '掃碼前往 App Store 安裝',
        androidHint: '掃碼前往 Google Play 安裝',
        iosQrAlt: 'Lody iOS App Store 下載 QR Code',
        androidQrAlt: 'Lody Android 下載 QR Code',
        appStoreLabel: 'App Store',
        googlePlayLabel: 'Google Play',
      },
      pillars: [
        { title: '動態島即時核准', body: '免解鎖即可在鎖定畫面盯進度並點擊允許或拒絕。' },
        {
          title: '遠端預覽瀏覽器與模擬器',
          body: '用手機直接檢視遠端主機的外部瀏覽器、iOS 模擬器與 Android 模擬器。',
        },
        {
          title: '本機優先，離線照常使用',
          body: '對話、筆記與狀態預設保存在本機，秒開即讀，連線後自動同步。',
        },
      ],
    },
    community: {
      eyebrow: '社群回饋',
      title: '來自 X 與社群的真實聲音。',
      body: '桌面並行、手機審批與多 Agent 協作的日常使用心得。',
      wallAriaLabel: '社群用戶評價滾動牆',
      pauseLabel: '暫停',
      playLabel: '繼續',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      eyebrow: '本機優先與即時同步',
      title: '本機優先，無限裝置即時同步。',
      body: '隨時接入任意數量的電腦、手機與遠端主機。每台裝置本機零延遲讀寫，同步引擎自動搞定斷線重連、狀態合併與端對端加密。',
      docsLabel: '了解同步與 CLI 架構',
      diagram: {
        barTitle: '即時同步引擎',
        liveStatus: '即時同步中',
        engineName: 'LODY SYNC',
        unlimitedBadge: '無限裝置接入',
        e2eeBadge: '端對端加密同步',
        localFirstTag: '本機優先',
        syncedTag: '已同步',
        ariaLabel: '本機優先即時同步引擎示意圖，連接無限裝置並支援端對端加密',
        devices: {
          macbook: { name: 'MacBook', meta: '本機 0ms' },
          studio: { name: 'Mac Studio', meta: '常駐主機' },
          iphone: { name: 'iPhone', meta: '原生應用' },
          linux: { name: 'Linux 主機', meta: '遠端守護' },
          android: { name: 'Android', meta: '原生應用' },
          cloud: { name: 'Web 與雲端', meta: '隨時接入' },
        },
      },
      pillars: [
        {
          title: '本機優先，離線無感合併',
          body: '每台裝置保存完整本機資料，離線照常讀寫，連網後自動無衝突同步，極速穩定。',
        },
        {
          title: '連接無限裝置，引擎自動處理一切',
          body: '自由連接多台筆電、手機、遠端伺服器與瀏覽器，所有狀態與佇列交給同步引擎統一協調。',
        },
        {
          title: '原生支援端對端加密',
          body: '同步資料在離開本機前完成加密，同步服務只高速轉發密文，金鑰始終留存於你的授權裝置。',
        },
      ],
    },
    dailyNotes: {
      eyebrow: '每日筆記（Today）',
      title: '與對話即時聯動的每日筆記。',
      body: '⌘⇧D 隨時喚出大綱，用 @對話 與 @成員 串聯一天裡的並行任務。',
      docsLabel: '每日工作流',
      pillars: [
        {
          title: '關聯 @對話 與即時狀態',
          body: '在筆記中直接 @對話，隨時掌握執行與審批狀態，點一下直達對應對話。',
        },
        { title: '⌘⇧D 輕量視窗', body: '桌面秒開、手機同步，隨時記下關鍵決策。' },
        { title: '團隊進度透明可視', body: '切看隊友今日大綱，無須冗長站會。' },
      ],
    },
    roles: {
      eyebrow: 'Agent 團隊',
      title: '像叫隊友一樣，@\u00A0Agent 團隊協作。',
      body: '在對話裡直接 @ 不同角色，自動拆分子對話平行推進並把結果彙回這裡。',
      docsLabel: 'Agent 角色文件',
      pillars: [
        {
          title: '把常用配置存成 @角色',
          body: '模型、機器、權限與職責一次配好，對話裡像叫同事一樣隨時調用。',
        },
        {
          title: '子對話平行，結論自動回收',
          body: '各角色在獨立子對話裡分工推進、互相複核，結果直接收斂到主對話。',
        },
        {
          title: '記憶、快捷指令與排程續跑',
          body: '掛載角色記憶沉澱規範，搭配 / 快捷指令或定時巡檢持續運轉。',
        },
      ],
    },
    team: {
      eyebrow: '多人協作',
      title: '邀請同事加入，一起即時接力。',
      body: '預設一切私有。依需求共享進行中的對話、撥開關開放機器與專案，也能在每日筆記裡直接 @ 同事同步進度。',
      docsLabel: '多人協作文件',
      compareLabel: '分享連結 vs 即時交接',
      tiers: [
        {
          tabId: 'chat',
          level: '共享進行中的對話',
          scope: '私有、僅檢視、可編輯',
          summary: '依同事獨立設定唯讀圍觀或可編輯接力，不必再靠截圖轉述脈絡。',
        },
        {
          tabId: 'resources',
          level: '依開關共享機器與專案',
          scope: '預設私有，按需開啟',
          summary: '用開關控管哪些機器與專案對團隊可見，私人目錄與本機金鑰始終隔離。',
        },
        {
          tabId: 'members',
          level: '成員管理與每日筆記',
          scope: '信箱邀請，筆記 @ 同事',
          summary: '透過信箱管理工作區成員，在每日筆記裡直接 @ 同事並查看各自進展。',
        },
      ],
    },
    agents: {
      eyebrow: '多 Agent 完整接入',
      title: '滿血原生能力，不止於 ACP。',
      body: '內建 10 款主流 Agent 原生運行時，完整保留各自獨有特性，同時相容全部開放 ACP 生態。',
      footnote: '沿用既有訂閱、API Key 或本機 Magpie 閘道，零加價。',
      docsLabel: '原生能力矩陣',
      migrateLabel: '從 Claude Code / Codex 遷移',
      wall: {
        title: '……並相容全部開放 ACP 生態',
        body: 'Cursor、Gemini CLI、OpenCode、Cline、Goose、Qwen、Copilot 及任意自訂 stdio ACP 指令。',
        label: '透過 Agent Client Protocol 接入的其他開放 ACP Agent',
      },
    },
    security: {
      eyebrow: '安全與隱私',
      badge: '端對端加密即將上線',
      title: '端對端加密，以密碼學驗證。',
      body: '金鑰僅留存授權裝置，簽章權限帳本防止靜默植入。',
      docsLabel: '端對端加密架構',
      ledgerLabel: '簽章權限帳本',
      diagramTitle: 'e2ee://signed-ledger.verify',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: '同步中繼',
        relaySub: '全程密文',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: '防竄改簽章權限帳本',
        verified: '帳本驗證通過',
      },
      pillars: [
        { title: '零知識裝置金鑰', body: '對話、Diff 與附件僅在授權裝置加解密。' },
        { title: '簽章權限帳本', body: '成員與裝置授權鏈式簽章，杜絕靜默植入。' },
        { title: 'Passkey 與鑰匙圈', body: '安全碼配對、Passkey 復原，憑證僅存本機。' },
      ],
    },
    cta: {
      slogan: '你的 Agents，處處同步。',
      lead: '桌面、原生手機與遠端主機，同一工作區。',
      allPlatforms: '全部平台',
      github: '到 GitHub 點 Star',
      bookCall: '與創辦人聊聊',
    },
  },

  ja: {
    skipToContent: '本文へスキップ',
    labels: {
      macArm: 'macOS 版をダウンロード',
      macIntel: 'Intel Mac',
      win: 'Windows 版をダウンロード',
      linux: 'Linux 版をダウンロード',
      ios: 'App Store で入手',
      android: 'Android APK をダウンロード',
      browser: 'Web アプリを開く',
    },
    hero: {
      eyebrow: 'AI エージェントワークスペース',
      prefix: 'すべての Agent を並列に。',
      suffix: 'どこからでも自在に操る。',
      lead: '既存の Claude Code・Codex・Antigravity などをそのまま利用。デスクトップで並列実行し、ネイティブスマホからいつでも操作、必要ならチームへ共有。',
      otherDownloads: '全ダウンロード',
    },
    stage: {
      productDemo: 'ワークスペース',
      alt: 'Lody デスクトップ：親会話と子会話が並ぶステータス表示のサイドバー、メンバーと会話をメンションした今日のノート、エンジニアとレビュアーの Agent Role に作業を任せる会話。',
      legend: [
        { code: 'A', label: '並列セッション', detail: 'ローカル・遠隔ホスト上の分離 worktree' },
        { code: 'B', label: 'デイリーノート', detail: '@セッション・@メンバーをチャット横に常駐' },
        { code: 'C', label: 'Agent Role', detail: '@Engineer と @Reviewer が協調実行' },
      ],
    },
    mobile: {
      eyebrow: 'ネイティブモバイル',
      title: '滑らかなネイティブ iOS / Android。',
      body: 'Dynamic Island で即承認、遠隔ブラウザとシミュレーターをスマホで確認、ローカルファーストで軽快に。',
      docsLabel: 'モバイルガイド',
      downloadLabel: 'すべてのダウンロード',
      banner: {
        ariaLabel: 'ネイティブモバイル画面一覧',
        pauseLabel: 'スクロールを一時停止',
        playLabel: '自動スクロールを再開',
        slides: [
          {
            id: 'island',
            label: 'Dynamic Island',
            alt: 'ワンタップで拒否・許可できる Lody の Dynamic Island 展開承認カード',
          },
          {
            id: 'activity',
            label: 'ライブアクティビティ',
            alt: '権限待ち・実行中・完了済みの並列エージェントを一覧表示する Lody のロック画面ライブアクティビティ',
          },
          {
            id: 'chats',
            label: '会話一覧',
            alt: '実行中・承認待ち・PR連携セッションを表示する Lody ネイティブ会話一覧',
          },
          {
            id: 'chat',
            label: '会話画面',
            alt: 'Agent Role 連携とファイル編集、遠隔プレビューを備えた Lody ネイティブ会話画面',
          },
          {
            id: 'today',
            label: 'デイリーノート',
            alt: 'ToDo とライブ @セッション 参照を備えた Lody ネイティブのデイリーノート画面',
          },
        ],
      },
      qr: {
        iosTab: 'iOS',
        androidTab: 'Android',
        iosHint: 'スキャンして App Store を開く',
        androidHint: 'スキャンして Google Play を開く',
        iosQrAlt: 'Lody iOS App Store ダウンロード用 QR コード',
        androidQrAlt: 'Lody Android ダウンロード用 QR コード',
        appStoreLabel: 'App Store',
        googlePlayLabel: 'Google Play',
      },
      pillars: [
        { title: 'Dynamic Island 承認', body: 'ロック画面から進捗確認と権限承認をワンタップで。' },
        {
          title: '遠隔ブラウザ＆モバイルシミュレーター',
          body: '遠隔ホストの外部ブラウザ、iOS・Android シミュレーターをスマホからリアルタイム確認。',
        },
        {
          title: 'ローカルファースト設計',
          body: '会話・ノート・状態を端末へ即時保存。圏外でも閲覧でき、再接続で自動同期。',
        },
      ],
    },
    community: {
      eyebrow: 'コミュニティの声',
      title: 'X やコミュニティで届くリアルな声。',
      body: 'デスクトップ並列、モバイル承認、マルチ Agent 運用の実体験。',
      wallAriaLabel: 'コミュニティからの評価ウォール',
      pauseLabel: '一時停止',
      playLabel: '再開',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      eyebrow: 'ローカルファースト同期',
      title: 'ローカルファーストで、無限の端末をリアルタイム同期。',
      body: 'PC、スマホ、遠隔ホストを何台でも接続。オフラインでも即座に書き込め、同期エンジンが再接続や統合、エンドツーエンド暗号化まで自動で処理します。',
      docsLabel: '同期と CLI アーキテクチャ',
      diagram: {
        barTitle: 'リアルタイム同期エンジン',
        liveStatus: 'リアルタイム同期',
        engineName: 'LODY SYNC',
        unlimitedBadge: '台数無制限で接続',
        e2eeBadge: 'エンドツーエンド暗号化',
        localFirstTag: 'ローカルファースト',
        syncedTag: '同期済み',
        ariaLabel: '無制限の端末をエンドツーエンド暗号化でつなぐリアルタイム同期エンジンの構成図',
        devices: {
          macbook: { name: 'MacBook', meta: 'ローカル 0ms' },
          studio: { name: 'Mac Studio', meta: '常駐ホスト' },
          iphone: { name: 'iPhone', meta: 'iOS ネイティブ' },
          linux: { name: 'Linux ホスト', meta: '遠隔デーモン' },
          android: { name: 'Android', meta: 'Compose' },
          cloud: { name: 'Web / クラウド', meta: 'どこからでも' },
        },
      },
      pillars: [
        {
          title: 'ローカルファーストで途切れない',
          body: '各端末が完全なローカルデータを保持。オフライン編集や回線切替後も競合なく自動で同期します。',
        },
        {
          title: '実質無制限の端末を一元同期',
          body: 'ノート PC、開発サーバー、iPhone、Android、ブラウザを何台でも追加可能。同期エンジンがすべてを捌きます。',
        },
        {
          title: '転送時もエンドツーエンド暗号化',
          body: 'データは端末を出る前に暗号化され、同期サービスは暗号文のみを高速中継します。',
        },
      ],
    },
    dailyNotes: {
      eyebrow: 'デイリーノート（Today）',
      title: '会話とつながるデイリーノート。',
      body: '⌘⇧D で即起動。@セッション と @メンバー をひとつのアウトラインで繋ぎます。',
      docsLabel: '日々のワークフロー',
      pillars: [
        {
          title: '@セッション 参照とライブ状態',
          body: 'メモ内に @セッション をそのまま埋め込み、進捗確認から該当会話への移動までワンクリック。',
        },
        { title: '軽量ウィンドウ（⌘⇧D）', body: 'デスクトップもスマホも遅延ゼロで記録・同期。' },
        { title: '定例なしでチーム共有', body: 'メンバーの Today を見て今日の動きを即把握。' },
      ],
    },
    roles: {
      eyebrow: 'Agent チーム',
      title: '仲間を呼ぶように、@ メンションで Agent チームを動かす。',
      body: '会話内で保存済みロールを @ メンションするだけで子会話へ並列分担し、結果をまとめます。',
      docsLabel: 'Agent ロール設定',
      pillars: [
        {
          title: 'よく使う設定を @ロール に保存',
          body: 'モデル、マシン、権限、指示をまとめて保存し、仲間のようにすぐ呼び出せます。',
        },
        {
          title: '子会話で並列進行して自動集約',
          body: '各ロールが独立した子会話で進め、相互確認した要点を元の会話へ戻します。',
        },
        {
          title: '記憶・ショートカット・定期実行',
          body: 'ロールごとの永続メモリや / ショートカット、定期巡回でチームを継続稼働。',
        },
      ],
    },
    team: {
      eyebrow: 'メンバーとの協業',
      title: '同僚を招待して、そのまま引き継ぐ。',
      body: 'すべて既定で非公開。進行中の会話を共有し、マシンやプロジェクトをスイッチで公開、今日のノートで同僚を @ メンションできます。',
      docsLabel: 'メンバー協業ガイド',
      compareLabel: '共有リンク vs ライブ引き継ぎ',
      tiers: [
        {
          tabId: 'chat',
          level: '進行中の会話を共有',
          scope: '非公開、閲覧、編集',
          summary: '同僚ごとに閲覧のみ・編集可を切り替え、スクリーンショットなしで引き継げます。',
        },
        {
          tabId: 'resources',
          level: 'マシンとプロジェクトをスイッチ共有',
          scope: '既定非公開、必要な分だけ',
          summary:
            '個人フォルダやローカル鍵は隔離したまま、共有したいマシンやプロジェクトだけを開放。',
        },
        {
          tabId: 'members',
          level: 'メンバー管理と今日のノート',
          scope: 'メール招待と @メンション',
          summary: 'メールで同僚を招待し、今日のノートで同僚を @ メンションして進捗を共有します。',
        },
      ],
    },
    agents: {
      eyebrow: 'マルチ Agent 統合',
      title: 'ACP を超えるフルネイティブ統合。',
      body: '10 の組み込みハーネスで固有機能をすべて活かし、オープン ACP 全体も受け入れます。',
      footnote: '既存サブスク、API キー、Magpie ローカルゲートウェイをそのまま利用。',
      docsLabel: 'ネイティブ機能一覧',
      migrateLabel: 'Claude Code / Codex から移行',
      wall: {
        title: '……さらにオープン ACP 対応 Agent すべてに対応',
        body: 'Cursor、Gemini CLI、OpenCode、Cline、Goose、Qwen、Copilot、およびカスタム stdio ACP に対応。',
        label: 'Agent Client Protocol 経由で接続するその他のオープン ACP エージェント',
      },
    },
    security: {
      eyebrow: 'セキュリティと暗号化',
      badge: 'E2EE 近日公開',
      title: '暗号で検証するエンドツーエンド保護。',
      body: 'デバイス専用鍵と署名付き権限台帳で、リレーからコードを読み取り不能に。',
      docsLabel: 'E2EE アーキテクチャ',
      ledgerLabel: '署名付き権限台帳',
      diagramTitle: 'e2ee://signed-ledger.verify',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: '同期リレー',
        relaySub: '暗号文のみ',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: '改ざん検知付き署名台帳',
        verified: '台帳検証済み',
      },
      pillars: [
        { title: 'ゼロ知識デバイス鍵', body: '会話・差分・添付は認可端末のみで暗号化。' },
        { title: '署名付き権限台帳', body: 'ハッシュ連鎖署名で不正な端末追加を遮断。' },
        {
          title: 'Passkey とキーチェーン',
          body: '認証コード照合、Passkey 復旧、MCP 鍵はローカル保管。',
        },
      ],
    },
    cta: {
      slogan: 'あなたの Agents を、どこでも。',
      lead: 'デスクトップ、ネイティブスマホ、遠隔ホストをひとつに。',
      allPlatforms: 'すべてのプラットフォーム',
      github: 'GitHub で Star する',
      bookCall: '創業者と話す',
    },
  },

  ko: {
    skipToContent: '본문으로 건너뛰기',
    labels: {
      macArm: 'macOS용 다운로드',
      macIntel: 'Intel Mac',
      win: 'Windows용 다운로드',
      linux: 'Linux용 다운로드',
      ios: 'App Store에서 받기',
      android: 'Android APK 다운로드',
      browser: '웹 앱 열기',
    },
    hero: {
      eyebrow: 'AI 에이전트 워크스페이스',
      prefix: '모든 에이전트를 병렬로.',
      suffix: '어디서나 즉시 제어.',
      lead: '기존 Claude Code, Codex, Antigravity 등 구독 그대로. 데스크톱 병렬 실행, 네이티브 모바일 원격 제어, 필요할 때 팀과 실시간 공유.',
      otherDownloads: '전체 다운로드',
    },
    stage: {
      productDemo: '워크스페이스',
      alt: 'Lody 데스크톱: 상위 대화와 하위 대화가 보이는 상태 보기 사이드바, 팀원과 대화를 멘션한 오늘 노트, 엔지니어와 리뷰어 Agent Role에게 작업을 맡기는 대화.',
      legend: [
        { code: 'A', label: '병렬 세션', detail: '로컬과 원격 호스트의 격리된 worktree' },
        { code: 'B', label: '데일리 노트', detail: '채팅 옆에 고정된 @세션 및 @팀원 링크' },
        { code: 'C', label: 'Agent Role', detail: '@엔지니어와 @리뷰어 동시 협업' },
      ],
    },
    mobile: {
      eyebrow: '네이티브 모바일',
      title: '매끄러운 네이티브 iOS 및 Android.',
      body: 'Dynamic Island 즉시 승인, 원격 브라우저와 시뮬레이터 실시간 프리뷰, 로컬 퍼스트의 쾌적함까지.',
      docsLabel: '모바일 가이드',
      downloadLabel: '전체 다운로드',
      banner: {
        ariaLabel: '네이티브 모바일 앱 화면',
        pauseLabel: '스크롤 일시 정지',
        playLabel: '자동 스크롤 재개',
        slides: [
          {
            id: 'island',
            label: 'Dynamic Island',
            alt: '원탭으로 거부 또는 허용할 수 있는 Lody Dynamic Island 확장 승인 카드',
          },
          {
            id: 'activity',
            label: '실시간 현황',
            alt: '권한 대기, 실행 중, 완료된 병렬 에이전트를 한눈에 보여 주는 Lody 잠금 화면 실시간 현황',
          },
          {
            id: 'chats',
            label: '대화 목록',
            alt: '실행 중, 승인 대기, PR 연결 세션을 보여주는 Lody 네이티브 대화 목록',
          },
          {
            id: 'chat',
            label: '대화 내용',
            alt: 'Agent Role 협업, 코드 편집, 원격 프리뷰가 담긴 Lody 네이티브 대화 화면',
          },
          {
            id: 'today',
            label: '데일리 노트',
            alt: '할 일과 실시간 @세션 멘션이 연결된 Lody 네이티브 데일리 노트 화면',
          },
        ],
      },
      qr: {
        iosTab: 'iOS',
        androidTab: 'Android',
        iosHint: '스캔하여 App Store 열기',
        androidHint: '스캔하여 Google Play 열기',
        iosQrAlt: 'Lody iOS App Store 다운로드 QR 코드',
        androidQrAlt: 'Lody Android 다운로드 QR 코드',
        appStoreLabel: 'App Store',
        googlePlayLabel: 'Google Play',
      },
      pillars: [
        {
          title: 'Dynamic Island 승인',
          body: '잠금 화면에서 진행 확인과 권한 승인 및 거부를 한 번에.',
        },
        {
          title: '원격 브라우저 및 iOS, Android 시뮬레이터',
          body: '모바일에서 원격 호스트의 외부 브라우저와 모바일 시뮬레이터를 실시간으로 확인.',
        },
        {
          title: '로컬 퍼스트 아키텍처',
          body: '대화, 노트, 상태를 기기에 우선 저장해 즉시 열고, 오프라인 작업 후 자동 동기화.',
        },
      ],
    },
    community: {
      eyebrow: '커뮤니티 반응',
      title: 'X와 커뮤니티에서 전하는 생생한 후기.',
      body: '데스크톱 병렬, 모바일 승인, 멀티 에이전트 실사용 경험.',
      wallAriaLabel: '커뮤니티 후기 스크롤 월',
      pauseLabel: '일시정지',
      playLabel: '재개',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      eyebrow: '로컬 퍼스트 실시간 동기화',
      title: '로컬 퍼스트로 무제한 기기를 실시간 동기화.',
      body: '노트북, 스마트폰, 원격 호스트를 사실상 무제한으로 연결하세요. 오프라인에서도 지연 없이 기록되고 동기화 엔진이 재연결, 병합, 종단간 암호화까지 모두 처리합니다.',
      docsLabel: '동기화 및 CLI 아키텍처',
      diagram: {
        barTitle: '실시간 동기화 엔진',
        liveStatus: '실시간 동기화',
        engineName: 'LODY SYNC',
        unlimitedBadge: '무제한 기기 연결',
        e2eeBadge: '종단간 암호화 지원',
        localFirstTag: '로컬 퍼스트',
        syncedTag: '동기화됨',
        ariaLabel: '종단간 암호화를 지원하는 무제한 다중 기기 실시간 동기화 엔진 다이어그램',
        devices: {
          macbook: { name: 'MacBook', meta: '로컬 0ms' },
          studio: { name: 'Mac Studio', meta: '상시 호스트' },
          iphone: { name: 'iPhone', meta: '네이티브 iOS' },
          linux: { name: 'Linux 서버', meta: '원격 데몬' },
          android: { name: 'Android', meta: 'Compose' },
          cloud: { name: '웹 및 클라우드', meta: '어디서나' },
        },
      },
      pillars: [
        {
          title: '로컬 퍼스트, 오프라인도 끊김 없이',
          body: '모든 기기에 완전한 로컬 데이터를 유지해 오프라인 작업이나 네트워크 전환 후에도 충돌 없이 자동 동기화됩니다.',
        },
        {
          title: '사실상 무제한 기기 연결',
          body: '데스크톱, 원격 Linux 호스트, 모바일, 브라우저를 자유롭게 추가해도 동기화 엔진이 안정적으로 조율합니다.',
        },
        {
          title: '전송 구간 종단간 암호화',
          body: '동기화 데이터는 기기를 떠나기 전에 암호화되며 릴레이는 암호문만 초고속으로 전달합니다.',
        },
      ],
    },
    dailyNotes: {
      eyebrow: '데일리 노트 (Today)',
      title: '대화와 실시간 연결되는 데일리 노트.',
      body: '⌘⇧D로 즉시 여는 아웃라이너. @세션 과 @팀원 을 하나의 흐름으로 이어 줍니다.',
      docsLabel: '데일리 워크플로',
      pillars: [
        {
          title: '@세션 멘션과 실시간 상태',
          body: '노트 안에 @세션 을 바로 연결해 진행과 승인 상태를 확인하고 대화로 즉시 이동합니다.',
        },
        { title: '즉시 경량 창(⌘⇧D)', body: '데스크톱과 모바일 모두 지연 없이 기록하고 동기화.' },
        { title: '스탠드업 없는 팀 투명성', body: '팀원의 Today 스트림으로 오늘 현황을 한눈에.' },
      ],
    },
    roles: {
      eyebrow: 'Agent 팀',
      title: '동료를 부르듯 @ 멘션으로 Agent 팀과 협업하세요.',
      body: '대화에서 저장해 둔 역할을 @ 호출하면 하위 대화로 병렬 분배하고 결과를 한곳에 모아 줍니다.',
      docsLabel: 'Agent 역할 문서',
      pillars: [
        {
          title: '자주 쓰는 설정을 @역할 로 저장',
          body: '모델, 머신, 권한, 지침을 한 번에 묶어 동료처럼 바로 호출합니다.',
        },
        {
          title: '하위 대화 병렬 진행과 자동 취합',
          body: '각 역할이 독립 하위 대화에서 교차 검토한 결과를 메인 대화로 정리합니다.',
        },
        {
          title: '메모리, 단축 명령, 예약 실행',
          body: '역할별 영구 메모리와 / 단축 명령, 정기 점검으로 팀을 꾸준히 굴립니다.',
        },
      ],
    },
    team: {
      eyebrow: '동료와 함께 협업',
      title: '동료를 초대해 실시간으로 이어서 작업하세요.',
      body: '기본은 모두 비공개입니다. 진행 중인 대화를 공유하고, 머신과 프로젝트를 스위치로 열며, 오늘 노트에서 동료를 @ 멘션하세요.',
      docsLabel: '팀 협업 안내',
      compareLabel: '공유 링크 vs 실시간 인수인계',
      tiers: [
        {
          tabId: 'chat',
          level: '진행 중인 대화 공유',
          scope: '비공개, 읽기, 편집',
          summary: '동료별로 읽기 전용 또는 편집 권한을 부여해 스크린샷 없이 바로 이어받습니다.',
        },
        {
          tabId: 'resources',
          level: '머신과 프로젝트 스위치 공유',
          scope: '기본 비공개, 필요할 때만',
          summary: '개인 폴더와 로컬 키는 격리한 채 원하는 머신과 프로젝트만 스위치로 공유합니다.',
        },
        {
          tabId: 'members',
          level: '멤버 관리와 오늘 노트',
          scope: '이메일 초대 및 @멘션',
          summary: '이메일로 동료를 초대하고 오늘 노트에서 서로를 @ 멘션해 진행 상황을 맞춥니다.',
        },
      ],
    },
    agents: {
      eyebrow: '멀티 에이전트',
      title: 'ACP를 넘어선 풀 네이티브.',
      body: '10개 내장 하네스의 고유 모드를 모두 유지하고 오픈 ACP 생태계 전체도 품습니다.',
      footnote: '기존 구독, API 키, 로컬 Magpie 게이트웨이 그대로. 추가 비용 없음.',
      docsLabel: '네이티브 기능표',
      migrateLabel: 'Claude Code, Codex에서 전환',
      wall: {
        title: '……여기에 오픈 ACP 생태계 에이전트까지',
        body: 'Cursor, Gemini CLI, OpenCode, Cline, Goose, Qwen, Copilot 및 커스텀 stdio ACP 명령.',
        label: 'Agent Client Protocol을 통해 연결하는 추가 오픈 ACP 에이전트',
      },
    },
    security: {
      eyebrow: '보안 및 E2EE',
      badge: 'E2EE 출시 예정',
      title: '암호학으로 검증하는 종단간 암호화.',
      body: '기기 전용 키와 서명된 권한 원장으로 릴레이에서도 코드를 보호합니다.',
      docsLabel: 'E2EE 아키텍처',
      ledgerLabel: '서명된 권한 원장',
      diagramTitle: 'e2ee://signed-ledger.verify',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: '동기화 릴레이',
        relaySub: '암호문만 전달',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: '위변조 방지 서명 원장',
        verified: '원장 검증 완료',
      },
      pillars: [
        { title: '제로 지식 기기 키', body: '대화, Diff, 파일은 인가된 기기에서만 암호화.' },
        { title: '서명된 권한 원장', body: '해시 체인 서명으로 무단 멤버와 기기 추가 차단.' },
        { title: 'Passkey & OS 키체인', body: '보안 코드 페어링, Passkey 복구, 로컬 전용 MCP 키.' },
      ],
    },
    cta: {
      slogan: '당신의 에이전트, 어디서나.',
      lead: '데스크톱, 네이티브 모바일, 원격 호스트를 하나로.',
      allPlatforms: '전체 플랫폼',
      github: 'GitHub에서 Star 누르기',
      bookCall: '창업자와 통화 예약',
    },
  },

  es: {
    skipToContent: 'Saltar al contenido',
    labels: {
      macArm: 'Descargar para macOS',
      macIntel: 'Intel Mac',
      win: 'Descargar para Windows',
      linux: 'Descargar para Linux',
      ios: 'Descargar en App Store',
      android: 'Descargar APK de Android',
      browser: 'Abrir Web App',
    },
    hero: {
      eyebrow: 'Espacio de trabajo para agentes IA',
      prefix: 'Todos tus agentes en paralelo.',
      suffix: 'Control desde cualquier lugar.',
      lead: 'Usa tus suscripciones de Claude Code, Codex, Antigravity y más. Sesiones paralelas en escritorio, control remoto en móvil nativo y traspaso en vivo a tu equipo.',
      otherDownloads: 'Todas las descargas',
    },
    stage: {
      productDemo: 'Espacio de trabajo',
      alt: 'Lody para escritorio: barra lateral de estado, notas de Hoy con menciones y Agent Roles Ingeniero y Revisor.',
      legend: [
        {
          code: 'A',
          label: 'Sesiones paralelas',
          detail: 'Worktrees aislados en hosts locales y remotos',
        },
        { code: 'B', label: 'Notas diarias', detail: 'Menciones vivas @sesión y @compañero' },
        { code: 'C', label: 'Agent Roles', detail: '@Ingeniero y @Revisor en paralelo' },
      ],
    },
    mobile: {
      eyebrow: 'Móvil nativo',
      title: 'iOS y Android nativos y fluidos.',
      body: 'Aprueba en Dynamic Island, previsualiza navegadores y simuladores remotos y trabaja en modo local-first.',
      docsLabel: 'Guía móvil',
      downloadLabel: 'Todas las descargas',
      banner: {
        ariaLabel: 'Pantallas nativas móviles',
        pauseLabel: 'Pausar desplazamiento',
        playLabel: 'Reanudar desplazamiento',
        slides: [
          {
            id: 'island',
            label: 'Isla Dinámica',
            alt: 'Tarjeta expandida de Lody en Dynamic Island con botones de Denegar y Permitir en un toque',
          },
          {
            id: 'activity',
            label: 'Actividad en vivo',
            alt: 'Actividad en vivo de Lody en la pantalla bloqueada con sesiones pendientes, activas y completadas',
          },
          {
            id: 'chats',
            label: 'Conversaciones',
            alt: 'Lista nativa de conversaciones de Lody con sesiones activas, pendientes y PRs',
          },
          {
            id: 'chat',
            label: 'Chat',
            alt: 'Vista de conversación nativa de Lody con Agent Roles, cambios y vistas previas remotas',
          },
          {
            id: 'today',
            label: 'Notas diarias',
            alt: 'Notas diarias nativas de Lody con tareas y menciones de sesiones en vivo',
          },
        ],
      },
      qr: {
        iosTab: 'iOS',
        androidTab: 'Android',
        iosHint: 'Escanea para abrir App Store',
        androidHint: 'Escanea para abrir Google Play',
        iosQrAlt: 'Código QR para descargar Lody en iOS App Store',
        androidQrAlt: 'Código QR para descargar Lody en Android',
        appStoreLabel: 'App Store',
        googlePlayLabel: 'Google Play',
      },
      pillars: [
        {
          title: 'Aprobación en Dynamic Island',
          body: 'Aprueba o deniega permisos desde la pantalla bloqueada.',
        },
        {
          title: 'Navegador remoto y simuladores iOS / Android',
          body: 'Inspecciona navegadores de desarrollo y simuladores móviles remotos desde el teléfono.',
        },
        {
          title: 'Arquitectura local-first',
          body: 'Chats, notas y estado viven en el dispositivo para abrir al instante y sincronizar al reconectar.',
        },
      ],
    },
    community: {
      eyebrow: 'Voces de la comunidad',
      title: 'Lo que comparten en X y Discord.',
      body: 'Flujos reales con escritorio en paralelo, móvil nativo y multi-agente.',
      wallAriaLabel: 'Muro interactivo de opiniones de la comunidad',
      pauseLabel: 'Pausar',
      playLabel: 'Reanudar',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      eyebrow: 'Sincronización local-first',
      title: 'Sincronización local-first en tiempo real para todos tus dispositivos.',
      body: 'Conecta tantos portátiles, teléfonos y servidores remotos como necesites. Trabaja sin conexión y deja que el motor se encargue de reconectar, fusionar y cifrar de extremo a extremo.',
      docsLabel: 'Arquitectura de sincronización',
      diagram: {
        barTitle: 'Motor de sincronización',
        liveStatus: 'En tiempo real',
        engineName: 'LODY SYNC',
        unlimitedBadge: 'Dispositivos ilimitados',
        e2eeBadge: 'Cifrado extremo a extremo',
        localFirstTag: 'Local-first',
        syncedTag: 'Sincronizado',
        ariaLabel:
          'Diagrama del motor de sincronización en tiempo real conectando dispositivos ilimitados con cifrado de extremo a extremo',
        devices: {
          macbook: { name: 'MacBook', meta: '0ms local' },
          studio: { name: 'Mac Studio', meta: 'Host activo' },
          iphone: { name: 'iPhone', meta: 'iOS nativo' },
          linux: { name: 'Linux Host', meta: 'Daemon CLI' },
          android: { name: 'Android', meta: 'Compose' },
          cloud: { name: 'Web y nube', meta: 'En todo lugar' },
        },
      },
      pillars: [
        {
          title: 'Velocidad local-first sin pérdida de estado',
          body: 'Cada dispositivo conserva una copia local completa; al volver a conectarse, los cambios se fusionan sin conflictos.',
        },
        {
          title: 'Dispositivos prácticamente ilimitados',
          body: 'Añade equipos de escritorio, móviles, servidores Linux y navegadores mientras el motor orquesta todo.',
        },
        {
          title: 'Cifrado de extremo a extremo',
          body: 'Cada actualización se cifra antes de salir de tus dispositivos, manteniendo el relé ciego al contenido.',
        },
      ],
    },
    dailyNotes: {
      eyebrow: 'Notas diarias (Today)',
      title: 'Notas diarias ligadas a tus sesiones.',
      body: 'Abre un esquema rápido con ⌘⇧D. Conecta @sesiones y @compañeros en un solo flujo.',
      docsLabel: 'Flujo diario',
      pillars: [
        {
          title: 'Menciones directas a @sesiones',
          body: 'Enlaza cualquier @sesión en línea, sigue su estado en vivo y salta directo a la conversación.',
        },
        { title: 'Ventana ligera (⌘⇧D)', body: 'Captura instantánea en escritorio y móvil.' },
        {
          title: 'Ritmo de equipo sin reuniones',
          body: 'Ve qué avanza cada compañero en tiempo real.',
        },
      ],
    },
    roles: {
      eyebrow: 'Equipo de Agents',
      title: 'Colabora con un equipo de agents usando @menciones.',
      body: 'Menciona Roles guardados en cualquier chat para repartir trabajo en paralelo y reunir el resultado.',
      docsLabel: 'Docs de Agent Roles',
      pillars: [
        {
          title: 'Guarda cualquier ajuste como @Role',
          body: 'Agrupa modelo, máquina, permisos e instrucciones y llámalo como a un compañero.',
        },
        {
          title: 'Sesiones hijas en paralelo, un resumen',
          body: 'Cada Role avanza en su propia sesión, revisa a sus pares y reporta aquí.',
        },
        {
          title: 'Memoria, atajos y tareas programadas',
          body: 'Conserva normas en la memoria del Role y activa flujos recurrentes solos.',
        },
      ],
    },
    team: {
      eyebrow: 'Trabajo con colegas',
      title: 'Invita a tus colegas y pasad el relevo en vivo.',
      body: 'Privado por defecto. Comparte conversaciones activas, activa el interruptor en máquinas y proyectos, y menciona a colegas en Hoy.',
      docsLabel: 'Colaboración en equipo',
      compareLabel: 'Enlace vs Traspaso en vivo',
      tiers: [
        {
          tabId: 'chat',
          level: 'Conversaciones en vivo',
          scope: 'Privado, Lectura, Edición',
          summary: 'Invita a colegas a seguir una sesión o continuarla contigo sin capturas.',
        },
        {
          tabId: 'resources',
          level: 'Máquinas y proyectos',
          scope: 'Privado por defecto',
          summary:
            'Activa el interruptor para compartir un equipo o proyecto sin exponer carpetas ni claves.',
        },
        {
          tabId: 'members',
          level: 'Miembros y notas de Hoy',
          scope: 'Correo e @menciones',
          summary: 'Gestiona miembros por correo y menciona colegas directamente en notas de Hoy.',
        },
      ],
    },
    agents: {
      eyebrow: 'Capa multi-agente',
      title: 'Potencia nativa. Más allá de ACP.',
      body: 'Conserva cada función nativa en los 10 entornos integrados, además de todo el ecosistema ACP.',
      footnote: 'Usa tus suscripciones, claves API o Magpie local sin sobrecoste.',
      docsLabel: 'Capacidades nativas',
      migrateLabel: 'Desde Claude Code y Codex',
      wall: {
        title: '…y cualquier agente compatible con ACP',
        body: 'Cursor, Gemini CLI, OpenCode, Cline, Goose, Qwen, Copilot y comandos ACP stdio.',
        label: 'Agentes adicionales compatibles con el Agent Client Protocol',
      },
    },
    security: {
      eyebrow: 'Seguridad y E2EE',
      badge: 'E2EE próximamente',
      title: 'Cifrado verificable por matemáticas.',
      body: 'Claves solo en tus dispositivos y registro de permisos firmado.',
      docsLabel: 'Arquitectura E2EE',
      ledgerLabel: 'Registro firmado',
      diagramTitle: 'e2ee://signed-ledger.verify',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: 'Relay',
        relaySub: 'solo cifrado',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: 'REGISTRO DE PERMISOS FIRMADO',
        verified: 'VERIFICADO',
      },
      pillars: [
        {
          title: 'Claves cero conocimiento',
          body: 'Chats, diffs y archivos se cifran solo en tus dispositivos.',
        },
        { title: 'Registro firmado', body: 'Cadena criptográfica contra altas ocultas.' },
        {
          title: 'Passkey y llavero OS',
          body: 'Emparejamiento por código, Passkey y tokens MCP locales.',
        },
      ],
    },
    cta: {
      slogan: 'Tus agentes. En todas partes.',
      lead: 'Escritorio, móvil nativo y hosts remotos en un espacio.',
      allPlatforms: 'Todas las plataformas',
      github: 'Dar estrella en GitHub',
      bookCall: 'Hablar con un fundador',
    },
  },

  fr: {
    skipToContent: 'Aller au contenu',
    labels: {
      macArm: 'Télécharger pour macOS',
      macIntel: 'Mac Intel',
      win: 'Télécharger pour Windows',
      linux: 'Télécharger pour Linux',
      ios: 'Télécharger sur l’App Store',
      android: 'Télécharger l’APK Android',
      browser: 'Ouvrir l’application Web',
    },
    hero: {
      eyebrow: 'Espace de travail pour agents IA',
      prefix: 'Tous vos agents en parallèle.',
      suffix: 'Pilotez de partout.',
      lead: 'Utilisez vos abonnements Claude Code, Codex, Antigravity et plus encore. Sessions en parallèle sur bureau, contrôle mobile natif et relais d’équipe à la demande.',
      otherDownloads: 'Téléchargements',
    },
    stage: {
      productDemo: 'Espace de travail',
      alt: 'Lody sur ordinateur : barre latérale par statut, notes du jour avec mentions et Agent Roles Ingénieur et Relecteur.',
      legend: [
        {
          code: 'A',
          label: 'Sessions parallèles',
          detail: 'Worktrees isolés en local et à distance',
        },
        {
          code: 'B',
          label: 'Notes quotidiennes',
          detail: 'Mentions @session et @collègue face au chat',
        },
        { code: 'C', label: 'Agent Roles', detail: '@Ingénieur et @Relecteur en parallèle' },
      ],
    },
    mobile: {
      eyebrow: 'Mobile natif',
      title: 'iOS et Android natifs, ultra-fluides.',
      body: 'Approuvez sur Dynamic Island, prévisualisez navigateurs et simulateurs distants, le tout en local-first.',
      docsLabel: 'Guide mobile',
      downloadLabel: 'Tous les téléchargements',
      banner: {
        ariaLabel: 'Écrans mobiles natifs',
        pauseLabel: 'Mettre le défilement en pause',
        playLabel: 'Reprendre le défilement',
        slides: [
          {
            id: 'island',
            label: 'Dynamic Island',
            alt: 'Carte étendue Lody dans Dynamic Island avec approbation en un geste Refuser ou Autoriser',
          },
          {
            id: 'activity',
            label: 'Activité en direct',
            alt: 'Activité en direct Lody sur l’écran verrouillé affichant les sessions en attente, en cours et terminées',
          },
          {
            id: 'chats',
            label: 'Discussions',
            alt: 'Liste native des discussions Lody avec sessions actives, en attente et PR liées',
          },
          {
            id: 'chat',
            label: 'Conversation',
            alt: 'Vue de conversation native Lody avec Agent Roles, modifications et aperçus distants',
          },
          {
            id: 'today',
            label: 'Notes du jour',
            alt: 'Notes quotidiennes natives Lody avec tâches et mentions de sessions en direct',
          },
        ],
      },
      qr: {
        iosTab: 'iOS',
        androidTab: 'Android',
        iosHint: 'Scannez pour ouvrir l’App Store',
        androidHint: 'Scannez pour ouvrir Google Play',
        iosQrAlt: 'QR code pour télécharger Lody sur iOS App Store',
        androidQrAlt: 'QR code pour télécharger Lody sur Android',
        appStoreLabel: 'App Store',
        googlePlayLabel: 'Google Play',
      },
      pillars: [
        {
          title: 'Approbation Dynamic Island',
          body: 'Suivez et validez les permissions depuis l’écran verrouillé.',
        },
        {
          title: 'Navigateur distant et simulateurs iOS / Android',
          body: 'Inspectez vos navigateurs de dev et simulateurs mobiles distants depuis votre téléphone.',
        },
        {
          title: 'Conception local-first',
          body: 'Chats, notes et état restent en local pour un lancement instantané et une synchro fluide en ligne.',
        },
      ],
    },
    community: {
      eyebrow: 'Échos de la communauté',
      title: 'Ce que partagent nos utilisateurs.',
      body: 'Retours quotidiens sur X, Discord et GitHub autour des agents.',
      wallAriaLabel: 'Mur défilant des retours de la communauté',
      pauseLabel: 'Pause',
      playLabel: 'Reprendre',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      eyebrow: 'Synchronisation local-first',
      title: 'Synchronisation temps réel local-first sur tous vos appareils.',
      body: 'Reliez autant d’ordinateurs, de téléphones et d’hôtes distants que vous le souhaitez. Travaillez hors ligne sans latence pendant que le moteur gère reconnexion, fusion et chiffrement de bout en bout.',
      docsLabel: 'Architecture de synchro',
      diagram: {
        barTitle: 'Moteur de synchro',
        liveStatus: 'Temps réel',
        engineName: 'LODY SYNC',
        unlimitedBadge: 'Appareils illimités',
        e2eeBadge: 'Chiffrement bout en bout',
        localFirstTag: 'Local-first',
        syncedTag: 'Synchronisé',
        ariaLabel:
          'Schéma du moteur de synchronisation temps réel reliant des appareils illimités avec chiffrement de bout en bout',
        devices: {
          macbook: { name: 'MacBook', meta: '0ms local' },
          studio: { name: 'Mac Studio', meta: 'Hôte continu' },
          iphone: { name: 'iPhone', meta: 'iOS natif' },
          linux: { name: 'Hôte Linux', meta: 'Démon CLI' },
          android: { name: 'Android', meta: 'Compose' },
          cloud: { name: 'Web & Cloud', meta: 'Partout' },
        },
      },
      pillars: [
        {
          title: 'Local-first rapide et fiable',
          body: 'Chaque appareil détient sa copie locale complète et fusionne automatiquement sans conflit au retour du réseau.',
        },
        {
          title: 'Un nombre illimité d’appareils',
          body: 'Connectez portables, serveurs Linux, mobiles et navigateurs : le moteur de synchro coordonne tout.',
        },
        {
          title: 'Chiffrement de bout en bout',
          body: 'Les mises à jour sont chiffrées avant de quitter l’appareil, ne laissant transiter que du texte chiffré.',
        },
      ],
    },
    dailyNotes: {
      eyebrow: 'Notes quotidiennes (Today)',
      title: 'Des notes reliées à vos sessions.',
      body: 'Ouvrez un plan rapide avec ⌘⇧D. Reliez @sessions et @collègues dans un seul flux.',
      docsLabel: 'Flux quotidien',
      pillars: [
        {
          title: 'Mentions directes de @sessions',
          body: 'Citez toute @session en ligne, suivez son statut en direct et ouvrez la conversation en un clic.',
        },
        {
          title: 'Fenêtre instantanée (⌘⇧D)',
          body: 'Capture sans latence sur ordinateur et mobile.',
        },
        {
          title: 'Alignement sans standup',
          body: 'Voyez en direct ce qui avance chez vos collègues.',
        },
      ],
    },
    roles: {
      eyebrow: 'Équipe d’Agents',
      title: 'Pilotez une équipe d’agents par simple @mention.',
      body: 'Mentionnez vos Roles enregistrés dans le chat pour répartir le travail en parallèle et recueillir la synthèse.',
      docsLabel: 'Docs Agent Roles',
      pillars: [
        {
          title: 'Enregistrez chaque profil en @Role',
          body: 'Regroupez modèle, machine, droits et consignes, puis appelez-le comme un collègue.',
        },
        {
          title: 'Sessions parallèles, une seule synthèse',
          body: 'Chaque Role avance dans sa session enfant, relit ses pairs et remonte le bilan ici.',
        },
        {
          title: 'Mémoire, raccourcis et planification',
          body: 'Conservez vos règles par Role et automatisez vos revues récurrentes.',
        },
      ],
    },
    team: {
      eyebrow: 'Travail entre collègues',
      title: 'Invitez vos collègues, passez le relais en direct.',
      body: 'Privé par défaut. Partagez une conversation en cours, activez le partage par machine ou projet et mentionnez vos collègues dans Aujourd’hui.',
      docsLabel: 'Travail d’équipe',
      compareLabel: 'Lien vs Relais en direct',
      tiers: [
        {
          tabId: 'chat',
          level: 'Conversations partagées',
          scope: 'Privé, Lecture, Édition',
          summary:
            'Invitez un collègue à suivre une session ou à reprendre la suite sans captures.',
        },
        {
          tabId: 'resources',
          level: 'Machines et projets',
          scope: 'Privé par défaut',
          summary:
            'Basculez l’interrupteur pour partager un poste ou projet tout en isolant dossiers et clés.',
        },
        {
          tabId: 'members',
          level: 'Membres et notes du jour',
          scope: 'Invitations & @mentions',
          summary:
            'Invitez par e-mail et mentionnez vos collègues directement dans vos notes Aujourd’hui.',
        },
      ],
    },
    agents: {
      eyebrow: 'Couche multi-agents',
      title: 'Puissance native. Au-delà d’ACP.',
      body: 'Préservez chaque fonction native sur les 10 moteurs intégrés, plus tout l’écosystème ACP.',
      footnote: 'Utilisez vos abonnements, clés API ou Magpie local sans surcoût.',
      docsLabel: 'Capacités natives',
      migrateLabel: 'Depuis Claude Code & Codex',
      wall: {
        title: '…plus tout agent compatible ACP',
        body: 'Cursor, Gemini CLI, OpenCode, Cline, Goose, Qwen, Copilot et toute commande ACP stdio.',
        label: 'Autres agents pris en charge via Agent Client Protocol',
      },
    },
    security: {
      eyebrow: 'Sécurité & E2EE',
      badge: 'E2EE bientôt',
      title: 'Chiffrement garanti par les maths.',
      body: 'Clés locales et registre de permissions signé, illisible pour les relais.',
      docsLabel: 'Architecture E2EE',
      ledgerLabel: 'Registre signé',
      diagramTitle: 'e2ee://signed-ledger.verify',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: 'Relais',
        relaySub: 'chiffré seul.',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: 'REGISTRE DE PERMISSIONS SIGNÉ',
        verified: 'VÉRIFIÉ',
      },
      pillars: [
        {
          title: 'Clés zéro-connaissance',
          body: 'Chats, diffs et fichiers chiffrés sur appareil uniquement.',
        },
        {
          title: 'Registre signé',
          body: 'Chaîne cryptographique contre toute injection silencieuse.',
        },
        {
          title: 'Passkey & trousseau OS',
          body: 'Code de vérification, Passkey et tokens MCP locaux.',
        },
      ],
    },
    cta: {
      slogan: 'Vos agents. Partout.',
      lead: 'Ordinateur, mobile natif et hôtes distants dans un seul espace.',
      allPlatforms: 'Toutes les plateformes',
      github: 'Étoiler sur GitHub',
      bookCall: 'Échanger avec un fondateur',
    },
  },

  ru: {
    skipToContent: 'Перейти к содержимому',
    labels: {
      macArm: 'Скачать для macOS',
      macIntel: 'Intel Mac',
      win: 'Скачать для Windows',
      linux: 'Скачать для Linux',
      ios: 'Открыть в App Store',
      android: 'Скачать Android APK',
      browser: 'Открыть веб-приложение',
    },
    hero: {
      eyebrow: 'Рабочее пространство ИИ-агентов',
      prefix: 'Все агенты параллельно.',
      suffix: 'Контроль откуда угодно.',
      lead: 'Используйте подписки Claude Code, Codex, Antigravity и других агентов. Параллельные сессии на десктопе, управление с нативного мобильного и передача команде по клику.',
      otherDownloads: 'Все загрузки',
    },
    stage: {
      productDemo: 'Пространство',
      alt: 'Lody для компьютера: панель статусов, заметки на сегодня с упоминаниями и Agent Roles «Инженер» и «Ревьюер».',
      legend: [
        {
          code: 'A',
          label: 'Параллельные сессии',
          detail: 'Изолированные worktree на любых хостах',
        },
        {
          code: 'B',
          label: 'Ежедневные заметки',
          detail: 'Живые @сессии и @коллеги рядом с чатом',
        },
        { code: 'C', label: 'Agent Roles', detail: '@Инженер и @Ревьюер работают вместе' },
      ],
    },
    mobile: {
      eyebrow: 'Нативный мобильный',
      title: 'Плавные нативные iOS и Android.',
      body: 'Подтверждайте действия в Dynamic Island, смотрите удалённый браузер и симуляторы в local-first режиме.',
      docsLabel: 'Мобильный гид',
      downloadLabel: 'Все загрузки',
      banner: {
        ariaLabel: 'Экраны нативного мобильного приложения',
        pauseLabel: 'Приостановить прокрутку',
        playLabel: 'Возобновить прокрутку',
        slides: [
          {
            id: 'island',
            label: 'Dynamic Island',
            alt: 'Развёрнутая карточка Lody в Dynamic Island с кнопками Запретить и Разрешить в одно касание',
          },
          {
            id: 'activity',
            label: 'Эфир активности',
            alt: 'Живая активность Lody на экране блокировки со статусами доступа, выполнения и готовых сессий',
          },
          {
            id: 'chats',
            label: 'Список чатов',
            alt: 'Нативный список диалогов Lody с активными, ожидающими и связанными с PR сессиями',
          },
          {
            id: 'chat',
            label: 'Диалог',
            alt: 'Нативный экран диалога Lody с Agent Roles, правками файлов и удалённым превью',
          },
          {
            id: 'today',
            label: 'Заметки дня',
            alt: 'Нативный экран ежедневных заметок Lody с задачами и живыми упоминаниями сессий',
          },
        ],
      },
      qr: {
        iosTab: 'iOS',
        androidTab: 'Android',
        iosHint: 'Сканируйте для App Store',
        androidHint: 'Сканируйте для Google Play',
        iosQrAlt: 'QR-код для загрузки Lody в iOS App Store',
        androidQrAlt: 'QR-код для загрузки Lody на Android',
        appStoreLabel: 'App Store',
        googlePlayLabel: 'Google Play',
      },
      pillars: [
        {
          title: 'Одобрение в Dynamic Island',
          body: 'Прогресс и разрешения прямо с экрана блокировки.',
        },
        {
          title: 'Удалённый браузер и симуляторы iOS / Android',
          body: 'Смотрите удалённые браузеры разработки и мобильные симуляторы прямо со смартфона.',
        },
        {
          title: 'Подход local-first',
          body: 'Чаты, заметки и состояние хранятся локально для мгновенного открытия и автосинхронизации.',
        },
      ],
    },
    community: {
      eyebrow: 'Отзывы сообщества',
      title: 'Что пишут разработчики в X и Discord.',
      body: 'Реальные сценарии параллельной работы, мобильных одобрений и мультиагентов.',
      wallAriaLabel: 'Лента отзывов сообщества',
      pauseLabel: 'Пауза',
      playLabel: 'Продолжить',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      eyebrow: 'Синхронизация в реальном времени',
      title: 'Local-first синхронизация для неограниченного числа устройств.',
      body: 'Подключайте сколько угодно ноутбуков, смартфонов и удалённых хостов. Работайте офлайн без задержек, а движок сам позаботится о переподключении, слиянии и сквозном шифровании.',
      docsLabel: 'Архитектура синхронизации',
      diagram: {
        barTitle: 'Движок синхронизации',
        liveStatus: 'В реальном времени',
        engineName: 'LODY SYNC',
        unlimitedBadge: 'Сколько угодно устройств',
        e2eeBadge: 'Сквозное шифрование',
        localFirstTag: 'Local-first',
        syncedTag: 'Синхронизировано',
        ariaLabel:
          'Схема движка синхронизации в реальном времени, объединяющего неограниченное число устройств со сквозным шифрованием',
        devices: {
          macbook: { name: 'MacBook', meta: '0 мс локально' },
          studio: { name: 'Mac Studio', meta: 'Хост 24/7' },
          iphone: { name: 'iPhone', meta: 'Нативный iOS' },
          linux: { name: 'Linux-хост', meta: 'Демон CLI' },
          android: { name: 'Android', meta: 'Compose' },
          cloud: { name: 'Веб и облако', meta: 'Отовсюду' },
        },
      },
      pillars: [
        {
          title: 'Local-first скорость и надёжность',
          body: 'Каждое устройство хранит локальную копию и мгновенно сливает правки без конфликтов после обрыва сети.',
        },
        {
          title: 'Практически бесконечное число устройств',
          body: 'Добавляйте рабочие станции, серверы Linux, телефоны и браузеры, а движок берёт всю синхронизацию на себя.',
        },
        {
          title: 'Поддержка сквозного шифрования',
          body: 'Обновления шифруются ещё на устройстве, а релей пересылает только шифротекст на высокой скорости.',
        },
      ],
    },
    dailyNotes: {
      eyebrow: 'Ежедневные заметки (Today)',
      title: 'Заметки, связанные с диалогами.',
      body: 'Откройте быстрый аутлайнер по ⌘⇧D. Связывайте @сессии и @коллег в одном потоке.',
      docsLabel: 'Ежедневный поток',
      pillars: [
        {
          title: 'Упоминания @сессий и статусы',
          body: 'Вставляйте @сессии прямо в заметки, следите за статусом и переходите в диалог в один клик.',
        },
        { title: 'Мгновенное окно (⌘⇧D)', body: 'Запись без задержек на десктопе и телефоне.' },
        {
          title: 'Прозрачность без созвонов',
          body: 'Смотрите поток Today коллег в реальном времени.',
        },
      ],
    },
    roles: {
      eyebrow: 'Команда агентов',
      title: 'Работайте с командой агентов через @упоминания.',
      body: 'Упомяните сохранённые роли в чате, чтобы разбить задачу на параллельные сессии и собрать итог.',
      docsLabel: 'Документация ролей',
      pillars: [
        {
          title: 'Сохраните любую связку как @Role',
          body: 'Объедините модель, машину, права и инструкции и зовите роль как коллегу.',
        },
        {
          title: 'Параллельные сессии и общий итог',
          body: 'Каждая роль работает в отдельной сессии, сверяет коллег и возвращает сводку сюда.',
        },
        {
          title: 'Память, шорткаты и расписание',
          body: 'Храните стандарты в памяти роли и запускайте регулярные проверки автоматически.',
        },
      ],
    },
    team: {
      eyebrow: 'Работа с коллегами',
      title: 'Пригласите коллег и передавайте работу вживую.',
      body: 'По умолчанию всё приватно. Открывайте живые диалоги, включайте доступ к машинам и проектам тумблером и @упоминайте коллег в заметках дня.',
      docsLabel: 'Работа в команде',
      compareLabel: 'Ссылка vs Живая передача',
      tiers: [
        {
          tabId: 'chat',
          level: 'Совместные диалоги',
          scope: 'Приватно, Чтение, Правка',
          summary: 'Приглашайте коллег следить за сессией или продолжать её вместе без скриншотов.',
        },
        {
          tabId: 'resources',
          level: 'Машины и проекты по тумблеру',
          scope: 'Приватно по умолчанию',
          summary:
            'Включайте общий доступ к хосту или проекту, оставляя личные папки и ключи закрытыми.',
        },
        {
          tabId: 'members',
          level: 'Участники и заметки дня',
          scope: 'Почта и @упоминания',
          summary: 'Управляйте участниками по почте и упоминайте коллег прямо в заметках дня.',
        },
      ],
    },
    agents: {
      eyebrow: 'Слой мультиагентов',
      title: 'Полная нативность. Шире ACP.',
      body: 'Все фирменные режимы 10 встроенных сред плюс открытая экосистема ACP.',
      footnote: 'Свои подписки, API-ключи или локальный Magpie без наценок.',
      docsLabel: 'Нативные возможности',
      migrateLabel: 'С Claude Code и Codex',
      wall: {
        title: '…и любой агент с поддержкой ACP',
        body: 'Cursor, Gemini CLI, OpenCode, Cline, Goose, Qwen, Copilot и свои stdio-команды ACP.',
        label: 'Дополнительные агенты с поддержкой Agent Client Protocol',
      },
    },
    security: {
      eyebrow: 'Безопасность и E2EE',
      badge: 'E2EE скоро',
      title: 'Сквозное шифрование по математике.',
      body: 'Ключи на устройствах и подписанный реестр: релеи видят лишь шифротекст.',
      docsLabel: 'Архитектура E2EE',
      ledgerLabel: 'Подписанный реестр',
      diagramTitle: 'e2ee://signed-ledger.verify',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: 'Релей',
        relaySub: 'шифротекст',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: 'ПОДПИСАННЫЙ РЕЕСТР ПРАВ',
        verified: 'ПОДТВЕРЖДЁН',
      },
      pillars: [
        { title: 'Ключи только на устройствах', body: 'Чаты, diff и файлы шифруются локально.' },
        { title: 'Подписанный реестр', body: 'Цепочка подписей блокирует скрытое добавление.' },
        { title: 'Passkey и связка ключей', body: 'Коды сверки, Passkey и локальные токены MCP.' },
      ],
    },
    cta: {
      slogan: 'Ваши агенты. Везде.',
      lead: 'Десктоп, нативный мобильный и удалённые хосты вместе.',
      allPlatforms: 'Все платформы',
      github: 'Поставить Star на GitHub',
      bookCall: 'Созвониться с основателем',
    },
  },
};

export const LANDING_COPY: Record<SiteLocale, LandingCopy> = {
  en: buildLandingCopy('en', RAW_COPY.en),
  zh: buildLandingCopy('zh', RAW_COPY.zh),
  'zh-hant': buildLandingCopy('zh-hant', RAW_COPY['zh-hant']),
  ja: buildLandingCopy('ja', RAW_COPY.ja),
  ko: buildLandingCopy('ko', RAW_COPY.ko),
  es: buildLandingCopy('es', RAW_COPY.es),
  fr: buildLandingCopy('fr', RAW_COPY.fr),
  ru: buildLandingCopy('ru', RAW_COPY.ru),
};
