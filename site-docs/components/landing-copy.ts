import type { SiteLocale } from '@site/src/site-pages/shared';
import type { PlatformDownloadLabels } from './landing-platform-download';

export type FeatureCopy = {
  title: string;
  body: string;
  link: string;
  example?: string;
};

export type LandingCopy = {
  skipToContent: string;
  title: [string, string];
  lead: string | string[];
  acp: string;
  workspace: string;
  agents: string;
  devices: FeatureCopy & { alt: string };
  delegation: FeatureCopy & {
    related: string;
    task: string;
    plan: string;
    testing: string;
    summary: string;
    settled: string;
    regression: string;
    secondsSuffix: string;
    skip: string;
    replay: string;
  };
  github: string;
  community: string;
  mobileApp: { title: string; body: string; alt: string };
  workflow: {
    title: string;
    previous: string;
    next: string;
    inspect: string;
    dismiss: string;
    worktrees: [string, string];
    roles: [string, string];
    checks: [string, string];
    genui: [string, string];
    automation: [string, string];
    preview: [string, string];
    mobile: [string, string];
    split: [string, string];
    progress: [string, string];
    schedule: [string, string];
    today: [string, string];
    mcp: [string, string];
    repositories: [string, string];
    switching: [string, string];
    usage: [string, string];
  };
  pricing: string;
  copyCommand: string;
  copied: string;
  close: string;
  download: string;
  otherPlatforms: string;
  labels: PlatformDownloadLabels;
};

export const LANDING_COPY: Record<SiteLocale, LandingCopy> = {
  en: {
    skipToContent: 'Skip to content',
    title: ['One workspace', 'for all your coding agents'],
    lead: 'Keep using your existing Codex, Claude\u00a0Code or Antigravity subscription.\nWork across your devices and share live sessions with your team.',
    acp: 'ACP agents',
    workspace: 'Adjust the homepage ripples and light rays in a Lody conversation.',
    agents: 'Bring your own subscription or API key',
    devices: {
      alt: 'Four connected machines with CPU, memory and free disk space. Mac mini is selected at 6% CPU',
      title: 'Connect all your devices',
      body: 'Add a laptop or a shared server with one command',
      link: 'End-to-end encrypted workspaces',
    },
    delegation: {
      title: 'Let one agent coordinate the rest',
      body: 'With Lody MCP, one agent can delegate across machines, summarize results in the parent chat and settle or archive the sub-conversations',
      related: 'Related sessions',
      task: 'App launch time',
      plan: 'I’ll start one sub-conversation per machine',
      testing: 'Timing app launch…',
      summary: 'Launch time quadrupled on Windows',
      settled: '3 sub-conversations settled',
      regression: '1 regression',
      secondsSuffix: 's',
      skip: 'Skip to the report',
      replay: 'Replay the launch test',
      example:
        '“Before we ship, compare app launch times with the last release on Windows, macOS and Linux”',
      link: 'See how agents collaborate',
    },
    github: 'View on GitHub',
    community: 'From the community',
    mobileApp: {
      title: 'Pick up on your phone',
      body: 'Pair the desktop and mobile apps for the simplest, most reliable way to switch devices. Your computer keeps working while you review changes, approve requests or reply on your phone.',
      alt: 'Rerunning a Windows startup test from the Lody iOS app',
    },
    workflow: {
      title: 'More features',
      previous: 'Previous features',
      next: 'Next features',
      inspect: 'Enlarge screenshot',
      dismiss: 'Close preview',
      worktrees: ['Parallel worktrees', 'Isolate tasks or share a worktree for review'],
      roles: [
        'Mention any custom agent',
        'Ask @reviewer to check code against your team’s guidelines',
      ],
      checks: ['Git checks', 'Have an agent fix failing CI checks'],
      genui: [
        'GenUI',
        'Adjust daily requests in chat and see how caching changes your monthly API bill',
      ],
      automation: [
        'Lody Automation',
        'Let an agent fix failing checks and resolve merge conflicts',
      ],
      preview: [
        'Lody Preview',
        'Open a site running on a remote machine and point out changes to your agent right on the page',
      ],
      mobile: ['Remote mobile simulator', 'Try the app in a simulator beside the chat'],
      split: [
        'iPad support',
        'Browse chats in the sidebar while following the active conversation on your iPad',
      ],
      progress: [
        'Live progress alerts on mobile',
        'Follow agent progress in the Dynamic Island on iPhone or in Android notifications',
      ],
      schedule: ['Schedule reviews', 'Have an agent review commits every morning'],
      today: ['Turn notes into tasks', 'Send a checklist item from Today to an agent'],
      mcp: ['Connect your tools', 'Link Linear and Sentry through MCP'],
      repositories: ['GitHub and GitLab', 'Work across repositories in one session'],
      switching: ['Try another agent', 'Switch mid-chat or fork from an earlier turn'],
      usage: [
        'Track team usage',
        'See total tokens and estimated cost in USD for the selected period',
      ],
    },
    pricing: 'Compare plans',
    copyCommand: 'Copy command',
    copied: 'Command copied',
    close: 'Get started for free',
    download: 'Download',
    otherPlatforms: 'Other platforms',
    labels: {
      macArm: 'Download for macOS',
      macIntel: 'Intel Mac',
      win: 'Download for Windows',
      linux: 'Download for Linux',
      ios: 'App Store',
      android: 'Android APK',
    },
  },
  zh: {
    skipToContent: '跳到正文',
    title: ['一个工作区', '连接你的所有 Coding Agent'],
    lead: [
      '继续使用你已有的 Codex、',
      'Claude\u00a0Code 或 Antigravity 订阅',
      '在不同设备间无缝切换，',
      '随时与队友共享会话、接力开发',
    ],
    acp: 'ACP Agent',
    workspace: '在 Lody 对话里调整首页的波纹速度和光束',
    agents: '沿用你的订阅或 API Key',
    devices: {
      alt: '四台已连接机器的 CPU、内存使用率和剩余磁盘空间，已选择 CPU 使用率为 6% 的 Mac mini',
      title: '轻松连接你的所有设备',
      body: '一条命令就能接入自己的电脑或团队的服务器',
      link: '端到端加密工作区',
    },
    delegation: {
      title: '让 Agent 跨设备协作',
      body: '主 Agent 用 Lody MCP 跨设备分派任务，在父对话汇总结果，再将子对话标为完成或归档',
      related: '关联对话',
      task: '应用启动耗时',
      plan: '我会在每台机器上开一个子对话，分别测试',
      testing: '正在测量启动耗时…',
      summary: 'Windows 上启动耗时变为原来的 4 倍',
      settled: '已将 3 个子对话标为完成',
      regression: '1 项异常',
      secondsSuffix: '秒',
      skip: '直接查看报告',
      replay: '重播启动测试',
      example: '「发版前，帮我对比新旧版本在 Windows、macOS 和 Linux 上的启动耗时」',
      link: '了解 Agent 如何协作',
    },
    github: '在 GitHub 查看源码',
    community: '社区评价',
    mobileApp: {
      title: '在手机上接着做',
      body: '桌面端搭配手机 App，跨设备接手最方便、最稳定。任务在电脑上继续跑，你可以在手机上看改动、批权限、回消息。',
      alt: '在 Lody iOS 客户端让 Agent 重新测试 Windows 启动耗时',
    },
    workflow: {
      title: '更多功能',
      previous: '上一组功能',
      next: '下一组功能',
      inspect: '放大截图',
      dismiss: '关闭预览',
      worktrees: ['并行开发', '每个任务独享工作树，审查时可共享'],
      roles: ['@ 任意自定义 Agent', '比如让 @reviewer 按团队规范审查代码'],
      checks: ['Git 检查', 'CI 检查失败时，让 Agent 修复'],
      genui: ['GenUI', '在对话里调整请求量，看看开启缓存能省多少 API 费用'],
      automation: ['Lody Automation', '让 Agent 自动修复失败的 CI 检查，解决合并冲突'],
      preview: ['Lody Preview', '在会话里预览远端开发机上的网页，点选元素，把修改意见发给 Agent'],
      mobile: ['远程移动端模拟器', '在对话旁操作 iOS 或 Android 模拟器'],
      split: ['iPad 适配', '在 iPad 上，左侧切换会话，右侧查看进展、回复消息'],
      progress: [
        '移动端实时进度通知',
        '从 iPhone 灵动岛或 Android 通知栏就能看到哪些任务还在跑，哪些已经完成',
      ],
      schedule: ['定时审查', '让 Agent 每天早上检查新提交'],
      today: ['把笔记变成任务', '从每日笔记里选一条待办交给 Agent'],
      mcp: ['接入常用工具', '通过 MCP 连接 Linear 和 Sentry'],
      repositories: ['GitHub 和 GitLab', '在同一会话里同时修改多个仓库'],
      switching: ['换个 Agent 试试', '在对话中切换，或从之前某一轮分叉'],
      usage: ['查看团队用量', '按时间段查看 Token 总用量和预估总费用（美元）'],
    },
    pricing: '查看价格',
    copyCommand: '复制命令',
    copied: '命令已复制',
    close: '立即免费开始',
    download: '下载 Lody',
    otherPlatforms: '其他平台',
    labels: {
      macArm: '下载 macOS 版',
      macIntel: 'Intel Mac',
      win: '下载 Windows 版',
      linux: '下载 Linux 版',
      ios: '前往 App Store',
      android: 'Android APK',
    },
  },
  'zh-hant': {
    skipToContent: '跳至主要內容',
    title: ['一個工作區', '連結你所有的 Coding Agent'],
    lead: [
      '沿用你現有的 Codex、',
      'Claude\u00a0Code 或 Antigravity 訂閱',
      '換台裝置也能繼續開發，',
      '隨時與隊友共享工作階段、接手工作',
    ],
    acp: 'ACP Agent',
    workspace: '在 Lody 對話中調整首頁的波紋速度和光束',
    agents: '沿用你的訂閱或 API 金鑰',
    devices: {
      alt: '四台已連線電腦的 CPU、記憶體使用率和剩餘磁碟空間，已選取 CPU 使用率為 6% 的 Mac mini',
      title: '輕鬆連接你的所有裝置',
      body: '用一行指令就能連接自己的電腦或團隊的伺服器',
      link: '端對端加密工作區',
    },
    delegation: {
      title: '讓 Agent 跨裝置協作',
      body: '主 Agent 用 Lody MCP 跨裝置分派任務，在父對話彙整結果，再將子對話標為完成或封存',
      related: '關聯工作階段',
      task: '應用程式啟動時間',
      plan: '我會在每台電腦上開一個子對話，分別測試',
      testing: '正在測量啟動時間…',
      summary: 'Windows 上的啟動時間增為 4 倍',
      settled: '已將 3 個子對話標為完成',
      regression: '1 項異常',
      secondsSuffix: ' 秒',
      skip: '直接查看報告',
      replay: '重播啟動測試',
      example: '「發版前，幫我比較新舊版本在 Windows、macOS 和 Linux 上的啟動時間」',
      link: '瞭解 Agent 如何協作',
    },
    github: '在 GitHub 查看原始碼',
    community: '社群回饋',
    mobileApp: {
      title: '用手機接著做',
      body: '桌面版搭配手機 App，跨裝置接手最方便、最穩定。任務繼續在電腦上執行，你可以用手機查看變更、核准請求、回覆訊息。',
      alt: '在 Lody iOS 版請 Agent 重新測試 Windows 啟動時間',
    },
    workflow: {
      title: '更多功能',
      previous: '上一組功能',
      next: '下一組功能',
      inspect: '放大截圖',
      dismiss: '關閉預覽',
      worktrees: ['平行開發', '各項任務使用獨立工作樹，審查時也能共用'],
      roles: ['@ 任意自訂 Agent', '例如請 @reviewer 依團隊規範審查程式碼'],
      checks: ['Git 檢查', 'CI 檢查失敗時，交給 Agent 修復'],
      genui: ['GenUI', '在對話裡調整請求量，看看開啟快取能省下多少 API 費用'],
      automation: ['Lody Automation', '讓 Agent 自動修復失敗的 CI 檢查並解決合併衝突'],
      preview: ['Lody Preview', '在對話中預覽遠端開發機上的網頁，點選元素，把修改意見傳給 Agent'],
      mobile: ['遠端行動裝置模擬器', '在對話旁操作 iOS 或 Android 模擬器'],
      split: ['iPad 支援', '在 iPad 上，左側切換對話，右側查看進度、回覆訊息'],
      progress: [
        '行動裝置即時進度通知',
        '在 iPhone 動態島或 Android 通知列查看哪些任務仍在執行、哪些已完成',
      ],
      schedule: ['排程審查', '讓 Agent 每天早上檢查新提交'],
      today: ['將筆記轉成任務', '從每日筆記選一項待辦交給 Agent'],
      mcp: ['連接常用工具', '透過 MCP 連接 Linear 和 Sentry'],
      repositories: ['GitHub 和 GitLab', '在同一個對話中修改多個儲存庫'],
      switching: ['換個 Agent 試試', '在對話中切換，或從先前的回合分支'],
      usage: ['查看團隊用量', '依時段查看 Token 總用量與預估總費用（美元）'],
    },
    pricing: '查看價格',
    copyCommand: '複製指令',
    copied: '指令已複製',
    close: '立即免費開始',
    download: '下載 Lody',
    otherPlatforms: '其他平台',
    labels: {
      macArm: '下載 macOS 版',
      macIntel: 'Intel Mac',
      win: '下載 Windows 版',
      linux: '下載 Linux 版',
      ios: '前往 App Store',
      android: 'Android APK',
    },
  },
  ja: {
    skipToContent: 'メインコンテンツへスキップ',
    title: ['コーディングエージェントを', 'ひとつのワークスペースに'],
    lead: 'Codex、Claude\u00a0Code、Antigravity の契約はそのまま。端末を切り替えて作業を続けたり、進行中のセッションをチームで共有したりできます',
    acp: 'ACP 対応',
    workspace: 'Lody の会話でトップページの波紋の速さと光の筋を調整',
    agents: 'お使いのサブスクリプションや API キーをそのまま利用',
    devices: {
      alt: '接続済みの 4 台から CPU 使用率 6% の Mac mini を選択',
      title: 'すべてのデバイスを接続',
      body: '手元のパソコンもチームのサーバーも、コマンドひとつで接続できます',
      link: 'エンドツーエンド暗号化されたワークスペース',
    },
    delegation: {
      title: 'エージェントに分担を任せる',
      body: 'Lody MCP で各マシンに子セッションを作成し、親セッションに結果をまとめます。作業を終えた子セッションは完了にするか、アーカイブできます',
      related: '関連セッション',
      task: 'アプリの起動時間',
      plan: '各マシンに子セッションを作ってテストします',
      testing: '起動時間を計測中…',
      summary: 'Windows での起動時間が4倍に',
      settled: '子セッション3件を完了にしました',
      regression: '異常 1 件',
      secondsSuffix: '秒',
      skip: '結果を表示',
      replay: '起動テストを再生',
      example:
        '「リリース前に、Windows、macOS、Linux でアプリの起動時間を前のバージョンと比較して」',
      link: 'エージェントの連携を見る',
    },
    github: 'GitHub で見る',
    community: 'コミュニティの声',
    mobileApp: {
      title: '続きをスマホで',
      body: 'デスクトップ版とモバイルアプリの併用が、最も手軽で安定した方法です。PC で作業を続けながら、スマホで変更の確認や承認、返信ができます。',
      alt: 'iOS 版 Lody から Windows の起動テストを再実行',
    },
    workflow: {
      title: 'その他の機能',
      previous: '前の機能',
      next: '次の機能',
      inspect: '画像を拡大',
      dismiss: 'プレビューを閉じる',
      worktrees: ['並行開発', 'タスクごとに作業ツリーを分け、レビュー時は共有'],
      roles: [
        'カスタムエージェントをメンション',
        'たとえば @reviewer にチームの基準でコードレビューを依頼',
      ],
      checks: ['Git チェック', 'CI の失敗をエージェントに修正してもらえます'],
      genui: ['GenUI', 'チャットでリクエスト数を変え、キャッシュによる API 料金の節約額を試算'],
      automation: ['Lody Automation', 'CI の失敗やマージの競合をエージェントが自動で修正'],
      preview: [
        'Lody Preview',
        'リモートの開発環境で動くページをプレビューし、要素を選んでエージェントに修正を依頼',
      ],
      mobile: ['リモートモバイルシミュレーター', '会話の横で iOS や Android をシミュレート'],
      split: ['iPad 対応', 'iPad の左側でチャットを切り替え、右側で進捗を確認して返信できます'],
      progress: [
        'スマホのリアルタイム進捗通知',
        'iPhone の Dynamic Island や Android の通知で、実行中のタスクや完了したタスクを確認できます',
      ],
      schedule: ['レビューを予約', '毎朝、新しいコミットの確認を依頼'],
      today: ['メモをタスクに', 'Today の項目をエージェントに依頼'],
      mcp: ['ツール連携', 'MCP 経由で Linear と Sentry に接続'],
      repositories: ['GitHub と GitLab', '1 つのセッションで複数のリポジトリを編集'],
      switching: ['別のエージェントを試す', '会話の途中で切り替えたり、過去の発言から分岐'],
      usage: ['チームの使用量', '期間ごとの合計トークン数と推定費用（米ドル）を確認'],
    },
    pricing: 'プランを比較',
    copyCommand: 'コマンドをコピー',
    copied: 'コマンドをコピーしました',
    close: '今すぐ無料で始める',
    download: 'ダウンロード',
    otherPlatforms: '他のプラットフォーム',
    labels: {
      macArm: 'macOS 版をダウンロード',
      macIntel: 'Intel Mac',
      win: 'Windows 版をダウンロード',
      linux: 'Linux 版をダウンロード',
      ios: 'App Store',
      android: 'Android APK',
    },
  },
  ko: {
    skipToContent: '본문으로 건너뛰기',
    title: ['모든 코딩 에이전트를', '한 작업 공간에서'],
    lead: 'Codex, Claude\u00a0Code, Antigravity 구독을 그대로 사용하세요. 기기를 옮겨 가며 작업하고 진행 중인 세션을 팀원과 공유할 수 있어요',
    acp: 'ACP 에이전트',
    workspace: 'Lody 대화에서 홈페이지의 물결 속도와 빛줄기를 조절하는 모습',
    agents: '기존 구독이나 API 키를 그대로 사용하세요',
    devices: {
      alt: '연결된 기기 4대 중 CPU 사용률이 6%인 Mac mini 선택',
      title: '모든 기기를 간편하게 연결',
      body: '명령어 하나로 내 컴퓨터나 팀 서버를 연결하세요',
      link: '종단 간 암호화 워크스페이스',
    },
    delegation: {
      title: '한 에이전트에게 작업 분배 맡기기',
      body: 'Lody MCP로 각 기기에 하위 세션을 만들고 상위 세션에서 결과를 모아 보세요. 에이전트가 하위 세션을 완료 처리하거나 보관할 수 있어요',
      related: '관련 세션',
      task: '앱 실행 시간',
      plan: '각 기기에 하위 세션을 하나씩 열어 테스트할게요',
      testing: '실행 시간 측정 중…',
      summary: 'Windows에서 실행 시간이 4배로 증가',
      settled: '하위 세션 3개 완료 처리',
      regression: '이상 1건',
      secondsSuffix: '초',
      skip: '보고서 보기',
      replay: '실행 테스트 다시 보기',
      example: '“출시 전에 Windows, macOS, Linux에서 앱 실행 시간을 이전 버전과 비교해 줘”',
      link: '에이전트 협업 방식 보기',
    },
    github: 'GitHub에서 보기',
    community: '커뮤니티 후기',
    mobileApp: {
      title: '휴대폰에서 이어서 작업하기',
      body: '데스크톱 앱과 모바일 앱을 함께 쓰면 가장 쉽고 안정적으로 기기를 전환할 수 있어요. 컴퓨터에서 작업이 진행되는 동안 휴대폰에서 변경 사항을 검토하고 요청을 승인하거나 답장하세요.',
      alt: 'Lody iOS 앱에서 Windows 시작 테스트 다시 실행하기',
    },
    workflow: {
      title: '더 많은 기능',
      previous: '이전 기능',
      next: '다음 기능',
      inspect: '스크린샷 확대',
      dismiss: '미리보기 닫기',
      worktrees: ['병렬 개발', '작업별로 트리를 나누고 검토할 때는 공유하세요'],
      roles: ['맞춤 에이전트 멘션', '@reviewer에게 팀 기준에 맞춰 코드 검토를 맡겨 보세요'],
      checks: ['Git 검사', 'CI 검사가 실패하면 에이전트에게 수정을 맡기세요'],
      genui: ['GenUI', '채팅에서 요청 수를 조절하고 캐시로 API 비용을 얼마나 절약할지 확인하세요'],
      automation: ['Lody Automation', 'CI 검사 실패와 병합 충돌을 에이전트가 자동으로 해결합니다'],
      preview: [
        'Lody Preview',
        '원격 개발 환경에서 실행 중인 웹페이지를 열고 요소를 선택해 에이전트에 수정 요청을 보내세요',
      ],
      mobile: ['원격 모바일 시뮬레이터', '대화 옆에서 iOS와 Android 앱을 테스트하세요'],
      split: [
        'iPad 지원',
        'iPad 왼쪽에서 대화를 전환하고 오른쪽에서 진행 상황을 확인하고 답장하세요',
      ],
      progress: [
        '모바일 실시간 진행 알림',
        'iPhone의 Dynamic Island 또는 Android 알림에서 진행 중인 작업과 완료된 작업을 확인하세요',
      ],
      schedule: ['검토 예약', '매일 아침 새 커밋 검토를 맡기세요'],
      today: ['메모를 작업으로', 'Today에서 할 일을 골라 에이전트에게 맡기세요'],
      mcp: ['도구 연결', 'MCP로 Linear와 Sentry를 연결하세요'],
      repositories: ['GitHub 및 GitLab', '한 세션에서 여러 저장소를 수정하세요'],
      switching: ['다른 에이전트 사용', '대화 도중 전환하거나 이전 턴에서 분기하세요'],
      usage: ['팀 사용량', '기간별 총 토큰 사용량과 예상 총비용(USD)을 확인하세요'],
    },
    pricing: '요금제 비교',
    copyCommand: '명령 복사',
    copied: '명령을 복사했습니다',
    close: '지금 무료로 시작하세요',
    download: 'Lody 다운로드',
    otherPlatforms: '다른 플랫폼',
    labels: {
      macArm: 'macOS용 다운로드',
      macIntel: 'Intel Mac',
      win: 'Windows용 다운로드',
      linux: 'Linux용 다운로드',
      ios: 'App Store에서 받기',
      android: 'Android APK',
    },
  },
  es: {
    skipToContent: 'Ir al contenido principal',
    title: ['Todos tus agentes de código', 'en un solo espacio'],
    lead: 'Sigue usando tu suscripción a Codex, Claude\u00a0Code o Antigravity. Cambia de dispositivo y comparte sesiones en curso con tu equipo.',
    acp: 'agentes ACP',
    workspace:
      'Ajusta la velocidad de las ondas y los rayos de luz de la portada desde una conversación de Lody.',
    agents: 'Usa tu suscripción o tu clave de API',
    devices: {
      alt: 'Cuatro equipos conectados. Se ha elegido el Mac mini con un uso de CPU del 6 %',
      title: 'Conecta todos tus dispositivos',
      body: 'Añade tu portátil o el servidor de tu equipo con un solo comando',
      link: 'Espacios de trabajo con cifrado de extremo a extremo',
    },
    delegation: {
      title: 'Delega la coordinación en un agente',
      body: 'Con Lody MCP, tu agente abre conversaciones secundarias en otros equipos, reúne los resultados en la principal y puede cerrar o archivar las tareas',
      related: 'Sesiones relacionadas',
      task: 'Tiempo de arranque',
      plan: 'Abriré una conversación secundaria en cada equipo',
      testing: 'Midiendo el arranque…',
      summary: 'En Windows tarda 4 veces más',
      settled: '3 conversaciones completadas',
      regression: '1 regresión',
      secondsSuffix: 's',
      skip: 'Ver el informe',
      replay: 'Repetir la prueba de arranque',
      example:
        '«Compara el tiempo de arranque de la app con la versión anterior en Windows, macOS y Linux»',
      link: 'Ver cómo colaboran los agentes',
    },
    github: 'Ver en GitHub',
    community: 'Opiniones de la comunidad',
    mobileApp: {
      title: 'Continúa desde el móvil',
      body: 'Combina las apps de escritorio y móvil para cambiar de dispositivo de la forma más sencilla y fiable. Revisa cambios, aprueba solicitudes o responde desde el móvil mientras el equipo sigue trabajando.',
      alt: 'Repetición de una prueba de inicio de Windows desde Lody para iOS',
    },
    workflow: {
      title: 'Más funciones',
      previous: 'Funciones anteriores',
      next: 'Funciones siguientes',
      inspect: 'Ampliar captura',
      dismiss: 'Cerrar vista previa',
      worktrees: [
        'Trabajo en paralelo',
        'Separa los árboles de trabajo o comparte uno para revisar',
      ],
      roles: [
        'Menciona a cualquier agente personalizado',
        'Pide a @reviewer que revise el código según las reglas del equipo',
      ],
      checks: ['Comprobaciones de Git', 'Pide al agente que corrija los fallos de CI'],
      genui: [
        'GenUI',
        'Ajusta las solicitudes en el chat y calcula cuánto ahorras en la API con la caché',
      ],
      automation: [
        'Lody Automation',
        'Deja que el agente corrija fallos de CI y resuelva conflictos de fusión',
      ],
      preview: [
        'Lody Preview',
        'Abre la web que se ejecuta en el equipo remoto y señala al agente qué cambiar en la página',
      ],
      mobile: ['Simulador móvil remoto', 'Prueba iOS o Android junto al chat'],
      split: [
        'Compatibilidad con iPad',
        'En el iPad, cambia de chat a la izquierda y sigue la conversación a la derecha',
      ],
      progress: [
        'Avisos de progreso en el móvil',
        'Consulta el progreso de tus agentes en la Dynamic Island del iPhone o en las notificaciones de Android',
      ],
      schedule: ['Revisiones programadas', 'Encarga la revisión de cambios cada mañana'],
      today: ['De notas a tareas', 'Asigna al agente una tarea de Today'],
      mcp: ['Conecta tus herramientas', 'Conecta Linear y Sentry por MCP'],
      repositories: ['GitHub y GitLab', 'Edita varios repositorios en una sesión'],
      switching: [
        'Prueba otro agente',
        'Cambia de agente o bifurca el chat desde un turno anterior',
      ],
      usage: [
        'Consumo del equipo',
        'Consulta el total de tokens y el coste estimado en USD del periodo elegido',
      ],
    },
    pricing: 'Comparar planes',
    copyCommand: 'Copiar comando',
    copied: 'Comando copiado',
    close: 'Empieza gratis',
    download: 'Descargar Lody',
    otherPlatforms: 'Otras plataformas',
    labels: {
      macArm: 'Descargar para macOS',
      macIntel: 'Mac Intel',
      win: 'Descargar para Windows',
      linux: 'Descargar para Linux',
      ios: 'App Store',
      android: 'Android APK',
    },
  },
  fr: {
    skipToContent: 'Aller au contenu principal',
    title: ['Tous vos agents de code', 'dans un seul espace'],
    lead: 'Gardez votre abonnement à Codex, Claude\u00a0Code ou Antigravity. Passez d’un appareil à l’autre et partagez vos sessions en cours avec votre équipe.',
    acp: 'agents ACP',
    workspace:
      'Réglez la vitesse des ondulations et les rayons de lumière de la page d’accueil dans une conversation Lody.',
    agents: 'Utilisez votre abonnement ou votre clé API',
    devices: {
      alt: 'Quatre machines connectées. Le Mac mini sélectionné utilise 6 % de son processeur',
      title: 'Connectez tous vos appareils',
      body: 'Ajoutez votre ordinateur ou le serveur de votre équipe en une seule commande',
      link: 'Espaces de travail chiffrés de bout en bout',
    },
    delegation: {
      title: 'Confiez la coordination à un agent',
      body: 'Avec Lody MCP, votre agent ouvre des sessions sur plusieurs machines, réunit les résultats dans la session parente, puis clôture ou archive les sessions filles',
      related: 'Sessions associées',
      task: 'Temps de démarrage',
      plan: 'Je vais ouvrir une session fille sur chaque machine',
      testing: 'Mesure du démarrage…',
      summary: 'Temps de démarrage ×4 sur Windows',
      settled: '3 sessions filles terminées',
      regression: '1 régression',
      secondsSuffix: 's',
      skip: 'Voir le rapport',
      replay: 'Revoir le test de démarrage',
      example:
        '« Compare le temps de démarrage de l’appli avec la version précédente sous Windows, macOS et Linux »',
      link: 'Découvrir la collaboration entre agents',
    },
    github: 'Voir sur GitHub',
    community: 'Avis de la communauté',
    mobileApp: {
      title: 'Continuez sur votre téléphone',
      body: 'Associez les applications de bureau et mobile pour passer d’un appareil à l’autre en toute simplicité et fiabilité. Vérifiez les modifications, validez les demandes et répondez pendant que votre ordinateur poursuit la tâche.',
      alt: 'Relance d’un test de démarrage de Windows depuis Lody sur iOS',
    },
    workflow: {
      title: 'Autres fonctionnalités',
      previous: 'Fonctions précédentes',
      next: 'Fonctions suivantes',
      inspect: 'Agrandir la capture',
      dismiss: 'Fermer l’aperçu',
      worktrees: [
        'Travail en parallèle',
        'Isolez les tâches ou partagez un arbre de travail pour la revue',
      ],
      roles: [
        'Mentionnez un agent personnalisé',
        'Demandez à @reviewer de vérifier le code selon les règles de l’équipe',
      ],
      checks: ['Vérifications Git', 'Confiez à un agent la correction des erreurs de CI'],
      genui: [
        'GenUI',
        'Ajustez le nombre de requêtes dans le chat pour estimer les économies liées au cache',
      ],
      automation: [
        'Lody Automation',
        'Laissez l’agent corriger les échecs de CI et résoudre les conflits de fusion',
      ],
      preview: [
        'Lody Preview',
        'Prévisualisez le site de la machine distante et indiquez à l’agent les éléments à modifier',
      ],
      mobile: ['Simulateur mobile à distance', 'Testez iOS ou Android à côté du chat'],
      split: [
        'Prise en charge de l’iPad',
        'Sur iPad, changez de discussion à gauche et suivez la conversation à droite',
      ],
      progress: [
        'Alertes de progression sur mobile',
        'Suivez vos agents dans la Dynamic Island de votre iPhone ou dans les notifications Android',
      ],
      schedule: ['Revues planifiées', 'Faites relire les commits chaque matin'],
      today: ['Des notes aux tâches', 'Confiez une tâche de Today à un agent'],
      mcp: ['Connectez vos outils', 'Reliez Linear et Sentry via MCP'],
      repositories: ['GitHub et GitLab', 'Modifiez plusieurs dépôts dans une même session'],
      switching: ['Essayez un autre agent', 'Changez d’agent ou repartez d’un échange précédent'],
      usage: [
        'Consommation de l’équipe',
        'Consultez le total des tokens et le coût estimé en USD pour la période choisie',
      ],
    },
    pricing: 'Comparer les offres',
    copyCommand: 'Copier la commande',
    copied: 'Commande copiée',
    close: 'Commencez gratuitement',
    download: 'Télécharger',
    otherPlatforms: 'Autres plateformes',
    labels: {
      macArm: 'Télécharger pour macOS',
      macIntel: 'Mac Intel',
      win: 'Télécharger pour Windows',
      linux: 'Télécharger pour Linux',
      ios: 'App Store',
      android: 'Android APK',
    },
  },
  ru: {
    skipToContent: 'Перейти к основному содержимому',
    title: ['Все агенты для кода', 'в одном пространстве'],
    lead: 'Используйте свою подписку на Codex, Claude\u00a0Code или Antigravity. Работайте на разных устройствах и делитесь активными сеансами с командой.',
    acp: 'агенты ACP',
    workspace: 'Настройка скорости волн и лучей света на главной странице в чате Lody.',
    agents: 'Используйте свою подписку или API-ключ',
    devices: {
      alt: 'Из четырёх подключённых машин выбран Mac mini с загрузкой процессора 6 %',
      title: 'Подключите все свои устройства',
      body: 'Добавьте ноутбук или сервер команды одной командой',
      link: 'Рабочие пространства со сквозным шифрованием',
    },
    delegation: {
      title: 'Поручите координацию одному агенту',
      body: 'С помощью Lody MCP агент создаёт дочерние чаты на разных машинах, собирает результаты в родительском чате и может завершить или архивировать дочерние чаты',
      related: 'Связанные сессии',
      task: 'Время запуска',
      plan: 'Открою по дочернему чату на каждой машине',
      testing: 'Замеряю время запуска…',
      summary: 'В Windows запуск в 4 раза дольше',
      settled: 'Завершены 3 дочерних чата',
      regression: '1 регрессия',
      secondsSuffix: ' с',
      skip: 'Перейти к отчёту',
      replay: 'Повторить тест запуска',
      example: '«Сравни время запуска приложения с прошлой версией в Windows, macOS и Linux»',
      link: 'Как агенты работают вместе',
    },
    github: 'Код на GitHub',
    community: 'Отзывы сообщества',
    mobileApp: {
      title: 'Продолжайте с телефона',
      body: 'Удобнее и надёжнее всего использовать приложения для компьютера и телефона вместе. Пока задача выполняется на компьютере, проверяйте изменения, одобряйте запросы и отвечайте с телефона.',
      alt: 'Повторный тест запуска Windows в Lody для iOS',
    },
    workflow: {
      title: 'Другие возможности',
      previous: 'Предыдущие функции',
      next: 'Следующие функции',
      inspect: 'Увеличить снимок',
      dismiss: 'Закрыть просмотр',
      worktrees: [
        'Параллельная работа',
        'У каждой задачи своё дерево, для ревью можно взять общее',
      ],
      roles: ['Упомяните своего агента', 'Попросите @reviewer проверить код по правилам команды'],
      checks: ['Проверки Git', 'Поручите агенту исправить ошибки CI'],
      genui: [
        'GenUI',
        'Меняйте число запросов в чате и смотрите, сколько сэкономите на API с кешем',
      ],
      automation: [
        'Lody Automation',
        'Доверьте агенту исправление ошибок CI и разрешение конфликтов слияния',
      ],
      preview: [
        'Lody Preview',
        'Откройте сайт на удалённой машине и укажите агенту, какие элементы изменить',
      ],
      mobile: ['Удалённый мобильный симулятор', 'Проверяйте iOS и Android рядом с чатом'],
      split: ['Поддержка iPad', 'На iPad выбирайте чат слева и следите за ходом работы справа'],
      progress: [
        'Уведомления о ходе задач на телефоне',
        'Следите за работой агентов в Dynamic Island на iPhone или в уведомлениях Android',
      ],
      schedule: ['Ревью по расписанию', 'Поручите агенту проверять коммиты каждое утро'],
      today: ['От заметок к задачам', 'Передайте агенту задачу из Today'],
      mcp: ['Подключение сервисов', 'Подключите Linear и Sentry через MCP'],
      repositories: ['GitHub и GitLab', 'Меняйте несколько репозиториев в одном сеансе'],
      switching: ['Другой агент', 'Смените агента или создайте ветку с прошлого хода'],
      usage: [
        'Расход токенов',
        'Смотрите общее число токенов и примерную стоимость в долларах США за выбранный период',
      ],
    },
    pricing: 'Сравнить тарифы',
    copyCommand: 'Скопировать команду',
    copied: 'Команда скопирована',
    close: 'Начните бесплатно',
    download: 'Скачать Lody',
    otherPlatforms: 'Другие платформы',
    labels: {
      macArm: 'Скачать для macOS',
      macIntel: 'Intel Mac',
      win: 'Скачать для Windows',
      linux: 'Скачать для Linux',
      ios: 'App Store',
      android: 'Android APK',
    },
  },
};
