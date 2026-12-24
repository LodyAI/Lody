import type { DiagramLocale } from './acp-roost-shell';

export type AcpRoostDiagramCopy = {
  d0: {
    aria: string;
    clientTitle: string;
    clientSub: string;
    promptSignal: string;
    diffSignal: string;
  };
  d1: {
    aria: string;
    devMachine: string;
    colleague: string;
    phone: string;
    diffSignal: string;
    askSignal: string;
  };
  d1b: {
    aria: string;
    phone: string;
    colleague: string;
    crdtState: string;
    devMachine: string;
    localAcp: string;
    flaky: string;
    promptSignal: string;
    approveSignal: string;
    diffSignal: string;
  };
  d2a: {
    aria: string;
    memberA: string;
    memberB: string;
    server: string;
    offline: string;
  };
  d2: {
    aria: string;
    gitTitle: string;
    crdtTitle: string;
    offline: string;
    syncing: string;
    same: string;
  };
  d3: {
    aria: string;
    tradTitle: string;
    tradServer: string;
    crdtTitle: string;
    relay: string;
    localA: string;
    localB: string;
  };
  d3b: {
    aria: string;
    blobTitle: string;
    crdtTitle: string;
    deviceA: string;
    deviceB: string;
    server: string;
    relay: string;
  };
  d4: {
    aria: string;
    docTitle: string;
    chatTitle: string;
  };
  d4b: {
    aria: string;
    docTitle: string;
    phone: string;
    memory: string;
    screen: string;
  };
  d4c: {
    aria: string;
    linearTitle: string;
    treeTitle: string;
    duplicateTag: string;
  };
  d5: {
    aria: string;
    crdtLabel: string;
    roostLabel: string;
    create: string;
    append: string;
    seal: string;
  };
  d6: {
    aria: string;
    deviceA: string;
    deviceB: string;
  };
  d7: {
    aria: string;
    fullLabel: string;
    roostLabel: string;
  };
  d7a: {
    aria: string;
    deviceA: string;
    deviceB: string;
    encrypt: string;
    verify: string;
    relay: string;
    lan: string;
  };
  d7b: {
    aria: string;
    openTitle: string;
    memTitle: string;
    loro: string;
    roost: string;
  };
  d8: {
    aria: string;
    clients: string;
    loroTitle: string;
    loroDesc: string;
    roostTitle: string;
    roostDesc: string;
    syncLine: string;
    hostA: string;
    hostB: string;
    localAcp: string;
  };
};

const ZH: AcpRoostDiagramCopy = {
  d0: {
    aria: '客户端通过 ACP 连接 Claude Code、Codex 和 Antigravity 等不同 Coding Agent',
    clientTitle: '客户端',
    clientSub: 'Lody / 编辑器',
    promptSignal: '指令',
    diffSignal: 'Diff',
  },
  d1: {
    aria: '同一个 ACP 会话在开发机、同事电脑和手机之间流转',
    devMachine: '开发机',
    colleague: '同事电脑',
    phone: '手机',
    diffSignal: 'Diff',
    askSignal: '确认',
  },
  d1b: {
    aria: '手机与同事电脑通过 CRDT 队列驱动开发机 Daemon 和本地 ACP，弱网抖动不丢指令',
    phone: '手机',
    colleague: '同事电脑',
    crdtState: 'CRDT 状态',
    devMachine: '开发机',
    localAcp: '本地 ACP',
    flaky: '弱网',
    promptSignal: '指令',
    approveSignal: '允许',
    diffSignal: 'Diff',
  },
  d2a: {
    aria: '演示成员 A 在线编辑文档的同时成员 B 离线编辑同一行，重连提交后在中心服务器发生冲突',
    memberA: '成员 A',
    memberB: '成员 B',
    server: '中心服务器',
    offline: '离线',
  },
  d2: {
    aria: '对比 Git 离线并发修改产生冲突停下与 CRDT 自动交换操作合并一致',
    gitTitle: 'Git',
    crdtTitle: 'CRDT',
    offline: '离线',
    syncing: '同步',
    same: '一致',
  },
  d3: {
    aria: '对比传统中心服务器与 CRDT 加云端中继',
    tradTitle: '传统中心服务器',
    tradServer: '中心服务器',
    crdtTitle: 'CRDT + 云端中继',
    relay: '云端中继',
    localA: '设备 A',
    localB: '设备 B',
  },
  d3b: {
    aria: '对比整块密文上传导致服务器无法合并而覆盖丢失，与加密 CRDT 增量盲转后双端自动合并为一致状态',
    blobTitle: '整块加密上传',
    crdtTitle: 'CRDT 密文增量',
    deviceA: '设备 A',
    deviceB: '设备 B',
    server: '服务器',
    relay: '云端中继',
  },
  d4: {
    aria: '文档 CRDT 的字符级光标插删与 AI 对话的单向逐轮追加对比',
    docTitle: '文档 CRDT',
    chatTitle: 'AI 对话',
  },
  d4b: {
    aria: '文档型 CRDT 必须整份下载并完整载入手机内存后，屏幕才能显示最新一页消息',
    docTitle: '文档 CRDT',
    phone: '手机',
    memory: '内存',
    screen: '屏幕',
  },
  d4c: {
    aria: '对比文档型 CRDT 分叉时只能复制整份前置历史与预期中共享前置轮次直接长出平行分支的结构',
    linearTitle: '文档 CRDT',
    treeTitle: '预期中的分叉结构',
    duplicateTag: '×2 整份复制',
  },
  d5: {
    aria: '对比通用 CRDT 永久保留逐操作元数据与 Roost 单写入者 Create、Append 后 Seal 封存成只读块',
    crdtLabel: '通用 CRDT',
    roostLabel: 'Roost',
    create: 'Create',
    append: 'Append',
    seal: 'Seal',
  },
  d6: {
    aria: 'Roost 内容寻址哈希树：两台离线设备基于同一父哈希分叉，同步后自然挂在同一棵树下并沿哈希链校验',
    deviceA: '设备 A',
    deviceB: '设备 B',
  },
  d7: {
    aria: '一万轮长历史下，全量快照从头拉取与 Roost 只拉末尾按需向前加载对比',
    fullLabel: '全量快照',
    roostLabel: 'Roost',
  },
  d7a: {
    aria: 'Roost 本地存储加密与传输解耦：密文可经云端中继或局域网 P2P 到达对端，解密验哈希后合入本地树',
    deviceA: '设备 A',
    deviceB: '设备 B',
    encrypt: '加密',
    verify: '解密 · 验哈希',
    relay: '云端中继',
    lan: '局域网 P2P',
  },
  d7b: {
    aria: '对比 100、1,000、10,000 条消息下 Loro 与 Roost 0.5.0 的本地打开耗时与内存净增',
    openTitle: '本地打开耗时',
    memTitle: '打开内存净增',
    loro: 'Loro',
    roost: 'Roost',
  },
  d8: {
    aria: 'Lody 的 Loro 与 Roost 分层架构',
    clients: '桌面端  ·  iOS / Android  ·  Web',
    loroTitle: 'Loro',
    loroDesc: '项目目录 · 消息队列 · 审批 · Diff 评论 · 配置',
    roostTitle: 'Roost',
    roostDesc: '流式 Turn · 哈希封存 · 对话分支树 · 按需分页',
    syncLine: '端到端加密同步 · 云端中继 / 局域网 P2P',
    hostA: 'MacBook Pro',
    hostB: 'Linux · build-01',
    localAcp: '本地 ACP',
  },
};

const ZH_HANT: AcpRoostDiagramCopy = {
  d0: {
    aria: '用戶端透過 ACP 連接 Claude Code、Codex 與 Antigravity 等不同 Coding Agent',
    clientTitle: '用戶端',
    clientSub: 'Lody / 編輯器',
    promptSignal: '指令',
    diffSignal: 'Diff',
  },
  d1: {
    aria: '同一個 ACP 工作階段在開發機、同事電腦和手機之間流轉',
    devMachine: '開發機',
    colleague: '同事電腦',
    phone: '手機',
    diffSignal: 'Diff',
    askSignal: '確認',
  },
  d1b: {
    aria: '手機與同事電腦透過 CRDT 佇列驅動開發機 Daemon 和本機 ACP，弱網抖動不丟指令',
    phone: '手機',
    colleague: '同事電腦',
    crdtState: 'CRDT 狀態',
    devMachine: '開發機',
    localAcp: '本機 ACP',
    flaky: '弱網',
    promptSignal: '指令',
    approveSignal: '允許',
    diffSignal: 'Diff',
  },
  d2a: {
    aria: '演示成員 A 在線編輯文件的同時成員 B 離線編輯同一行，重連提交後在中心伺服器發生衝突',
    memberA: '成員 A',
    memberB: '成員 B',
    server: '中心伺服器',
    offline: '離線',
  },
  d2: {
    aria: '對比 Git 離線並發修改產生衝突停下與 CRDT 自動交換操作合併一致',
    gitTitle: 'Git',
    crdtTitle: 'CRDT',
    offline: '離線',
    syncing: '同步',
    same: '一致',
  },
  d3: {
    aria: '對比傳統中心伺服器與 CRDT 加雲端中繼',
    tradTitle: '傳統中心伺服器',
    tradServer: '中心伺服器',
    crdtTitle: 'CRDT + 雲端中繼',
    relay: '雲端中繼',
    localA: '裝置 A',
    localB: '裝置 B',
  },
  d3b: {
    aria: '對比整塊密文上傳導致伺服器無法合併而覆蓋遺失，與加密 CRDT 增量盲轉後雙端自動合併為一致狀態',
    blobTitle: '整塊加密上傳',
    crdtTitle: 'CRDT 密文增量',
    deviceA: '裝置 A',
    deviceB: '裝置 B',
    server: '伺服器',
    relay: '雲端中繼',
  },
  d4: {
    aria: '文件 CRDT 的字元級游標插刪與 AI 對話的單向逐輪追加對比',
    docTitle: '文件 CRDT',
    chatTitle: 'AI 對話',
  },
  d4b: {
    aria: '文件型 CRDT 必須整份下載並完整載入手機記憶體後，螢幕才能顯示最新一頁訊息',
    docTitle: '文件 CRDT',
    phone: '手機',
    memory: '記憶體',
    screen: '螢幕',
  },
  d4c: {
    aria: '對比文件型 CRDT 分岔時只能複製整份前置歷史與預期中共享前置輪次直接長出平行分支的結構',
    linearTitle: '文件 CRDT',
    treeTitle: '預期中的分岔結構',
    duplicateTag: '×2 整份複製',
  },
  d5: {
    aria: '對比通用 CRDT 永久保留逐操作中繼資料與 Roost 單寫入者 Create、Append 後 Seal 封存成唯讀塊',
    crdtLabel: '通用 CRDT',
    roostLabel: 'Roost',
    create: 'Create',
    append: 'Append',
    seal: 'Seal',
  },
  d6: {
    aria: 'Roost 內容定址雜湊樹：兩台離線裝置基於同一父雜湊分岔，同步後自然掛在同一棵樹下並沿雜湊鏈校驗',
    deviceA: '裝置 A',
    deviceB: '裝置 B',
  },
  d7: {
    aria: '一萬輪長歷史下，全量快照從頭拉取與 Roost 只拉末尾按需向前載入對比',
    fullLabel: '全量快照',
    roostLabel: 'Roost',
  },
  d7a: {
    aria: 'Roost 本機儲存加密與傳輸解耦：密文可經雲端中繼或區域網 P2P 到達對端，解密驗雜湊後合入本機樹',
    deviceA: '裝置 A',
    deviceB: '裝置 B',
    encrypt: '加密',
    verify: '解密 · 驗雜湊',
    relay: '雲端中繼',
    lan: '區域網 P2P',
  },
  d7b: {
    aria: '對比 100、1,000、10,000 條訊息下 Loro 與 Roost 0.5.0 的本機打開耗時與記憶體淨增',
    openTitle: '本機打開耗時',
    memTitle: '打開記憶體淨增',
    loro: 'Loro',
    roost: 'Roost',
  },
  d8: {
    aria: 'Lody 的 Loro 與 Roost 分層架構',
    clients: '桌面端  ·  iOS / Android  ·  Web',
    loroTitle: 'Loro',
    loroDesc: '專案目錄 · 訊息佇列 · 審批 · Diff 評論 · 設定',
    roostTitle: 'Roost',
    roostDesc: '串流 Turn · 雜湊封存 · 對話分支樹 · 按需分頁',
    syncLine: '端到端加密同步 · 雲端中繼 / 區域網 P2P',
    hostA: 'MacBook Pro',
    hostB: 'Linux · build-01',
    localAcp: '本機 ACP',
  },
};

const EN: AcpRoostDiagramCopy = {
  d0: {
    aria: 'One client connects to Claude Code, Codex, and Antigravity through ACP',
    clientTitle: 'Client',
    clientSub: 'Lody / Editor',
    promptSignal: 'Prompt',
    diffSignal: 'Diff',
  },
  d1: {
    aria: 'One ACP session flowing across dev machine, colleague laptop, and phone',
    devMachine: 'Dev machine',
    colleague: 'Colleague',
    phone: 'Phone',
    diffSignal: 'Diff',
    askSignal: 'Approve',
  },
  d1b: {
    aria: 'Phone and colleague laptop drive the dev machine Daemon and local ACP through shared CRDT state across flaky networks',
    phone: 'Phone',
    colleague: 'Colleague',
    crdtState: 'CRDT State',
    devMachine: 'Dev machine',
    localAcp: 'Local ACP',
    flaky: 'flaky',
    promptSignal: 'Prompt',
    approveSignal: 'Allow',
    diffSignal: 'Diff',
  },
  d2a: {
    aria: 'Member A edits a document line online while Member B edits the same line offline, colliding on the server upon reconnect',
    memberA: 'Member A',
    memberB: 'Member B',
    server: 'Server',
    offline: 'offline',
  },
  d2: {
    aria: 'Comparing Git halting on offline merge conflicts vs CRDT automatic convergence',
    gitTitle: 'Git',
    crdtTitle: 'CRDT',
    offline: 'offline',
    syncing: 'sync',
    same: 'equal',
  },
  d3: {
    aria: 'Comparing a conventional central server vs CRDT over a cloud relay',
    tradTitle: 'Central server',
    tradServer: 'Server',
    crdtTitle: 'CRDT + cloud relay',
    relay: 'Cloud relay',
    localA: 'Device A',
    localB: 'Device B',
  },
  d3b: {
    aria: 'Comparing whole-blob encrypted PUT causing silent overwrites vs encrypted CRDT ops blindly relayed and merged locally into [A, B]',
    blobTitle: 'Whole-blob encrypted PUT',
    crdtTitle: 'Encrypted CRDT increments',
    deviceA: 'Device A',
    deviceB: 'Device B',
    server: 'Server',
    relay: 'Cloud relay',
  },
  d4: {
    aria: 'Character-level concurrent edits in a document CRDT vs append-only AI turns',
    docTitle: 'Document CRDT',
    chatTitle: 'AI Conversation',
  },
  d4b: {
    aria: 'A document CRDT must download and hydrate the entire snapshot into mobile memory before the screen can render the latest page',
    docTitle: 'Document CRDT',
    phone: 'Phone',
    memory: 'Memory',
    screen: 'Screen',
  },
  d4c: {
    aria: 'Comparing a linear document CRDT cloning prefix history on fork vs the expected branching structure sharing prefix turns',
    linearTitle: 'Document CRDT',
    treeTitle: 'Expected branching model',
    duplicateTag: '×2 full copy',
  },
  d5: {
    aria: 'Comparing a general CRDT retaining per-op metadata forever vs Roost Create, Append, and immutable Seal',
    crdtLabel: 'General CRDT',
    roostLabel: 'Roost',
    create: 'Create',
    append: 'Append',
    seal: 'Seal',
  },
  d6: {
    aria: 'Roost hash-linked tree: two offline devices branch from the same parent hash and attach cleanly under one verified tree on reconnect',
    deviceA: 'Device A',
    deviceB: 'Device B',
  },
  d7: {
    aria: '10,000-turn history: full snapshot download vs Roost tail-first paging',
    fullLabel: 'Full snapshot',
    roostLabel: 'Roost',
  },
  d7a: {
    aria: 'Roost decouples local encrypted storage from transport: ciphertext travels over cloud relay or LAN P2P, decrypts, verifies hashes, and merges locally',
    deviceA: 'Device A',
    deviceB: 'Device B',
    encrypt: 'Encrypt',
    verify: 'Decrypt · Verify',
    relay: 'Cloud relay',
    lan: 'LAN P2P',
  },
  d7b: {
    aria: 'Comparing local open time and RSS memory growth for Loro vs Roost 0.5.0 across 100, 1,000, and 10,000 messages',
    openTitle: 'Local open time',
    memTitle: 'Open memory growth',
    loro: 'Loro',
    roost: 'Roost',
  },
  d8: {
    aria: 'Lody layered sync split between Loro and Roost',
    clients: 'Desktop  ·  iOS / Android  ·  Web',
    loroTitle: 'Loro',
    loroDesc: 'Catalog · Queues · Approvals · Diff Comments · Config',
    roostTitle: 'Roost',
    roostDesc: 'Streaming Turns · Hash Seals · Branch Tree · Tail Paging',
    syncLine: 'End-to-End Encrypted Sync · Cloud Relay / LAN P2P',
    hostA: 'MacBook Pro',
    hostB: 'Linux · build-01',
    localAcp: 'Local ACP',
  },
};

const COPY_BY_LOCALE: Partial<Record<DiagramLocale, AcpRoostDiagramCopy>> = {
  zh: ZH,
  'zh-hant': ZH_HANT,
  en: EN,
};

export function getDiagramCopy(locale: DiagramLocale = 'zh'): AcpRoostDiagramCopy {
  return COPY_BY_LOCALE[locale] ?? EN;
}
