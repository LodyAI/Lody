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

export type LandingCopy = {
  skipToContent: string;
  hero: {
    prefix: string;
    suffix: string;
    secondary: string;
    secondaryHref: string;
    secondaryExternal?: boolean;
    labels: LandingCtaCopy['labels'];
    otherDownloads: string;
    otherDownloadsHref: string;
  };
  stage: {
    alt: string;
    /** One label per camera stop of the hero stage, left to right across the screenshot. */
    legend: readonly [string, string, string];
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
    prefix: string;
    suffix: string;
    otherDownloads: string;
  };
  stage: LandingCopy['stage'];
  mobile: {
    title: string;
    docsLabel: string;
    downloadLabel: string;
    banner: { ariaLabel: string; slides: MobileSectionCopy['slides'] };
    qr: MobileSectionCopy['qr'];
  };
  community: CommunitySectionCopy;
  remote: {
    title: string;
    docsLabel: string;
    diagram: RemoteSectionCopy['diagram'];
  };
  dailyNotes: {
    title: string;
    docsLabel: string;
  };
  roles: {
    title: string;
    docsLabel: string;
  };
  team: {
    title: string;
    docsLabel: string;
  };
  agents: {
    title: string;
    docsLabel: string;
    wall: AgentsSectionCopy['wall'];
  };
  security: {
    title: string;
    docsLabel: string;
    diagramLabels: SecuritySectionCopy['diagramLabels'];
  };
  cta: {
    slogan: string;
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
      prefix: s.hero.prefix,
      suffix: s.hero.suffix,
      secondary: 'GitHub',
      secondaryHref: GITHUB_REPO_URL,
      secondaryExternal: true,
      otherDownloads: s.hero.otherDownloads,
      otherDownloadsHref: downloadHref,
      labels: s.labels,
    },
    stage: s.stage,
    mobile: {
      title: s.mobile.title,
      docsLink: { href: doc('mobile'), label: s.mobile.docsLabel },
      downloadLink: { href: downloadHref, label: s.mobile.downloadLabel },
      slidesLabel: s.mobile.banner.ariaLabel,
      slides: s.mobile.banner.slides,
      qr: s.mobile.qr,
    },
    community: s.community,
    remote: {
      title: s.remote.title,
      docsLink: { href: doc('cli'), label: s.remote.docsLabel },
      diagram: s.remote.diagram,
      cliCommand: 'npx lody daemon start',
    },
    dailyNotes: {
      title: s.dailyNotes.title,
      docsLink: { href: doc('workflow'), label: s.dailyNotes.docsLabel },
    },
    roles: {
      title: s.roles.title,
      docsLink: { href: doc('agent-roles'), label: s.roles.docsLabel },
    },
    team: {
      title: s.team.title,
      docsLink: { href: doc('team'), label: s.team.docsLabel },
    },
    agents: {
      title: s.agents.title,
      docsLink: { href: doc('claude-codex-capabilities'), label: s.agents.docsLabel },
      wall: s.agents.wall,
    },
    security: {
      title: s.security.title,
      docsLink: { href: doc('encrypted-workspaces'), label: s.security.docsLabel },
      diagramLabels: s.security.diagramLabels,
    },
    cta: {
      slogan: s.cta.slogan,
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
      prefix: 'Run every AI agent.',
      suffix: 'Steer from anywhere.',
      otherDownloads: 'All downloads',
    },
    stage: {
      alt: 'Lody desktop: Status sidebar with parent and child sessions, Today daily notes with mentions, and Engineer and Reviewer Agent Roles.',
      legend: ['Parallel sessions', 'Daily Notes', 'Agent Roles'],
    },
    mobile: {
      title: 'Silky native iOS and Android.',
      docsLabel: 'Mobile guide',
      downloadLabel: 'All downloads',
      banner: {
        ariaLabel: 'Native mobile app screens',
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
    },
    community: {
      title: 'Loved by builders shipping with agents.',
      wallAriaLabel: 'Scrolling wall of community feedback',
      pauseLabel: 'Pause',
      playLabel: 'Resume',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      title: 'Local-first sync across unlimited devices.',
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
    },
    dailyNotes: {
      title: 'Daily notes linked to live sessions.',
      docsLabel: 'Daily workflow',
    },
    roles: {
      title: 'Work with an agent team using @mentions.',
      docsLabel: 'Agent Roles docs',
    },
    team: {
      title: 'Invite teammates, hand off live.',
      docsLabel: 'Team collaboration',
    },
    agents: {
      title: 'Full native power. Beyond ACP.',
      docsLabel: 'Native capability matrix',
      wall: {
        title: '…plus every agent that speaks ACP',
        label: 'Additional agents supported through the Agent Client Protocol',
      },
    },
    security: {
      title: 'End-to-end encrypted by math.',
      docsLabel: 'E2EE architecture',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: 'Sync Relay',
        relaySub: 'ciphertext only',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: 'Tamper-evident signed ledger',
        verified: 'LEDGER VERIFIED',
      },
    },
    cta: {
      slogan: 'Your agents. Everywhere.',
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
      prefix: '并行驾驭所有 Agent',
      suffix: '随时随地掌控',
      otherDownloads: '全部下载',
    },
    stage: {
      alt: 'Lody 桌面端：状态视图侧边栏里的父对话和子对话，带成员和对话提及的每日笔记，以及把任务交给工程师和审查员两个 Agent Role 的对话。',
      legend: ['多开会话流', '每日笔记', 'Agent Role'],
    },
    mobile: {
      title: '原生双端，极致丝滑。',
      docsLabel: '移动端指南',
      downloadLabel: '全部下载',
      banner: {
        ariaLabel: '原生移动端界面展示',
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
    },
    community: {
      title: '来自 X 与社区的真实声音。',
      wallAriaLabel: '社区用户评价滚动墙',
      pauseLabel: '暂停',
      playLabel: '继续',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      title: '本地优先，无限设备实时同步。',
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
    },
    dailyNotes: {
      title: '与对话实时联动的每日笔记。',
      docsLabel: '每日工作流',
    },
    roles: {
      title: '像叫队友一样，@\u00A0Agent 团队协作。',
      docsLabel: 'Agent 角色文档',
    },
    team: {
      title: '邀请同事加入，一起实时接力。',
      docsLabel: '多人协作文档',
    },
    agents: {
      title: '满血原生能力，不止于 ACP。',
      docsLabel: '原生能力矩阵',
      wall: {
        title: '……同时兼容全部开放 ACP 生态',
        label: '通过 Agent Client Protocol 接入的其他开放 ACP Agent',
      },
    },
    security: {
      title: '端到端加密，由密码学保障。',
      docsLabel: '端到端加密架构',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: '同步中继',
        relaySub: '全程密文',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: '防篡改签名权限账本',
        verified: '账本校验通过',
      },
    },
    cta: {
      slogan: '你的 Agents，处处在线。',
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
      prefix: '並行駕馭所有 Agent',
      suffix: '隨時隨地掌控',
      otherDownloads: '全部下載',
    },
    stage: {
      alt: 'Lody 桌面端：狀態檢視側邊欄裡的父對話和子對話，帶成員和對話提及的每日筆記，以及把任務交給工程師和審查員兩個 Agent Role 的對話。',
      legend: ['並行工作階段', '每日筆記', 'Agent Role'],
    },
    mobile: {
      title: '原生雙端，極致流暢。',
      docsLabel: '行動端指南',
      downloadLabel: '全部下載',
      banner: {
        ariaLabel: '原生行動端介面展示',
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
    },
    community: {
      title: '來自 X 與社群的真實聲音。',
      wallAriaLabel: '社群用戶評價滾動牆',
      pauseLabel: '暫停',
      playLabel: '繼續',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      title: '本機優先，無限裝置即時同步。',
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
    },
    dailyNotes: {
      title: '與對話即時聯動的每日筆記。',
      docsLabel: '每日工作流',
    },
    roles: {
      title: '像叫隊友一樣，@\u00A0Agent 團隊協作。',
      docsLabel: 'Agent 角色文件',
    },
    team: {
      title: '邀請同事加入，一起即時接力。',
      docsLabel: '多人協作文件',
    },
    agents: {
      title: '滿血原生能力，不止於 ACP。',
      docsLabel: '原生能力矩陣',
      wall: {
        title: '……並相容全部開放 ACP 生態',
        label: '透過 Agent Client Protocol 接入的其他開放 ACP Agent',
      },
    },
    security: {
      title: '端對端加密，以密碼學驗證。',
      docsLabel: '端對端加密架構',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: '同步中繼',
        relaySub: '全程密文',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: '防竄改簽章權限帳本',
        verified: '帳本驗證通過',
      },
    },
    cta: {
      slogan: '你的 Agents，處處同步。',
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
      prefix: 'すべての Agent を並列に。',
      suffix: 'どこからでも自在に操る。',
      otherDownloads: '全ダウンロード',
    },
    stage: {
      alt: 'Lody デスクトップ：親会話と子会話が並ぶステータス表示のサイドバー、メンバーと会話をメンションした今日のノート、エンジニアとレビュアーの Agent Role に作業を任せる会話。',
      legend: ['並列セッション', 'デイリーノート', 'Agent Role'],
    },
    mobile: {
      title: '滑らかなネイティブ iOS / Android。',
      docsLabel: 'モバイルガイド',
      downloadLabel: 'すべてのダウンロード',
      banner: {
        ariaLabel: 'ネイティブモバイル画面一覧',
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
    },
    community: {
      title: 'X やコミュニティで届くリアルな声。',
      wallAriaLabel: 'コミュニティからの評価ウォール',
      pauseLabel: '一時停止',
      playLabel: '再開',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      title: 'ローカルファーストで、無限の端末をリアルタイム同期。',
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
    },
    dailyNotes: {
      title: '会話とつながるデイリーノート。',
      docsLabel: '日々のワークフロー',
    },
    roles: {
      title: '仲間を呼ぶように、@ メンションで Agent チームを動かす。',
      docsLabel: 'Agent ロール設定',
    },
    team: {
      title: '同僚を招待して、そのまま引き継ぐ。',
      docsLabel: 'メンバー協業ガイド',
    },
    agents: {
      title: 'ACP を超えるフルネイティブ統合。',
      docsLabel: 'ネイティブ機能一覧',
      wall: {
        title: '……さらにオープン ACP 対応 Agent すべてに対応',
        label: 'Agent Client Protocol 経由で接続するその他のオープン ACP エージェント',
      },
    },
    security: {
      title: '暗号で検証するエンドツーエンド保護。',
      docsLabel: 'E2EE アーキテクチャ',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: '同期リレー',
        relaySub: '暗号文のみ',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: '改ざん検知付き署名台帳',
        verified: '台帳検証済み',
      },
    },
    cta: {
      slogan: 'あなたの Agents を、どこでも。',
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
      prefix: '모든 에이전트를 병렬로.',
      suffix: '어디서나 즉시 제어.',
      otherDownloads: '전체 다운로드',
    },
    stage: {
      alt: 'Lody 데스크톱: 상위 대화와 하위 대화가 보이는 상태 보기 사이드바, 팀원과 대화를 멘션한 오늘 노트, 엔지니어와 리뷰어 Agent Role에게 작업을 맡기는 대화.',
      legend: ['병렬 세션', '데일리 노트', 'Agent Role'],
    },
    mobile: {
      title: '매끄러운 네이티브 iOS 및 Android.',
      docsLabel: '모바일 가이드',
      downloadLabel: '전체 다운로드',
      banner: {
        ariaLabel: '네이티브 모바일 앱 화면',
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
    },
    community: {
      title: 'X와 커뮤니티에서 전하는 생생한 후기.',
      wallAriaLabel: '커뮤니티 후기 스크롤 월',
      pauseLabel: '일시정지',
      playLabel: '재개',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      title: '로컬 퍼스트로 무제한 기기를 실시간 동기화.',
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
    },
    dailyNotes: {
      title: '대화와 실시간 연결되는 데일리 노트.',
      docsLabel: '데일리 워크플로',
    },
    roles: {
      title: '동료를 부르듯 @ 멘션으로 Agent 팀과 협업하세요.',
      docsLabel: 'Agent 역할 문서',
    },
    team: {
      title: '동료를 초대해 실시간으로 이어서 작업하세요.',
      docsLabel: '팀 협업 안내',
    },
    agents: {
      title: 'ACP를 넘어선 풀 네이티브.',
      docsLabel: '네이티브 기능표',
      wall: {
        title: '……여기에 오픈 ACP 생태계 에이전트까지',
        label: 'Agent Client Protocol을 통해 연결하는 추가 오픈 ACP 에이전트',
      },
    },
    security: {
      title: '암호학으로 검증하는 종단간 암호화.',
      docsLabel: 'E2EE 아키텍처',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: '동기화 릴레이',
        relaySub: '암호문만 전달',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: '위변조 방지 서명 원장',
        verified: '원장 검증 완료',
      },
    },
    cta: {
      slogan: '당신의 에이전트, 어디서나.',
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
      prefix: 'Todos tus agentes en paralelo.',
      suffix: 'Control desde cualquier lugar.',
      otherDownloads: 'Todas las descargas',
    },
    stage: {
      alt: 'Lody para escritorio: barra lateral de estado, notas de Hoy con menciones y Agent Roles Ingeniero y Revisor.',
      legend: ['Sesiones paralelas', 'Notas diarias', 'Agent Roles'],
    },
    mobile: {
      title: 'iOS y Android nativos y fluidos.',
      docsLabel: 'Guía móvil',
      downloadLabel: 'Todas las descargas',
      banner: {
        ariaLabel: 'Pantallas nativas móviles',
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
    },
    community: {
      title: 'Lo que comparten en X y Discord.',
      wallAriaLabel: 'Muro interactivo de opiniones de la comunidad',
      pauseLabel: 'Pausar',
      playLabel: 'Reanudar',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      title: 'Sincronización local-first en tiempo real para todos tus dispositivos.',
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
    },
    dailyNotes: {
      title: 'Notas diarias ligadas a tus sesiones.',
      docsLabel: 'Flujo diario',
    },
    roles: {
      title: 'Colabora con un equipo de agents usando @menciones.',
      docsLabel: 'Docs de Agent Roles',
    },
    team: {
      title: 'Invita a tus colegas y pasad el relevo en vivo.',
      docsLabel: 'Colaboración en equipo',
    },
    agents: {
      title: 'Potencia nativa. Más allá de ACP.',
      docsLabel: 'Capacidades nativas',
      wall: {
        title: '…y cualquier agente compatible con ACP',
        label: 'Agentes adicionales compatibles con el Agent Client Protocol',
      },
    },
    security: {
      title: 'Cifrado verificable por matemáticas.',
      docsLabel: 'Arquitectura E2EE',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: 'Relay',
        relaySub: 'solo cifrado',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: 'REGISTRO DE PERMISOS FIRMADO',
        verified: 'VERIFICADO',
      },
    },
    cta: {
      slogan: 'Tus agentes. En todas partes.',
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
      prefix: 'Tous vos agents en parallèle.',
      suffix: 'Pilotez de partout.',
      otherDownloads: 'Téléchargements',
    },
    stage: {
      alt: 'Lody sur ordinateur : barre latérale par statut, notes du jour avec mentions et Agent Roles Ingénieur et Relecteur.',
      legend: ['Sessions parallèles', 'Notes quotidiennes', 'Agent Roles'],
    },
    mobile: {
      title: 'iOS et Android natifs, ultra-fluides.',
      docsLabel: 'Guide mobile',
      downloadLabel: 'Tous les téléchargements',
      banner: {
        ariaLabel: 'Écrans mobiles natifs',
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
    },
    community: {
      title: 'Ce que partagent nos utilisateurs.',
      wallAriaLabel: 'Mur défilant des retours de la communauté',
      pauseLabel: 'Pause',
      playLabel: 'Reprendre',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      title: 'Synchronisation temps réel local-first sur tous vos appareils.',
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
    },
    dailyNotes: {
      title: 'Des notes reliées à vos sessions.',
      docsLabel: 'Flux quotidien',
    },
    roles: {
      title: 'Pilotez une équipe d’agents par simple @mention.',
      docsLabel: 'Docs Agent Roles',
    },
    team: {
      title: 'Invitez vos collègues, passez le relais en direct.',
      docsLabel: 'Travail d’équipe',
    },
    agents: {
      title: 'Puissance native. Au-delà d’ACP.',
      docsLabel: 'Capacités natives',
      wall: {
        title: '…plus tout agent compatible ACP',
        label: 'Autres agents pris en charge via Agent Client Protocol',
      },
    },
    security: {
      title: 'Chiffrement garanti par les maths.',
      docsLabel: 'Architecture E2EE',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: 'Relais',
        relaySub: 'chiffré seul.',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: 'REGISTRE DE PERMISSIONS SIGNÉ',
        verified: 'VÉRIFIÉ',
      },
    },
    cta: {
      slogan: 'Vos agents. Partout.',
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
      prefix: 'Все агенты параллельно.',
      suffix: 'Контроль откуда угодно.',
      otherDownloads: 'Все загрузки',
    },
    stage: {
      alt: 'Lody для компьютера: панель статусов, заметки на сегодня с упоминаниями и Agent Roles «Инженер» и «Ревьюер».',
      legend: ['Параллельные сессии', 'Ежедневные заметки', 'Agent Roles'],
    },
    mobile: {
      title: 'Плавные нативные iOS и Android.',
      docsLabel: 'Мобильный гид',
      downloadLabel: 'Все загрузки',
      banner: {
        ariaLabel: 'Экраны нативного мобильного приложения',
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
    },
    community: {
      title: 'Что пишут разработчики в X и Discord.',
      wallAriaLabel: 'Лента отзывов сообщества',
      pauseLabel: 'Пауза',
      playLabel: 'Продолжить',
      followXLabel: '@lody_ai',
      joinDiscordLabel: 'Discord',
    },
    remote: {
      title: 'Local-first синхронизация для неограниченного числа устройств.',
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
    },
    dailyNotes: {
      title: 'Заметки, связанные с диалогами.',
      docsLabel: 'Ежедневный поток',
    },
    roles: {
      title: 'Работайте с командой агентов через @упоминания.',
      docsLabel: 'Документация ролей',
    },
    team: {
      title: 'Пригласите коллег и передавайте работу вживую.',
      docsLabel: 'Работа в команде',
    },
    agents: {
      title: 'Полная нативность. Шире ACP.',
      docsLabel: 'Нативные возможности',
      wall: {
        title: '…и любой агент с поддержкой ACP',
        label: 'Дополнительные агенты с поддержкой Agent Client Protocol',
      },
    },
    security: {
      title: 'Сквозное шифрование по математике.',
      docsLabel: 'Архитектура E2EE',
      diagramLabels: {
        deviceA: 'Mac Studio',
        relay: 'Релей',
        relaySub: 'шифротекст',
        deviceB: 'iPhone 16 Pro',
        ledgerTitle: 'ПОДПИСАННЫЙ РЕЕСТР ПРАВ',
        verified: 'ПОДТВЕРЖДЁН',
      },
    },
    cta: {
      slogan: 'Ваши агенты. Везде.',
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
