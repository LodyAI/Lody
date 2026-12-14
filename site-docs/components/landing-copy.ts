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
  source: string;
  acp: string;
  workspace: string;
  agents: string;
  billing: string;
  connect: string;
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
  team: FeatureCopy & {
    session: string;
    diff: string;
    preview: FeatureCopy;
    annotation: string;
    permissions: FeatureCopy;
  };
  workflow: {
    title: string;
    previous: string;
    next: string;
    inspect: string;
    dismiss: string;
    worktrees: [string, string];
    roles: [string, string];
    github: [string, string];
    inbox: [string, string];
    genui: [string, string];
    automation: [string, string];
    mobile: [string, string];
    schedule: [string, string];
    today: [string, string];
    mcp: [string, string];
    repositories: [string, string];
    switching: [string, string];
    usage: [string, string];
  };
  encryption: string;
  pricing: string;
  copyCommand: string;
  copied: string;
  close: string;
  download: string;
  allPlatforms: string;
  labels: PlatformDownloadLabels;
};

export const LANDING_COPY: Record<SiteLocale, LandingCopy> = {
  en: {
    skipToContent: 'Skip to content',
    title: ['One workspace', 'for all your coding agents'],
    lead: 'Use your existing subscription for Codex, Claude Code or Antigravity.\nRun agents on your own machines and hand\u00a0off live sessions to your team',
    source: 'Open-source client on GitHub',
    acp: 'ACP agents',
    workspace:
      'A teammate asks for a save indicator after a Lody agent adds autosave and tests draft recovery.',
    agents: 'Bring your own subscription or API key',
    billing: 'Lody adds no markup to token costs',
    connect: 'Connect a machine',
    devices: {
      alt: 'Four connected machines with CPU, memory and free disk space. Mac mini is selected at 6% CPU',
      title: 'Put idle machines to work',
      body: 'Compare CPU, memory and free disk space. Use Lody CLI from your terminal or CI to direct agents on any connected machine',
      link: 'How end-to-end encryption works',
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
    team: {
      link: 'Share a session with your team',
      title: 'Pick up where a teammate left off',
      body: 'Join a live session with the full chat and uncommitted changes in the same worktree',
      session: 'Continue from your phone',
      diff: 'Review each turn’s diff and comment on any line',
      preview: {
        title: 'Point out a change',
        body: 'Click any element in the live preview to leave a note for the agent',
        link: 'Annotate a preview',
      },
      annotation: 'Show last week as a dashed line for comparison',
      permissions: {
        title: 'Private by default',
        body: 'Choose read-only or edit access. Other sessions on the same machine may also be visible',
        link: 'Team permissions',
      },
    },
    workflow: {
      title: 'While your agents work',
      previous: 'Previous features',
      next: 'Next features',
      inspect: 'Enlarge screenshot',
      dismiss: 'Close preview',
      worktrees: ['Parallel worktrees', 'Isolate tasks or share a worktree for review'],
      roles: ['Call in a reviewer', 'Use @reviewer to apply your team’s checklist'],
      github: ['GitHub checks', 'Ask an agent to fix a failing PR check'],
      inbox: ['Inbox', 'See what’s running and what needs your approval'],
      genui: ['GenUI', 'Adjust the autosave interval with a slider the agent builds in chat'],
      automation: [
        'Lody Automation',
        'Let an agent fix failing checks and resolve merge conflicts',
      ],
      mobile: ['Test on iOS and Android', 'Try the app in a simulator beside the chat'],
      schedule: ['Schedule reviews', 'Have an agent review commits every morning'],
      today: ['Turn notes into tasks', 'Send a checklist item from Today to an agent'],
      mcp: ['Connect your tools', 'Link Linear and Sentry through MCP'],
      repositories: ['Work across repositories', 'Update the frontend and API in one session'],
      switching: ['Try another agent', 'Switch mid-chat or fork from an earlier turn'],
      usage: ['Track team usage', 'Compare token usage by member and model'],
    },
    pricing: 'Compare plans',
    encryption:
      'Only approved devices can read chats and files in an end-to-end encrypted workspace',
    copyCommand: 'Copy command',
    copied: 'Command copied',
    close: 'Get started for free',
    download: 'Download',
    allPlatforms: 'All platforms',
    labels: {
      macArm: 'Download for macOS',
      macIntel: 'Intel Mac',
      win: 'Download for Windows',
      linux: 'Download for Linux',
      ios: 'App Store',
      android: 'Android APK',
      browser: 'Open Web App',
    },
  },
  zh: {
    skipToContent: '跳到正文',
    title: ['不同的 Coding Agent', '同一个工作区'],
    lead: [
      'Codex、Claude Code、Antigravity，',
      '原来的订阅都能继续使用，',
      '在自己的机器上运行，',
      '随时与队友共享会话、接力开发',
    ],
    source: '在 GitHub 查看开源客户端',
    acp: 'ACP Agent',
    workspace:
      'Lody 中，Agent 实现了草稿自动保存，测试了断网和刷新后的恢复，队友接着建议加上保存提示。',
    agents: '沿用你的订阅或 API Key',
    billing: 'Lody 不对 Token 加价',
    connect: '连接远程机器',
    devices: {
      alt: '四台已连接机器的 CPU、内存使用率和剩余磁盘空间，已选择 CPU 使用率为 6% 的 Mac mini',
      title: '用上团队的闲置算力',
      body: '查看 CPU、内存和剩余磁盘空间，选台空闲机器。用 Lody CLI 从终端或 CI 脚本调度各台机器上的 Agent',
      link: '了解端到端加密',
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
    team: {
      link: '了解会话分享',
      title: '把会话交给队友',
      body: '队友能看到完整对话，在同一工作树里接手未提交的改动',
      session: '在手机上接着聊',
      diff: '逐轮查看改动，直接在代码行上留言',
      preview: {
        title: '一起看运行中的页面',
        body: '点选页面元素，把批注发给 Agent',
        link: '了解网页批注',
      },
      annotation: '用虚线标出上周同期的数据',
      permissions: {
        title: '设备默认私有',
        body: '可设为只读或可编辑，同一设备上的其他会话也可能对团队可见',
        link: '了解团队权限',
      },
    },
    workflow: {
      title: '任务跑起来之后',
      previous: '上一组功能',
      next: '下一组功能',
      inspect: '放大截图',
      dismiss: '关闭预览',
      worktrees: ['并行开发', '每个任务独享工作树，审查时可共享'],
      roles: ['随时叫来审查员', '提及 @reviewer，按团队规范审查代码'],
      github: ['GitHub 检查', 'PR 检查失败时，让 Agent 修复'],
      inbox: ['Inbox', '集中查看进行中的任务和等你批准的请求'],
      genui: ['GenUI', '让 Agent 在对话里生成滑块，直接调整自动保存间隔'],
      automation: ['Lody Automation', '让 Agent 自动修复失败的 CI 检查，解决合并冲突'],
      mobile: ['测试移动应用', '在对话旁操作 iOS 或 Android 模拟器'],
      schedule: ['定时审查', '让 Agent 每天早上检查新提交'],
      today: ['把笔记变成任务', '从每日笔记里选一条待办交给 Agent'],
      mcp: ['接入常用工具', '通过 MCP 连接 Linear 和 Sentry'],
      repositories: ['跨仓库开发', '在同一会话里改前端和 API'],
      switching: ['换个 Agent 试试', '在对话中切换，或从之前某一轮分叉'],
      usage: ['查看团队用量', '按成员和模型查看 Token 消耗'],
    },
    pricing: '查看价格',
    encryption: '启用端到端加密后，只有授权设备能读取会话和文件',
    copyCommand: '复制命令',
    copied: '命令已复制',
    close: '立即免费开始',
    download: '下载 Lody',
    allPlatforms: '全部平台',
    labels: {
      macArm: '下载 macOS 版',
      macIntel: 'Intel Mac',
      win: '下载 Windows 版',
      linux: '下载 Linux 版',
      ios: '前往 App Store',
      android: 'Android APK',
      browser: '打开网页版',
    },
  },
  'zh-hant': {
    skipToContent: '跳至主要內容',
    title: ['不同的 Coding Agent', '同一個工作區'],
    lead: [
      'Codex、Claude Code、Antigravity，',
      '原來的訂閱都能繼續使用，',
      '在自己的電腦上執行，',
      '隨時與隊友分享對話、接力開發',
    ],
    source: '在 GitHub 查看開源用戶端',
    acp: 'ACP Agent',
    workspace:
      '在 Lody 中，Agent 完成草稿自動儲存並測試離線與重新整理後的還原，隊友接著建議加上儲存提示。',
    agents: '沿用你的訂閱或 API 金鑰',
    billing: 'Lody 不加收 Token 費用',
    connect: '連接遠端機器',
    devices: {
      alt: '四台已連線電腦的 CPU、記憶體使用率和剩餘磁碟空間，已選取 CPU 使用率為 6% 的 Mac mini',
      title: '用上團隊的閒置算力',
      body: '查看 CPU、記憶體和剩餘磁碟空間，挑一台空閒的電腦。在終端機或 CI 指令碼中用 Lody CLI 調度各台電腦上的 Agent',
      link: '瞭解端對端加密',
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
    team: {
      link: '瞭解如何分享對話',
      title: '讓隊友接手同一段對話',
      body: '共用對話和工作樹，隊友能接手尚未提交的變更',
      session: '在手機上接著聊',
      diff: '逐輪檢視變更，直接在程式碼行上留言',
      preview: {
        title: '一起看執行中的網頁',
        body: '點選網頁元素，將註解傳給 Agent',
        link: '瞭解網頁註解',
      },
      annotation: '用虛線標出上週同期的數據',
      permissions: {
        title: '預設僅自己可見',
        body: '可設為唯讀或可編輯，同一裝置上的其他對話也可能對團隊可見',
        link: '瞭解團隊權限',
      },
    },
    workflow: {
      title: '任務開始後',
      previous: '上一組功能',
      next: '下一組功能',
      inspect: '放大截圖',
      dismiss: '關閉預覽',
      worktrees: ['平行開發', '各項任務使用獨立工作樹，審查時也能共用'],
      roles: ['叫來審查員', '提及 @reviewer，依團隊規範審查程式碼'],
      github: ['GitHub 檢查', 'PR 檢查失敗時，交給 Agent 修復'],
      inbox: ['Inbox', '集中查看進行中的任務和等你核准的請求'],
      genui: ['GenUI', '讓 Agent 在對話中產生滑桿，直接調整自動儲存間隔'],
      automation: ['Lody Automation', '讓 Agent 自動修復失敗的 CI 檢查並解決合併衝突'],
      mobile: ['測試行動應用程式', '在對話旁操作 iOS 或 Android 模擬器'],
      schedule: ['排程審查', '讓 Agent 每天早上檢查新提交'],
      today: ['將筆記轉成任務', '從每日筆記選一項待辦交給 Agent'],
      mcp: ['連接常用工具', '透過 MCP 連接 Linear 和 Sentry'],
      repositories: ['跨儲存庫開發', '在同一對話中修改前端和 API'],
      switching: ['換個 Agent 試試', '在對話中切換，或從先前的回合分支'],
      usage: ['查看團隊用量', '依成員和模型查看 Token 用量'],
    },
    pricing: '查看價格',
    encryption: '啟用端對端加密後，只有授權裝置能讀取對話和檔案',
    copyCommand: '複製指令',
    copied: '指令已複製',
    close: '立即免費開始',
    download: '下載 Lody',
    allPlatforms: '所有平台',
    labels: {
      macArm: '下載 macOS 版',
      macIntel: 'Intel Mac',
      win: '下載 Windows 版',
      linux: '下載 Linux 版',
      ios: '前往 App Store',
      android: 'Android APK',
      browser: '開啟網頁版',
    },
  },
  ja: {
    skipToContent: 'メインコンテンツへスキップ',
    title: ['コーディングエージェントを', 'ひとつの場所で'],
    lead: '自分のマシンでエージェントを実行。チームメイトはスマホからでも進行中のセッションを引き継げます',
    source: 'GitHub でクライアントのソースを表示',
    acp: 'ACP 対応',
    workspace:
      'Lody でエージェントが下書きの自動保存を実装し、復元を検証。チームメイトが保存済みの表示を提案しています。',
    agents: 'お使いのサブスクリプションや API キーをそのまま利用',
    billing: 'Lody はトークン料金に上乗せしません',
    connect: 'マシンを接続',
    devices: {
      alt: '接続済みの 4 台から CPU 使用率 6% の Mac mini を選択',
      title: 'チームの空きマシンを活用',
      body: 'CPU、メモリ、ディスクの空き容量を確認し、ターミナルや CI から Lody CLI で各マシンのエージェントを操作できます',
      link: 'エンドツーエンド暗号化の仕組み',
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
    team: {
      link: 'セッションの共有方法',
      title: '作業の続きはチームメンバーに',
      body: '会話と作業ツリーを共有して、未コミットの変更も引き継げます',
      session: 'スマホで会話を続ける',
      diff: 'ターンごとの差分を確認し、行ごとにコメント',
      preview: {
        title: 'プレビューを一緒に確認',
        body: '画面の要素を選び、コメントをエージェントに送信',
        link: 'プレビューに注釈を付ける',
      },
      annotation: '先週の同じ期間を破線で重ねて',
      permissions: {
        title: '初期設定は非公開',
        body: '閲覧か編集を選べます。同じ端末の他の会話も見える場合があります',
        link: 'チームの権限',
      },
    },
    workflow: {
      title: '作業が進んでいる間に',
      previous: '前の機能',
      next: '次の機能',
      inspect: '画像を拡大',
      dismiss: 'プレビューを閉じる',
      worktrees: ['並行開発', 'タスクごとに作業ツリーを分け、レビュー時は共有'],
      roles: ['レビュー担当を呼ぶ', '@reviewer でチームの基準に沿って確認'],
      github: ['GitHub チェック', 'PR のチェックが失敗したら修正を依頼'],
      inbox: ['Inbox', '進行中の作業と承認待ちの依頼をまとめて確認'],
      genui: ['GenUI', 'エージェントが会話内に作ったスライダーで自動保存の間隔を調整'],
      automation: ['Lody Automation', 'CI の失敗やマージの競合をエージェントが自動で修正'],
      mobile: ['モバイルの動作確認', '会話の横で iOS や Android をシミュレート'],
      schedule: ['レビューを予約', '毎朝、新しいコミットの確認を依頼'],
      today: ['メモをタスクに', 'Today の項目をエージェントに依頼'],
      mcp: ['ツール連携', 'MCP 経由で Linear と Sentry に接続'],
      repositories: ['複数リポジトリの開発', 'ひとつの会話でフロントエンドと API を変更'],
      switching: ['別のエージェントを試す', '会話の途中で切り替えたり、過去の発言から分岐'],
      usage: ['チームの使用量', 'メンバー別、モデル別にトークン数を比較'],
    },
    pricing: 'プランを比較',
    encryption:
      'エンドツーエンド暗号化を有効にすると、承認済みの端末だけが会話とファイルを読み取れます',
    copyCommand: 'コマンドをコピー',
    copied: 'コマンドをコピーしました',
    close: '今すぐ無料で始める',
    download: 'ダウンロード',
    allPlatforms: 'すべてのプラットフォーム',
    labels: {
      macArm: 'macOS 版をダウンロード',
      macIntel: 'Intel Mac',
      win: 'Windows 版をダウンロード',
      linux: 'Linux 版をダウンロード',
      ios: 'App Store',
      android: 'Android APK',
      browser: 'Web アプリを開く',
    },
  },
  ko: {
    skipToContent: '본문으로 건너뛰기',
    title: ['코딩 에이전트를', '한 작업 공간에서'],
    lead: '내 컴퓨터에서 에이전트를 실행하세요. 팀원이 어떤 기기에서든 진행 중인 세션을 이어받을 수 있어요',
    source: 'GitHub에서 오픈 소스 클라이언트 보기',
    acp: 'ACP 에이전트',
    workspace:
      'Lody에서 에이전트가 초안 자동 저장과 복원 테스트를 마치자 팀원이 저장 상태 표시를 제안합니다.',
    agents: '기존 구독이나 API 키를 그대로 사용하세요',
    billing: 'Lody는 토큰 요금에 수수료를 더하지 않습니다',
    connect: '머신 연결',
    devices: {
      alt: '연결된 기기 4대 중 CPU 사용률이 6%인 Mac mini 선택',
      title: '팀의 유휴 컴퓨터를 활용하세요',
      body: 'CPU와 메모리 사용량, 남은 디스크 공간을 확인하고 터미널이나 CI에서 Lody CLI로 각 기기의 에이전트를 제어하세요',
      link: '종단 간 암호화 알아보기',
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
    team: {
      link: '세션 공유 방법 보기',
      title: '팀원이 하던 작업을 그대로 이어 가세요',
      body: '대화와 작업 트리를 공유해 커밋 전 변경 사항까지 이어받으세요',
      session: '휴대폰에서 대화 이어 가기',
      diff: '턴마다 변경 사항을 보고 코드 줄에 댓글을 남기세요',
      preview: {
        title: '실시간 미리보기 함께 확인하기',
        body: '화면 요소를 선택해 에이전트에게 의견을 보내세요',
        link: '미리보기에 주석 달기',
      },
      annotation: '지난주 같은 기간을 점선으로 표시해 줘',
      permissions: {
        title: '기본은 비공개',
        body: '읽기 전용 또는 편집 권한을 선택하세요. 같은 기기의 다른 세션도 보일 수 있습니다',
        link: '팀 권한 알아보기',
      },
    },
    workflow: {
      title: '에이전트가 일하는 동안',
      previous: '이전 기능',
      next: '다음 기능',
      inspect: '스크린샷 확대',
      dismiss: '미리보기 닫기',
      worktrees: ['병렬 개발', '작업별로 트리를 나누고 검토할 때는 공유하세요'],
      roles: ['리뷰어 호출', '@reviewer로 팀 기준에 따라 코드를 검토하세요'],
      github: ['GitHub 검사', 'PR 검사가 실패하면 에이전트에게 수정을 맡기세요'],
      inbox: ['Inbox', '진행 중인 작업과 승인이 필요한 요청을 한눈에 확인하세요'],
      genui: ['GenUI', '에이전트가 대화에 만든 슬라이더로 자동 저장 간격을 조정하세요'],
      automation: ['Lody Automation', 'CI 검사 실패와 병합 충돌을 에이전트가 자동으로 해결합니다'],
      mobile: ['모바일 테스트', '대화 옆에서 iOS와 Android 앱을 테스트하세요'],
      schedule: ['검토 예약', '매일 아침 새 커밋 검토를 맡기세요'],
      today: ['메모를 작업으로', 'Today에서 할 일을 골라 에이전트에게 맡기세요'],
      mcp: ['도구 연결', 'MCP로 Linear와 Sentry를 연결하세요'],
      repositories: ['여러 저장소에서 개발', '한 세션에서 프런트엔드와 API를 수정하세요'],
      switching: ['다른 에이전트 사용', '대화 도중 전환하거나 이전 턴에서 분기하세요'],
      usage: ['팀 사용량', '멤버와 모델별 토큰 사용량을 비교하세요'],
    },
    pricing: '요금제 비교',
    encryption: '종단 간 암호화를 켜면 승인한 기기에서만 대화와 파일을 읽을 수 있습니다',
    copyCommand: '명령 복사',
    copied: '명령을 복사했습니다',
    close: '지금 무료로 시작하세요',
    download: 'Lody 다운로드',
    allPlatforms: '모든 플랫폼',
    labels: {
      macArm: 'macOS용 다운로드',
      macIntel: 'Intel Mac',
      win: 'Windows용 다운로드',
      linux: 'Linux용 다운로드',
      ios: 'App Store에서 받기',
      android: 'Android APK',
      browser: '웹 앱 열기',
    },
  },
  es: {
    skipToContent: 'Ir al contenido principal',
    title: ['Un solo espacio', 'para tus agentes de código'],
    lead: 'Ejecuta agentes en tus equipos y pasa la sesión en curso a un compañero para que la continúe desde cualquier dispositivo',
    source: 'Cliente de código abierto en GitHub',
    acp: 'agentes ACP',
    workspace:
      'En Lody, un agente añade el guardado automático y prueba la recuperación de borradores. Una compañera pide un indicador de guardado.',
    agents: 'Usa tu suscripción o tu clave de API',
    billing: 'Lody no añade recargos al precio de los tokens',
    connect: 'Conectar equipo',
    devices: {
      alt: 'Cuatro equipos conectados. Se ha elegido el Mac mini con un uso de CPU del 6 %',
      title: 'Aprovecha los equipos libres',
      body: 'Consulta el uso de CPU y memoria y el espacio libre en disco. Con Lody CLI puedes dirigir agentes en cada equipo desde la terminal o tu CI',
      link: 'Cómo funciona el cifrado de extremo a extremo',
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
    team: {
      link: 'Cómo compartir una sesión',
      title: 'Retoma el trabajo de un compañero',
      body: 'Retoma la sesión con el chat y los cambios sin confirmar en el mismo árbol de trabajo',
      session: 'Sigue desde el móvil',
      diff: 'Revisa los cambios de cada turno y comenta cualquier línea',
      preview: {
        title: 'Revisad juntos la vista previa',
        body: 'Selecciona un elemento y envía tu comentario al agente',
        link: 'Anotar la vista previa',
      },
      annotation: 'Añade la semana pasada con una línea discontinua',
      permissions: {
        title: 'Privado por defecto',
        body: 'Elige lectura o edición. También podrían verse otras sesiones del mismo equipo',
        link: 'Permisos del equipo',
      },
    },
    workflow: {
      title: 'Mientras trabajan tus agentes',
      previous: 'Funciones anteriores',
      next: 'Funciones siguientes',
      inspect: 'Ampliar captura',
      dismiss: 'Cerrar vista previa',
      worktrees: [
        'Trabajo en paralelo',
        'Separa los árboles de trabajo o comparte uno para revisar',
      ],
      roles: ['Llama a un revisor', 'Usa @reviewer para aplicar las reglas del equipo'],
      github: ['Controles de GitHub', 'Pide al agente que corrija los fallos del PR'],
      inbox: ['Inbox', 'Consulta las tareas en curso y las solicitudes de aprobación'],
      genui: [
        'GenUI',
        'Ajusta el intervalo de guardado con un control que el agente crea en el chat',
      ],
      automation: [
        'Lody Automation',
        'Deja que el agente corrija fallos de CI y resuelva conflictos de fusión',
      ],
      mobile: ['Pruebas móviles', 'Prueba iOS o Android junto al chat'],
      schedule: ['Revisiones programadas', 'Encarga la revisión de cambios cada mañana'],
      today: ['De notas a tareas', 'Asigna al agente una tarea de Today'],
      mcp: ['Conecta tus herramientas', 'Conecta Linear y Sentry por MCP'],
      repositories: ['Varios repositorios', 'Edita el frontend y la API en una sesión'],
      switching: [
        'Prueba otro agente',
        'Cambia de agente o bifurca el chat desde un turno anterior',
      ],
      usage: ['Consumo del equipo', 'Compara los tokens por persona y modelo'],
    },
    pricing: 'Comparar planes',
    encryption:
      'Con el cifrado de extremo a extremo, solo los dispositivos autorizados pueden leer chats y archivos',
    copyCommand: 'Copiar comando',
    copied: 'Comando copiado',
    close: 'Empieza gratis',
    download: 'Descargar Lody',
    allPlatforms: 'Todas las plataformas',
    labels: {
      macArm: 'Descargar para macOS',
      macIntel: 'Mac Intel',
      win: 'Descargar para Windows',
      linux: 'Descargar para Linux',
      ios: 'App Store',
      android: 'Android APK',
      browser: 'Abrir app web',
    },
  },
  fr: {
    skipToContent: 'Aller au contenu principal',
    title: ['Un seul espace', 'pour vos agents de code'],
    lead: 'Lancez vos agents sur vos machines et passez le relais à un collègue en pleine session, sur n’importe quel appareil',
    source: 'Client open source sur GitHub',
    acp: 'agents ACP',
    workspace:
      'Dans Lody, l’agent ajoute la sauvegarde automatique des brouillons et teste leur restauration. Une collègue propose un indicateur de sauvegarde.',
    agents: 'Utilisez votre abonnement ou votre clé API',
    billing: 'Lody ne majore pas le prix des tokens',
    connect: 'Connecter une machine',
    devices: {
      alt: 'Quatre machines connectées. Le Mac mini sélectionné utilise 6 % de son processeur',
      title: 'Profitez des machines disponibles',
      body: 'Vérifiez la charge CPU, la mémoire et l’espace disque libre. Pilotez les agents de chaque machine via Lody CLI depuis le terminal ou votre CI',
      link: 'Le chiffrement de bout en bout',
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
    team: {
      link: 'Partager une session en équipe',
      title: 'Passez le relais à votre équipe',
      body: 'Reprenez la session avec la conversation et les changements non commités dans le même arbre de travail',
      session: 'Continuez sur votre téléphone',
      diff: 'Vérifiez chaque diff et commentez une ligne de code',
      preview: {
        title: 'Vérifiez ensemble l’aperçu en direct',
        body: 'Sélectionnez un élément et envoyez votre remarque à l’agent',
        link: 'Annoter un aperçu',
      },
      annotation: 'Ajoute la semaine dernière en pointillés',
      permissions: {
        title: 'Privé par défaut',
        body: 'Choisissez la lecture ou la modification. D’autres sessions de la machine peuvent aussi être visibles',
        link: 'Droits de l’équipe',
      },
    },
    workflow: {
      title: 'Pendant que vos agents travaillent',
      previous: 'Fonctions précédentes',
      next: 'Fonctions suivantes',
      inspect: 'Agrandir la capture',
      dismiss: 'Fermer l’aperçu',
      worktrees: [
        'Travail en parallèle',
        'Isolez les tâches ou partagez un arbre de travail pour la revue',
      ],
      roles: ['Appelez un relecteur', 'Avec @reviewer, appliquez les critères de l’équipe'],
      github: ['Vérifications GitHub', 'Demandez à l’agent de corriger les échecs de CI'],
      inbox: ['Inbox', 'Retrouvez les tâches en cours et les demandes à approuver'],
      genui: [
        'GenUI',
        'Réglez la fréquence des sauvegardes avec un curseur créé par l’agent dans le chat',
      ],
      automation: [
        'Lody Automation',
        'Laissez l’agent corriger les échecs de CI et résoudre les conflits de fusion',
      ],
      mobile: ['Tests mobiles', 'Testez iOS ou Android à côté du chat'],
      schedule: ['Revues planifiées', 'Faites relire les commits chaque matin'],
      today: ['Des notes aux tâches', 'Confiez une tâche de Today à un agent'],
      mcp: ['Connectez vos outils', 'Reliez Linear et Sentry via MCP'],
      repositories: ['Plusieurs dépôts', 'Modifiez le frontend et l’API dans une session'],
      switching: ['Essayez un autre agent', 'Changez d’agent ou repartez d’un échange précédent'],
      usage: ['Consommation de l’équipe', 'Comparez les tokens par membre et par modèle'],
    },
    pricing: 'Comparer les offres',
    encryption:
      'Avec le chiffrement de bout en bout, seuls les appareils autorisés peuvent lire les conversations et les fichiers',
    copyCommand: 'Copier la commande',
    copied: 'Commande copiée',
    close: 'Commencez gratuitement',
    download: 'Télécharger',
    allPlatforms: 'Toutes les plateformes',
    labels: {
      macArm: 'Télécharger pour macOS',
      macIntel: 'Mac Intel',
      win: 'Télécharger pour Windows',
      linux: 'Télécharger pour Linux',
      ios: 'App Store',
      android: 'Android APK',
      browser: "Ouvrir l'app web",
    },
  },
  ru: {
    skipToContent: 'Перейти к основному содержимому',
    title: ['Ваши ИИ-агенты', 'в одном пространстве'],
    lead: 'Запускайте агентов на своих компьютерах и передавайте сеанс коллеге, даже если у него под рукой только телефон',
    source: 'Открытый код клиента на GitHub',
    acp: 'агенты ACP',
    workspace:
      'В Lody агент добавил автосохранение и проверил восстановление черновика. Коллега предлагает показывать статус сохранения.',
    agents: 'Используйте свою подписку или API-ключ',
    billing: 'Lody не делает наценку на токены',
    connect: 'Подключить машину',
    devices: {
      alt: 'Из четырёх подключённых машин выбран Mac mini с загрузкой процессора 6 %',
      title: 'Задействуйте свободные машины',
      body: 'Проверьте загрузку процессора, память и место на диске. Управляйте агентами на подключённых машинах через Lody CLI из терминала или CI',
      link: 'Как устроено сквозное шифрование',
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
    team: {
      link: 'Как поделиться сессией',
      title: 'Передайте работу коллеге',
      body: 'Продолжайте сеанс с историей диалога и всеми изменениями в том же рабочем дереве',
      session: 'Продолжайте с телефона',
      diff: 'Проверяйте изменения за каждый ход и комментируйте строки',
      preview: {
        title: 'Проверьте страницу вместе',
        body: 'Выберите элемент страницы и отправьте замечание агенту',
        link: 'Как отметить элемент',
      },
      annotation: 'Покажи прошлую неделю пунктиром',
      permissions: {
        title: 'По умолчанию доступ только у вас',
        body: 'Выберите чтение или правку. Другие сеансы на этой машине тоже могут стать видны команде',
        link: 'Права команды',
      },
    },
    workflow: {
      title: 'Пока агенты работают',
      previous: 'Предыдущие функции',
      next: 'Следующие функции',
      inspect: 'Увеличить снимок',
      dismiss: 'Закрыть просмотр',
      worktrees: [
        'Параллельная работа',
        'У каждой задачи своё дерево, для ревью можно взять общее',
      ],
      roles: ['Вызов ревьюера', 'Упомяните @reviewer для проверки по правилам команды'],
      github: ['Проверки GitHub', 'Поручите агенту исправить ошибки CI в PR'],
      inbox: ['Inbox', 'Следите за активными задачами и запросами на одобрение'],
      genui: [
        'GenUI',
        'Настройте интервал автосохранения с помощью ползунка, который агент создаст в чате',
      ],
      automation: [
        'Lody Automation',
        'Доверьте агенту исправление ошибок CI и разрешение конфликтов слияния',
      ],
      mobile: ['Мобильные тесты', 'Проверяйте iOS и Android рядом с чатом'],
      schedule: ['Ревью по расписанию', 'Поручите агенту проверять коммиты каждое утро'],
      today: ['От заметок к задачам', 'Передайте агенту задачу из Today'],
      mcp: ['Подключение сервисов', 'Подключите Linear и Sentry через MCP'],
      repositories: ['Несколько репозиториев', 'Меняйте интерфейс и API в одном сеансе'],
      switching: ['Другой агент', 'Смените агента или создайте ветку с прошлого хода'],
      usage: ['Расход токенов', 'Сравните расход по участникам и моделям'],
    },
    pricing: 'Сравнить тарифы',
    encryption:
      'При сквозном шифровании только одобренные устройства могут читать переписку и файлы',
    copyCommand: 'Скопировать команду',
    copied: 'Команда скопирована',
    close: 'Начните бесплатно',
    download: 'Скачать Lody',
    allPlatforms: 'Все платформы',
    labels: {
      macArm: 'Скачать для macOS',
      macIntel: 'Intel Mac',
      win: 'Скачать для Windows',
      linux: 'Скачать для Linux',
      ios: 'App Store',
      android: 'Android APK',
      browser: 'В браузере',
    },
  },
};
