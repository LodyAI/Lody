import type { SiteLocale } from '@site/src/site-pages/shared';

export type SorbetDiagramsCopy = {
  ui: {
    pauseLabel: string;
    playLabel: string;
  };
  harness: {
    ariaLabel: string;
    caption: string;
    calloutTop: string;
    blocks: [
      { title: string; detail: string },
      { title: string; detail: string },
      { title: string; detail: string },
      { title: string; detail: string },
    ];
    kernelTitle: string;
    kernelSub: string;
    kernelNote: string;
    piTitle: string;
    piSub: string;
  };
  promptCache: {
    ariaLabel: string;
    caption: string;
    phases: [string, string, string];
    windowLabel: string;
    prefixLabel: string;
    prefixSub: string;
    cacheHitTag: string;
    historyRawLabel: string;
    historyCompactLabel: string;
    deltaLabel: string;
    deltaStates: [string, string, string];
    hashLabel: string;
    journalTitle: string;
    journalSub: string;
    stateTitle: string;
    stateSub: string;
    phaseNotes: [string, string, string];
  };
  topology: {
    ariaLabel: string;
    caption: string;
    fabricLabel: string;
    items: [
      { title: string; sub: string; nodeA: string; nodeB: string },
      { title: string; sub: string; root: string; channel: string },
      { title: string; sub: string; left: string; right: string; link: string },
      { title: string; sub: string; center: string; devices: [string, string, string, string] },
    ];
  };
  pluginBoundary: {
    ariaLabel: string;
    caption: string;
    sources: [
      { title: string; sub: string },
      { title: string; sub: string },
      { title: string; sub: string },
    ];
    boundaryTitle: string;
    gates: [string, string, string, string];
    loopTitle: string;
    loopSteps: [string, string, string, string];
    blockedLabel: string;
    blockedSub: string;
  };
  threeModes: {
    ariaLabel: string;
    caption: string;
    modes: [
      { index: string; title: string; spec: string; lines: [string, string] },
      { index: string; title: string; spec: string; lines: [string, string] },
      { index: string; title: string; spec: string; lines: [string, string] },
    ];
    kernelTitle: string;
    kernelSub: string;
  };
};

const zhCopy: SorbetDiagramsCopy = {
  ui: {
    pauseLabel: '暂停动画',
    playLabel: '播放动画',
  },
  harness: {
    ariaLabel: 'Sorbet 分层手绘架构图',
    caption:
      '站在 Pi 共识层之上，Sorbet 内核保持薄且无 UI 绑定；四块真实工程硬基建全部解耦为独立包，按需取用。',
    calloutTop: '独立解耦积木 — 拿走任意一块，不用背整套重框架',
    blocks: [
      { title: 'Prompt Cache', detail: '前缀隔离 · Named State Δ' },
      { title: '上下文生命周期', detail: '智能压缩 · 恢复 · 裁剪' },
      { title: '权限与 OS 沙箱', detail: '审批门禁 · 子进程回收' },
      { title: '原生可观测性', detail: 'OTLP · Observatory · /doctor' },
    ],
    kernelTitle: 'Sorbet Headless 内核',
    kernelSub: 'Append-only Journal  ·  Unit 存储',
    kernelNote: '退出可恢复 · 切设备接管 · 半途纠偏',
    piTitle: 'Pi 行业共识层',
    piSub: '模型接入  ·  认证  ·  流式交互',
  },
  promptCache: {
    ariaLabel: 'Prompt Cache 保护与 Named State 增量投影示意图',
    caption:
      '上下文投影层将固定前缀、可折叠历史与 Named State 尾部 Δ 严格分区：历史再长也能自动摘要压缩，前缀缓存命中与实时自我感知始终同时在线。',
    phases: ['稳态命中', '历史自动折叠', '状态增量 Δ'],
    windowLabel: 'CONTEXT PROJECTION BUFFER',
    prefixLabel: 'Frozen Prefix',
    prefixSub: 'System · Tools · Rules',
    cacheHitTag: 'KV CACHE HIT',
    historyRawLabel: 'Turns 1–12（增长中）',
    historyCompactLabel: 'Summary + T13–14',
    deltaLabel: 'Named State Δ',
    deltaStates: ['cwd · branch: main', 'cwd · 历史已折叠', 'git +3 · task #2 Δ'],
    hashLabel: 'PREFIX HASH LOCKED · 0x9A4F',
    journalTitle: 'Append-only Journal',
    journalSub: '完整轮次与审批账本（永不丢失）',
    stateTitle: 'Named State 实时感知',
    stateSub: '仅下发尾部 Δ 差异，不破坏前缀',
    phaseNotes: [
      '固定前缀保持只读哈希不变，每轮请求直接复用 KV Cache',
      '触发预算上限或缓存到期时，仅折叠中间历史区，前缀与实时状态零受扰',
      '工作区或任务状态变化时，只向尾部追加轻量 Δ，Agent 自我感知永不断线',
    ],
  },
  topology: {
    ariaLabel: 'Sorbet 自治 Unit 支持的四种协作拓扑手绘图',
    caption:
      '基于自治 Unit 与持久化通信边界，Sorbet 不对上层形态设限——单机、多 Agent 树、跨机沙箱与多端接力共享同一套底座。',
    fabricLabel: '同一底座：自治 Unit + 持久化 Journal 通信边界',
    items: [
      {
        title: '① 本地单会话',
        sub: '编辑器 / 终端直连，轻量可恢复',
        nodeA: 'Editor',
        nodeB: 'Unit',
      },
      {
        title: '② Sub-agent 树与频道',
        sub: '@sorbetai/team-channel 协作',
        root: 'Parent',
        channel: '#team-channel',
      },
      {
        title: '③ 跨机流水线',
        sub: '本地思考，远端或云沙箱执行',
        left: '本地思考',
        right: '云端沙箱',
        link: '远程执行',
      },
      {
        title: '④ Lody 多端接力',
        sub: '随时无缝接管同一份工作流',
        center: 'Live Unit',
        devices: ['桌面', '手机', '网页', 'CLI'],
      },
    ],
  },
  pluginBoundary: {
    ariaLabel: 'Sorbet 统一扩展边界与 Pi 插件兼容架构图',
    caption:
      '内置能力、Sorbet 扩展与 Pi 插件（@sorbetai/plugin-pi）全部经由同一权限、上下文与账本边界接入，绝不允许任何插件私自劫持核心主循环。',
    sources: [
      { title: '内置核心能力', sub: '同样作为普通积木接入' },
      { title: 'Sorbet 扩展', sub: '热更新 · 优雅排空' },
      { title: 'Pi 插件生态', sub: '@sorbetai/plugin-pi' },
    ],
    boundaryTitle: 'UNIFIED BOUNDARY',
    gates: ['权限门禁', '上下文投影', 'Append-only 账本', '优雅排空'],
    loopTitle: 'Sorbet Core Main Loop',
    loopSteps: ['输入', '投影', '推理', '工具与落盘'],
    blockedLabel: '禁止绕过',
    blockedSub: '不可劫持主循环',
  },
  threeModes: {
    ariaLabel: '一套 Sorbet 内核的三种拿走即用方式架构图',
    caption:
      '同一套 MIT 开源 Sorbet 内核，既可以直接作为 Lody Agent 开箱即用，也能通过 ACP 接入任意编辑器，或通过 Node.js SDK 嵌入自有产品。',
    modes: [
      {
        index: '01',
        title: 'Lody Agent（GA）',
        spec: 'macOS · Win · Linux · iOS · Android',
        lines: ['内置 Sorbet 官方引擎', 'ACP 兼容 Claude Code / Codex / OpenCode'],
      },
      {
        index: '02',
        title: 'ACP 协议接入',
        spec: 'npx @sorbetai/acp',
        lines: ['轻量 Rust Connector + 共享后台服务', '任意支持 ACP 的客户端（Node 22.22+）'],
      },
      {
        index: '03',
        title: 'Node.js SDK',
        spec: '@sorbetai/node-agent',
        lines: ['createNodeAgent() 几行代码拉起', '内置 workspace-write 沙箱与生产基建'],
      },
    ],
    kernelTitle: 'Sorbet Harness',
    kernelSub: 'MIT · 0.1.0  ·  Journal · Prompt Cache · Named State · Sandbox · OTLP',
  },
};

const enCopy: SorbetDiagramsCopy = {
  ui: {
    pauseLabel: 'Pause animation',
    playLabel: 'Play animation',
  },
  harness: {
    ariaLabel: 'Sorbet layered architecture sketch',
    caption:
      'Built on Pi consensus, Sorbet keeps a thin UI-free kernel while decoupling four production-grade pillars into standalone packages.',
    calloutTop: 'Standalone packages — pick any piece without a heavy framework',
    blocks: [
      { title: 'Prompt Cache', detail: 'Prefix split · Named State Δ' },
      { title: 'Context Lifecycle', detail: 'Auto-compact · Resume · Trim' },
      { title: 'OS Sandbox', detail: 'Approval gate · Process reap' },
      { title: 'Observability', detail: 'OTLP · Observatory · /doctor' },
    ],
    kernelTitle: 'Sorbet Headless Kernel',
    kernelSub: 'Append-only Journal  ·  Unit Store',
    kernelNote: 'Crash resume · Handoff · Mid-run steer',
    piTitle: 'Pi Consensus Layer',
    piSub: 'Model Access  ·  Auth  ·  Streaming',
  },
  promptCache: {
    ariaLabel: 'Prompt Cache protection and Named State delta projection diagram',
    caption:
      'Context projection separates the frozen prefix, compactable history, and Named State tail Δ so cache hit rates and live self-awareness stay intact.',
    phases: ['Steady Cache Hit', 'Auto-Compact History', 'Live State Δ'],
    windowLabel: 'CONTEXT PROJECTION BUFFER',
    prefixLabel: 'Frozen Prefix',
    prefixSub: 'System · Tools · Rules',
    cacheHitTag: 'KV CACHE HIT',
    historyRawLabel: 'Turns 1–12 (growing)',
    historyCompactLabel: 'Summary + T13–14',
    deltaLabel: 'Named State Δ',
    deltaStates: ['cwd · branch: main', 'cwd · history folded', 'git +3 · task #2 Δ'],
    hashLabel: 'PREFIX HASH LOCKED · 0x9A4F',
    journalTitle: 'Append-only Journal',
    journalSub: 'Full turn & approval ledger (never lost)',
    stateTitle: 'Named State Sensors',
    stateSub: 'Tail-only Δ diffs keep prefix untouched',
    phaseNotes: [
      'The frozen prefix keeps an immutable hash so every turn hits KV Cache directly',
      'On budget cap or cache expiry, only the middle history folds — prefix stays locked',
      'Runtime state changes emit lightweight tail Δ updates, keeping self-awareness live',
    ],
  },
  topology: {
    ariaLabel: 'Arbitrary agent topologies sketch on Sorbet autonomous units',
    caption:
      'Autonomous Units and persistent boundaries impose no fixed shape — solo IDE, sub-agent trees, remote sandboxes, and multi-device Lody handoff share one core.',
    fabricLabel: 'Shared Foundation: Autonomous Unit + Persistent Journal Boundary',
    items: [
      {
        title: '① Local Single Session',
        sub: 'Editor or terminal, crash-recoverable',
        nodeA: 'Editor',
        nodeB: 'Unit',
      },
      {
        title: '② Sub-agent Tree',
        sub: 'Shared @sorbetai/team-channel',
        root: 'Parent',
        channel: '#team-channel',
      },
      {
        title: '③ Cross-Machine',
        sub: 'Reason locally, execute remotely',
        left: 'Local Think',
        right: 'Cloud Sandbox',
        link: 'Remote exec',
      },
      {
        title: '④ Lody Handoff',
        sub: 'Seamless takeover across devices',
        center: 'Live Unit',
        devices: ['Desktop', 'Mobile', 'Web', 'CLI'],
      },
    ],
  },
  pluginBoundary: {
    ariaLabel: 'Sorbet unified extension boundary and Pi plugin compatibility schematic',
    caption:
      'Built-ins, Sorbet extensions, and Pi plugins (@sorbetai/plugin-pi) all pass through one permission, context, and ledger boundary — never hijacking the core loop.',
    sources: [
      { title: 'Built-in Capabilities', sub: 'Ordinary blocks on the same API' },
      { title: 'Sorbet Extensions', sub: 'Live update · Graceful drain' },
      { title: 'Pi Plugin Ecosystem', sub: '@sorbetai/plugin-pi' },
    ],
    boundaryTitle: 'UNIFIED BOUNDARY',
    gates: ['Permissions', 'Context Scope', 'Ledger', 'Graceful Drain'],
    loopTitle: 'Sorbet Core Main Loop',
    loopSteps: ['Input', 'Project', 'Infer', 'Tool & Journal'],
    blockedLabel: 'Blocked',
    blockedSub: 'No loop hijack',
  },
  threeModes: {
    ariaLabel: 'One Sorbet kernel with three adoption modes',
    caption:
      'One MIT-licensed Sorbet engine powers Lody Agent (GA), one-command ACP editor integration, and the embeddable Node.js SDK.',
    modes: [
      {
        index: '01',
        title: 'Lody Agent (GA)',
        spec: 'macOS · Win · Linux · iOS · Android',
        lines: ['Built-in official Sorbet engine', 'ACP: Claude Code · Codex · OpenCode'],
      },
      {
        index: '02',
        title: 'ACP Protocol',
        spec: 'npx @sorbetai/acp',
        lines: ['Rust Connector + shared service', 'Any ACP editor or host (Node 22.22+)'],
      },
      {
        index: '03',
        title: 'Node.js SDK',
        spec: '@sorbetai/node-agent',
        lines: ['createNodeAgent() in a few lines', 'workspace-write sandbox included'],
      },
    ],
    kernelTitle: 'Sorbet Harness',
    kernelSub: 'MIT · 0.1.0  ·  Journal · Prompt Cache · Named State · Sandbox · OTLP',
  },
};

const zhHantCopy: SorbetDiagramsCopy = {
  ui: { pauseLabel: '暫停動畫', playLabel: '播放動畫' },
  harness: {
    ariaLabel: 'Sorbet 分層手繪架構圖',
    caption:
      '站在 Pi 共識層之上，Sorbet 核心保持薄且無 UI 綁定；四塊真實工程硬基建全部解耦為獨立套件，按需取用。',
    calloutTop: '獨立解耦積木 — 拿走任意一塊，不用背整套重型框架',
    blocks: [
      { title: 'Prompt Cache', detail: '前綴隔離 · Named State Δ' },
      { title: '上下文生命週期', detail: '智慧壓縮 · 恢復 · 裁剪' },
      { title: '權限與 OS 沙箱', detail: '審批門禁 · 子程序回收' },
      { title: '原生可觀測性', detail: 'OTLP · Observatory · /doctor' },
    ],
    kernelTitle: 'Sorbet Headless 核心',
    kernelSub: 'Append-only Journal  ·  Unit 儲存',
    kernelNote: '退出可恢復 · 切裝置接管 · 半途糾偏',
    piTitle: 'Pi 行業共識層',
    piSub: '模型接入  ·  認證  ·  串流互動',
  },
  promptCache: {
    ...zhCopy.promptCache,
    ariaLabel: 'Prompt Cache 保護與 Named State 增量投影示意圖',
    caption:
      '上下文投影層將固定前綴、可折疊歷史與 Named State 尾部 Δ 嚴格分區：歷史再長也能自動摘要壓縮，前綴快取命中與即時自我感知始終同時在線。',
    phases: ['穩態命中', '歷史自動折疊', '狀態增量 Δ'],
    historyRawLabel: 'Turns 1–12（成長中）',
    deltaStates: ['cwd · branch: main', 'cwd · 歷史已折疊', 'git +3 · task #2 Δ'],
    journalSub: '完整輪次與審批帳本（永不遺失）',
    stateTitle: 'Named State 即時感知',
    stateSub: '僅下發尾部 Δ 差異，不破壞前綴',
    phaseNotes: [
      '固定前綴保持唯讀雜湊不變，每輪請求直接複用 KV Cache',
      '觸發預算上限或快取到期時，僅折疊中間歷史區，前綴與即時狀態零受擾',
      '工作區或任務狀態變化時，只向尾部追加輕量 Δ，Agent 自我感知永不斷線',
    ],
  },
  topology: {
    ...zhCopy.topology,
    ariaLabel: 'Sorbet 自治 Unit 支援的四種協作拓撲手繪圖',
    caption:
      '基於自治 Unit 與持久化通訊邊界，Sorbet 不對上層形態設限——單機、多 Agent 樹、跨機沙箱與多端接力共享同一套底座。',
    fabricLabel: '同一底座：自治 Unit + 持久化 Journal 通訊邊界',
    items: [
      {
        title: '① 本機單會話',
        sub: '編輯器 / 終端直連，輕量可恢復',
        nodeA: 'Editor',
        nodeB: 'Unit',
      },
      {
        title: '② Sub-agent 樹與頻道',
        sub: '@sorbetai/team-channel 協作',
        root: 'Parent',
        channel: '#team-channel',
      },
      {
        title: '③ 跨機流水線',
        sub: '本機思考，遠端或雲沙箱執行',
        left: '本機思考',
        right: '雲端沙箱',
        link: '遠端執行',
      },
      {
        title: '④ Lody 多端接力',
        sub: '隨時無縫接管同一份工作流',
        center: 'Live Unit',
        devices: ['桌面', '手機', '網頁', 'CLI'],
      },
    ],
  },
  pluginBoundary: {
    ...zhCopy.pluginBoundary,
    ariaLabel: 'Sorbet 統一擴充邊界與 Pi 外掛相容架構圖',
    caption:
      '內建能力、Sorbet 擴充與 Pi 外掛（@sorbetai/plugin-pi）全部經由同一權限、上下文與帳本邊界接入，絕不允許任何外掛私自劫持核心主迴圈。',
    sources: [
      { title: '內建核心能力', sub: '同樣作為普通積木接入' },
      { title: 'Sorbet 擴充', sub: '熱更新 · 優雅排空' },
      { title: 'Pi 外掛生態', sub: '@sorbetai/plugin-pi' },
    ],
    gates: ['權限門禁', '上下文投影', 'Append-only 帳本', '優雅排空'],
    loopSteps: ['輸入', '投影', '推論', '工具與落盤'],
    blockedLabel: '禁止繞過',
    blockedSub: '不可劫持主迴圈',
  },
  threeModes: {
    ...zhCopy.threeModes,
    ariaLabel: '一套 Sorbet 核心的三種拿走即用方式架構圖',
    caption:
      '同一套 MIT 開源 Sorbet 核心，既可以直接作為 Lody Agent 開箱即用，也能透過 ACP 接入任意編輯器，或透過 Node.js SDK 嵌入自有產品。',
    modes: [
      {
        index: '01',
        title: 'Lody Agent（GA）',
        spec: 'macOS · Win · Linux · iOS · Android',
        lines: ['內建 Sorbet 官方引擎', 'ACP 相容 Claude Code / Codex / OpenCode'],
      },
      {
        index: '02',
        title: 'ACP 協定接入',
        spec: 'npx @sorbetai/acp',
        lines: ['輕量 Rust Connector + 共享背景服務', '任意支援 ACP 的用戶端（Node 22.22+）'],
      },
      {
        index: '03',
        title: 'Node.js SDK',
        spec: '@sorbetai/node-agent',
        lines: ['createNodeAgent() 幾行程式碼拉起', '內建 workspace-write 沙箱與生產基建'],
      },
    ],
  },
};

const jaCopy: SorbetDiagramsCopy = {
  ...enCopy,
  ui: { pauseLabel: 'アニメーションを一時停止', playLabel: 'アニメーションを再生' },
  harness: {
    ...enCopy.harness,
    caption: 'Pi コンセンサス層の上に薄いヘッドレスカーネルと 4 つの疎結合パッケージを配置。',
    calloutTop: '独立パッケージ — 重いフレームワーク不要で必要な部品だけ採用',
  },
  promptCache: {
    ...enCopy.promptCache,
    caption:
      '固定プレフィックス・圧縮可能な履歴・Named State の Δ 差分を分離し、キャッシュ命中率と自己認識を両立します。',
    phases: ['キャッシュ命中', '履歴の自動圧縮', '状態差分 Δ'],
  },
  topology: {
    ...enCopy.topology,
    caption:
      '自律 Unit と永続境界の上に、ローカル単体・サブエージェント木・クロスホスト・Lody マルチデバイス引き継ぎを自在に構成。',
  },
  pluginBoundary: {
    ...enCopy.pluginBoundary,
    caption:
      '組み込み機能・Sorbet 拡張・Pi プラグインを単一境界へ写像し、コアのメインループ乗っ取りを遮断します。',
  },
  threeModes: {
    ...enCopy.threeModes,
    caption:
      '1 つの MIT Sorbet エンジンで、Lody Agent (GA)・ACP 接続・Node.js SDK の 3 形態に対応します。',
  },
};

const koCopy: SorbetDiagramsCopy = {
  ...enCopy,
  ui: { pauseLabel: '애니메이션 일시정지', playLabel: '애니메이션 재생' },
  harness: {
    ...enCopy.harness,
    caption: 'Pi 합의 계층 위에 얇은 헤드리스 커널과 4개의 독립 패키지를 분리해 구성했습니다.',
    calloutTop: '독립 패키지 — 무거운 프레임워크 없이 필요한 블록만 선택',
  },
  promptCache: {
    ...enCopy.promptCache,
    caption:
      '고정 프리픽스, 압축 가능한 히스토리, Named State Δ 꼬리를 분리해 캐시 적중률과 실시간 자기 인식을 동시에 유지합니다.',
    phases: ['캐시 적중', '히스토리 자동 압축', '상태 증분 Δ'],
  },
  topology: {
    ...enCopy.topology,
    caption:
      '자율 Unit과 영속 경계 위에서 로컬 단일 세션, 서브에이전트 트리, 원격 샌드박스, Lody 멀티 디바이스 인계를 자유롭게 구성합니다.',
  },
  pluginBoundary: {
    ...enCopy.pluginBoundary,
    caption:
      '내장 기능, Sorbet 확장, Pi 플러그인 모두 단일 경계를 통과하며 코어 메인 루프 탈취를 차단합니다.',
  },
  threeModes: {
    ...enCopy.threeModes,
    caption:
      '하나의 MIT Sorbet 엔진으로 Lody Agent(GA), ACP 프로토콜 연동, Node.js SDK 임베딩을 모두 제공합니다.',
  },
};

const esCopy: SorbetDiagramsCopy = {
  ...enCopy,
  ui: { pauseLabel: 'Pausar animación', playLabel: 'Reproducir animación' },
  harness: {
    ...enCopy.harness,
    caption:
      'Sobre el consenso de Pi, Sorbet mantiene un núcleo ligero y desacopla cuatro pilares de producción en paquetes independientes.',
  },
  promptCache: {
    ...enCopy.promptCache,
    caption:
      'La proyección separa prefijo inmutable, historial compactable y deltas Δ de Named State para mantener caché y conciencia en vivo.',
    phases: ['Caché estable', 'Compactación', 'Delta Δ en vivo'],
  },
  topology: {
    ...enCopy.topology,
    caption:
      'Units autónomas y fronteras persistentes permiten sesión local, árboles de subagentes, ejecución remota y traspaso en Lody.',
  },
  pluginBoundary: {
    ...enCopy.pluginBoundary,
    caption:
      'Capacidades integradas, extensiones Sorbet y plugins Pi pasan por una frontera unificada sin secuestrar el bucle principal.',
  },
  threeModes: {
    ...enCopy.threeModes,
    caption:
      'Un mismo motor Sorbet bajo MIT impulsa Lody Agent (GA), clientes ACP en una línea y el SDK de Node.js.',
  },
};

const frCopy: SorbetDiagramsCopy = {
  ...enCopy,
  ui: { pauseLabel: 'Mettre en pause', playLabel: 'Lancer l’animation' },
  harness: {
    ...enCopy.harness,
    caption:
      'Au-dessus du consensus Pi, Sorbet garde un noyau fin et découple quatre briques de production en paquets indépendants.',
  },
  promptCache: {
    ...enCopy.promptCache,
    caption:
      'La projection isole préfixe figé, historique compactable et deltas Δ Named State pour préserver cache et perception temps réel.',
    phases: ['Cache actif', 'Compactage auto', 'Delta Δ en direct'],
  },
  topology: {
    ...enCopy.topology,
    caption:
      'Units autonomes et frontière persistante supportent session locale, arbre de sous-agents, sandbox distante et relais Lody.',
  },
  pluginBoundary: {
    ...enCopy.pluginBoundary,
    caption:
      'Fonctions intégrées, extensions Sorbet et plugins Pi traversent une frontière unifiée sans jamais détourner la boucle cœur.',
  },
  threeModes: {
    ...enCopy.threeModes,
    caption:
      'Un seul moteur Sorbet (MIT) alimente Lody Agent (GA), l’intégration ACP en une commande et le SDK Node.js.',
  },
};

const ruCopy: SorbetDiagramsCopy = {
  ...enCopy,
  ui: { pauseLabel: 'Пауза', playLabel: 'Запуск' },
  harness: {
    ...enCopy.harness,
    caption:
      'Поверх консенсуса Pi ядро Sorbet остаётся тонким, а четыре продакшен-модуля вынесены в независимые пакеты.',
  },
  promptCache: {
    ...enCopy.promptCache,
    caption:
      'Проекция разделяет неизменяемый префикс, сжимаемую историю и хвостовые дельты Δ Named State, сохраняя кэш и самоосознание.',
    phases: ['Попадание в кэш', 'Сжатие истории', 'Дельта Δ'],
  },
  topology: {
    ...enCopy.topology,
    caption:
      'Автономные Unit и персистентная граница поддерживают локальную сессию, дерево субагентов, удалённую песочницу и Lody.',
  },
  pluginBoundary: {
    ...enCopy.pluginBoundary,
    caption:
      'Встроенные модули, расширения Sorbet и плагины Pi проходят через единую границу без перехвата главного цикла.',
  },
  threeModes: {
    ...enCopy.threeModes,
    caption:
      'Один движок Sorbet (MIT) питает Lody Agent (GA), подключение по ACP и встраиваемый Node.js SDK.',
  },
};

const copyByLocale: Record<SiteLocale, SorbetDiagramsCopy> = {
  zh: zhCopy,
  en: enCopy,
  'zh-hant': zhHantCopy,
  ja: jaCopy,
  ko: koCopy,
  es: esCopy,
  fr: frCopy,
  ru: ruCopy,
};

export function getSorbetDiagramsCopy(locale: SiteLocale = 'zh'): SorbetDiagramsCopy {
  return copyByLocale[locale] ?? enCopy;
}
