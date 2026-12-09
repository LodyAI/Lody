import type { ShowcaseLocale } from '@site/lib/landing-showcase';

export type TeamCollabTabId = 'chat' | 'resources' | 'members';

export type TeamChatAccess = 'edit' | 'view' | 'none';

export type TeamHumanMember = {
  id: string;
  name: string;
  shortName: string;
  email: string;
  workspaceRole: string;
  /** Base path without extension under `/landing/avatars/` (serves `.avif` + `.webp`). */
  avatarBase: string;
  initialAccess: TeamChatAccess;
};

export type TeamSharedResource = {
  id: string;
  kind: 'machine' | 'project';
  kindLabel: string;
  name: string;
  defaultShared: boolean;
  lockedBoundary?: boolean;
  onDetail: string;
  offDetail: string;
};

export type TeamCollabLocaleData = {
  chromeTitle: string;
  tabs: Record<TeamCollabTabId, string>;
  chat: {
    sessionTitle: string;
    shareToggleLabel: string;
    sharedPill: (count: number) => string;
    privatePill: string;
    accessLabels: Record<TeamChatAccess, string>;
    accessHints: Record<TeamChatAccess, string>;
    liveFooterEdit: (names: string) => string;
    liveFooterViewOnly: string;
    liveFooterPrivate: string;
  };
  resources: {
    sharedState: string;
    privateState: string;
    toggleAria: (name: string) => string;
    items: readonly [TeamSharedResource, TeamSharedResource, TeamSharedResource];
  };
  membersTab: {
    directoryTitle: string;
    inviteLabel: string;
    inviteCopied: string;
    todayHeading: string;
    todayHint: string;
    note1Before: string;
    note1After: string;
    note2Before: string;
    note2Between: string;
    note2Session: string;
    streamPreview: (name: string) => string;
  };
  members: readonly [TeamHumanMember, TeamHumanMember, TeamHumanMember];
};

const ZH: TeamCollabLocaleData = {
  chromeTitle: '多人工作区',
  tabs: {
    chat: '共享对话',
    resources: '机器与项目',
    members: '成员与笔记',
  },
  chat: {
    sessionTitle: '季度方案评审准备',
    shareToggleLabel: '共享给同事',
    sharedPill: (count) => `${count} 位同事可访问`,
    privatePill: '仅自己可见',
    accessLabels: {
      edit: '可编辑',
      view: '仅查看',
      none: '未共享',
    },
    accessHints: {
      edit: '可直接追问并接力推进',
      view: '实时同步进度，不改内容',
      none: '当前无法看到此对话',
    },
    liveFooterEdit: (names) => `${names} 可直接进入当前对话实时接力。`,
    liveFooterViewOnly: '当前为只读共享，同事可实时查看进度。',
    liveFooterPrivate: '对话已切回私有，仅你自己可见。',
  },
  resources: {
    sharedState: '已共享',
    privateState: '仅自己',
    toggleAria: (name) => `切换 ${name} 的团队共享状态`,
    items: [
      {
        id: 'laptop',
        kind: 'machine',
        kindLabel: '个人设备',
        name: '我的 MacBook Pro',
        defaultShared: false,
        lockedBoundary: true,
        onDetail: '已向团队开放算力，私人目录与本地密钥仍保持隔离。',
        offDetail: '默认私有，私人目录与本地密钥绝不对团队暴露。',
      },
      {
        id: 'studio',
        kind: 'machine',
        kindLabel: '团队主机',
        name: 'Mac Studio 共享主机',
        defaultShared: true,
        onDetail: '已共享给 3 位同事，可直接在工作区选用此主机。',
        offDetail: '已暂停共享，其他成员的设备列表中将立即隐藏。',
      },
      {
        id: 'project',
        kind: 'project',
        kindLabel: '工作区项目',
        name: '季度规划与产品知识库',
        defaultShared: true,
        onDetail: '团队成员可见，统一共享项目配置与默认工具。',
        offDetail: '已设为私有，不同步到其他成员的工作区列表。',
      },
    ],
  },
  membersTab: {
    directoryTitle: '工作区成员',
    inviteLabel: '邀请同事',
    inviteCopied: '已复制邀请链接',
    todayHeading: '在每日笔记里 @ 同事',
    todayHint: '点成员胶囊切换视图',
    note1Before: '和 ',
    note1After: ' 对齐下周评审议程与取舍',
    note2Before: '同步给 ',
    note2Between: ' 跟进 ',
    note2Session: '季度方案评审准备',
    streamPreview: (name) => `已定位到 ${name} 的今日笔记流，可直接跟进进展。`,
  },
  members: [
    {
      id: 'm1',
      name: '林夏',
      shortName: '林夏',
      email: 'linxia@northstar.team',
      workspaceRole: '管理员',
      avatarBase: '/landing/avatars/zh-1',
      initialAccess: 'edit',
    },
    {
      id: 'm2',
      name: '陈墨',
      shortName: '陈墨',
      email: 'chenmo@northstar.team',
      workspaceRole: '成员',
      avatarBase: '/landing/avatars/zh-2',
      initialAccess: 'view',
    },
    {
      id: 'm3',
      name: '周宁',
      shortName: '周宁',
      email: 'zhouning@northstar.team',
      workspaceRole: '成员',
      avatarBase: '/landing/avatars/zh-3',
      initialAccess: 'edit',
    },
  ],
};

const EN: TeamCollabLocaleData = {
  chromeTitle: 'Team Workspace',
  tabs: {
    chat: 'Shared Chat',
    resources: 'Machines & Projects',
    members: 'Members & Today',
  },
  chat: {
    sessionTitle: 'Quarterly review brief',
    shareToggleLabel: 'Share with teammates',
    sharedPill: (count) => `${count} teammates have access`,
    privatePill: 'Private to you',
    accessLabels: {
      edit: 'Can edit',
      view: 'View only',
      none: 'No access',
    },
    accessHints: {
      edit: 'Can reply and continue live',
      view: 'Follows progress in real time',
      none: 'Hidden from this teammate',
    },
    liveFooterEdit: (names) => `${names} can jump into this live session and continue together.`,
    liveFooterViewOnly: 'View-only sharing is on. Teammates follow progress live.',
    liveFooterPrivate: 'This conversation is private and visible only to you.',
  },
  resources: {
    sharedState: 'Shared',
    privateState: 'Private',
    toggleAria: (name) => `Toggle team sharing for ${name}`,
    items: [
      {
        id: 'laptop',
        kind: 'machine',
        kindLabel: 'Personal Mac',
        name: 'My MacBook Pro',
        defaultShared: false,
        lockedBoundary: true,
        onDetail: 'Shared with your workspace; personal folders and local keys stay isolated.',
        offDetail: 'Private by default. Personal folders and local keys are never exposed.',
      },
      {
        id: 'studio',
        kind: 'machine',
        kindLabel: 'Team Machine',
        name: 'Mac Studio Shared Host',
        defaultShared: true,
        onDetail: 'Shared with 3 teammates so anyone can start sessions on this host.',
        offDetail: 'Unshared. Immediately hidden from other teammates’ machine lists.',
      },
      {
        id: 'project',
        kind: 'project',
        kindLabel: 'Project',
        name: 'Quarterly Plan & Docs Hub',
        defaultShared: true,
        onDetail: 'Visible to workspace members with shared defaults and connected tools.',
        offDetail: 'Private project, hidden from the rest of the workspace.',
      },
    ],
  },
  membersTab: {
    directoryTitle: 'Workspace members',
    inviteLabel: 'Invite teammate',
    inviteCopied: 'Invite link copied',
    todayHeading: 'Mention teammates in Today',
    todayHint: 'Click a teammate chip',
    note1Before: 'Align with ',
    note1After: ' on next week’s review agenda',
    note2Before: 'Loop in ',
    note2Between: ' on ',
    note2Session: 'Quarterly review brief',
    streamPreview: (name) => `Focused on ${name}’s Today stream to check live progress.`,
  },
  members: [
    {
      id: 'm1',
      name: 'Hannah Brooks',
      shortName: 'Hannah',
      email: 'hannah@northstar.team',
      workspaceRole: 'Admin',
      avatarBase: '/landing/avatars/en-1',
      initialAccess: 'edit',
    },
    {
      id: 'm2',
      name: 'Marcus Reid',
      shortName: 'Marcus',
      email: 'marcus@northstar.team',
      workspaceRole: 'Member',
      avatarBase: '/landing/avatars/en-2',
      initialAccess: 'view',
    },
    {
      id: 'm3',
      name: 'Priya Patel',
      shortName: 'Priya',
      email: 'priya@northstar.team',
      workspaceRole: 'Member',
      avatarBase: '/landing/avatars/en-3',
      initialAccess: 'edit',
    },
  ],
};

const ZH_HANT: TeamCollabLocaleData = {
  chromeTitle: '多人工作區',
  tabs: {
    chat: '共享對話',
    resources: '機器與專案',
    members: '成員與筆記',
  },
  chat: {
    sessionTitle: '季度方案評審準備',
    shareToggleLabel: '共享給同事',
    sharedPill: (count) => `${count} 位同事可存取`,
    privatePill: '僅自己可見',
    accessLabels: { edit: '可編輯', view: '僅檢視', none: '未共享' },
    accessHints: {
      edit: '可直接追問並接力推進',
      view: '即時同步進度，不更動內容',
      none: '目前無法看到此對話',
    },
    liveFooterEdit: (names) => `${names} 可直接進入目前對話即時接力。`,
    liveFooterViewOnly: '目前為唯讀共享，同事可即時檢視進度。',
    liveFooterPrivate: '對話已切回私有，僅你自己可見。',
  },
  resources: {
    sharedState: '已共享',
    privateState: '僅自己',
    toggleAria: (name) => `切換 ${name} 的團隊共享狀態`,
    items: [
      {
        id: 'laptop',
        kind: 'machine',
        kindLabel: '個人裝置',
        name: '我的 MacBook Pro',
        defaultShared: false,
        lockedBoundary: true,
        onDetail: '已向團隊開放算力，私人目錄與本機金鑰仍保持隔離。',
        offDetail: '預設私有，私人目錄與本機金鑰絕不對團隊暴露。',
      },
      {
        id: 'studio',
        kind: 'machine',
        kindLabel: '團隊主機',
        name: 'Mac Studio 共享主機',
        defaultShared: true,
        onDetail: '已共享給 3 位同事，可直接在工作區選用此主機。',
        offDetail: '已暫停共享，其他成員的裝置清單中將立即隱藏。',
      },
      {
        id: 'project',
        kind: 'project',
        kindLabel: '工作區專案',
        name: '季度規劃與產品知識庫',
        defaultShared: true,
        onDetail: '團隊成員可見，統一共享專案設定與預設工具。',
        offDetail: '已設為私有，不同步至其他成員的工作區清單。',
      },
    ],
  },
  membersTab: {
    directoryTitle: '工作區成員',
    inviteLabel: '邀請同事',
    inviteCopied: '已複製邀請連結',
    todayHeading: '在每日筆記裡 @ 同事',
    todayHint: '點成員膠囊切換檢視',
    note1Before: '和 ',
    note1After: ' 對齊下週評審議程與取捨',
    note2Before: '同步給 ',
    note2Between: ' 跟進 ',
    note2Session: '季度方案評審準備',
    streamPreview: (name) => `已定位到 ${name} 的今日筆記流，可直接跟進進展。`,
  },
  members: [
    {
      id: 'm1',
      name: '林夏',
      shortName: '林夏',
      email: 'linxia@northstar.team',
      workspaceRole: '管理員',
      avatarBase: '/landing/avatars/zh-1',
      initialAccess: 'edit',
    },
    {
      id: 'm2',
      name: '陳墨',
      shortName: '陳墨',
      email: 'chenmo@northstar.team',
      workspaceRole: '成員',
      avatarBase: '/landing/avatars/zh-2',
      initialAccess: 'view',
    },
    {
      id: 'm3',
      name: '周寧',
      shortName: '周寧',
      email: 'zhouning@northstar.team',
      workspaceRole: '成員',
      avatarBase: '/landing/avatars/zh-3',
      initialAccess: 'edit',
    },
  ],
};

const JA: TeamCollabLocaleData = {
  chromeTitle: 'チームワークスペース',
  tabs: {
    chat: '会話の共有',
    resources: 'マシンとプロジェクト',
    members: 'メンバーとノート',
  },
  chat: {
    sessionTitle: '四半期レビュー準備',
    shareToggleLabel: '同僚に共有',
    sharedPill: (count) => `${count} 名のメンバーに共有中`,
    privatePill: '自分のみ表示',
    accessLabels: { edit: '編集可', view: '閲覧のみ', none: '非公開' },
    accessHints: {
      edit: 'そのまま引き継いで返信できます',
      view: '進捗をリアルタイム閲覧',
      none: 'このメンバーからは非表示',
    },
    liveFooterEdit: (names) => `${names} がこの会話へ入り、そのまま続きを進められます。`,
    liveFooterViewOnly: '閲覧専用で共有中。メンバーは進捗をリアルタイム確認できます。',
    liveFooterPrivate: '非公開に戻りました。自分だけに表示されます。',
  },
  resources: {
    sharedState: '共有中',
    privateState: '非公開',
    toggleAria: (name) => `${name} の共有設定を切り替え`,
    items: [
      {
        id: 'laptop',
        kind: 'machine',
        kindLabel: '個人マシン',
        name: '自分の MacBook Pro',
        defaultShared: false,
        lockedBoundary: true,
        onDetail: 'ワークスペースに共有中。個人フォルダとローカル鍵は隔離されます。',
        offDetail: 'デフォルト非公開。個人フォルダとローカル鍵は決して共有されません。',
      },
      {
        id: 'studio',
        kind: 'machine',
        kindLabel: 'チームホスト',
        name: 'Mac Studio 共有マシン',
        defaultShared: true,
        onDetail: '3 名の同僚と共有中。誰でもこのマシンで会話を開始できます。',
        offDetail: '共有を停止中。他のメンバーの一覧から即座に非表示になります。',
      },
      {
        id: 'project',
        kind: 'project',
        kindLabel: 'プロジェクト',
        name: '四半期計画とナレッジ集',
        defaultShared: true,
        onDetail: 'メンバー全員に表示され、既定ツールと設定を共有します。',
        offDetail: '個人専用に設定中。他のメンバーには同期されません。',
      },
    ],
  },
  membersTab: {
    directoryTitle: 'ワークスペースメンバー',
    inviteLabel: '同僚を招待',
    inviteCopied: '招待リンクをコピー済み',
    todayHeading: '今日のノートで同僚を @ メンション',
    todayHint: 'メンバーをクリック',
    note1Before: '',
    note1After: ' と来週のレビュー議題を確認',
    note2Before: '',
    note2Between: ' に共有 ',
    note2Session: '四半期レビュー準備',
    streamPreview: (name) => `${name} の今日のノートに切り替え、進捗を確認できます。`,
  },
  members: [
    {
      id: 'm1',
      name: '佐藤 陽菜',
      shortName: '陽菜',
      email: 'haruna@northstar.jp',
      workspaceRole: '管理者',
      avatarBase: '/landing/avatars/ja-1',
      initialAccess: 'edit',
    },
    {
      id: 'm2',
      name: '高橋 健太',
      shortName: '健太',
      email: 'kenta@northstar.jp',
      workspaceRole: 'メンバー',
      avatarBase: '/landing/avatars/ja-2',
      initialAccess: 'view',
    },
    {
      id: 'm3',
      name: '中村 美咲',
      shortName: '美咲',
      email: 'misaki@northstar.jp',
      workspaceRole: 'メンバー',
      avatarBase: '/landing/avatars/ja-3',
      initialAccess: 'edit',
    },
  ],
};

const KO: TeamCollabLocaleData = {
  chromeTitle: '팀 워크스페이스',
  tabs: {
    chat: '대화 공유',
    resources: '머신 및 프로젝트',
    members: '멤버 및 노트',
  },
  chat: {
    sessionTitle: '분기 리뷰 브리프 준비',
    shareToggleLabel: '동료와 공유',
    sharedPill: (count) => `동료 ${count}명 접근 가능`,
    privatePill: '나만 보기',
    accessLabels: { edit: '편집 가능', view: '읽기 전용', none: '비공개' },
    accessHints: {
      edit: '대화에서 바로 이어서 진행',
      view: '진행 상황을 실시간 확인',
      none: '이 동료에게는 숨김',
    },
    liveFooterEdit: (names) =>
      `${names} 님이 현재 대화에 들어와 실시간으로 이어서 작업할 수 있습니다.`,
    liveFooterViewOnly: '읽기 전용 공유 중입니다. 동료들이 진행 상황을 실시간으로 봅니다.',
    liveFooterPrivate: '대화가 비공개로 전환되어 나에게만 보입니다.',
  },
  resources: {
    sharedState: '공유됨',
    privateState: '비공개',
    toggleAria: (name) => `${name} 팀 공유 전환`,
    items: [
      {
        id: 'laptop',
        kind: 'machine',
        kindLabel: '개인 기기',
        name: '내 MacBook Pro',
        defaultShared: false,
        lockedBoundary: true,
        onDetail: '워크스페이스에 공유 중이며 개인 폴더와 로컬 키는 계속 격리됩니다.',
        offDetail: '기본 비공개. 개인 폴더와 로컬 키는 팀에 절대 노출되지 않습니다.',
      },
      {
        id: 'studio',
        kind: 'machine',
        kindLabel: '팀 호스트',
        name: 'Mac Studio 공용 머신',
        defaultShared: true,
        onDetail: '동료 3명과 공유되어 누구나 이 머신에서 대화를 시작할 수 있습니다.',
        offDetail: '공유가 꺼졌습니다. 다른 멤버의 기기 목록에서 즉시 숨겨집니다.',
      },
      {
        id: 'project',
        kind: 'project',
        kindLabel: '프로젝트',
        name: '분기 기획 및 문서 허브',
        defaultShared: true,
        onDetail: '팀 멤버에게 공개되며 기본 도구와 설정을 함께 씁니다.',
        offDetail: '비공개 프로젝트로 전환되어 다른 멤버에게 보이지 않습니다.',
      },
    ],
  },
  membersTab: {
    directoryTitle: '워크스페이스 멤버',
    inviteLabel: '동료 초대',
    inviteCopied: '초대 링크 복사됨',
    todayHeading: '오늘 노트에서 동료 @ 멘션',
    todayHint: '동료 칩을 눌러 확인',
    note1Before: '',
    note1After: ' 님과 다음 주 리뷰 안건 맞추기',
    note2Before: '',
    note2Between: ' 님과 함께 확인 ',
    note2Session: '분기 리뷰 브리프 준비',
    streamPreview: (name) => `${name} 님의 오늘 노트 흐름을 바로 확인하고 있습니다.`,
  },
  members: [
    {
      id: 'm1',
      name: '김서연',
      shortName: '서연',
      email: 'seoyeon@northstar.kr',
      workspaceRole: '관리자',
      avatarBase: '/landing/avatars/ko-1',
      initialAccess: 'edit',
    },
    {
      id: 'm2',
      name: '박지훈',
      shortName: '지훈',
      email: 'jihoon@northstar.kr',
      workspaceRole: '멤버',
      avatarBase: '/landing/avatars/ko-2',
      initialAccess: 'view',
    },
    {
      id: 'm3',
      name: '이수빈',
      shortName: '수빈',
      email: 'subin@northstar.kr',
      workspaceRole: '멤버',
      avatarBase: '/landing/avatars/ko-3',
      initialAccess: 'edit',
    },
  ],
};

const ES: TeamCollabLocaleData = {
  chromeTitle: 'Espacio de equipo',
  tabs: {
    chat: 'Chat compartido',
    resources: 'Máquinas y proyectos',
    members: 'Miembros y Hoy',
  },
  chat: {
    sessionTitle: 'Brief de revisión trimestral',
    shareToggleLabel: 'Compartir con colegas',
    sharedPill: (count) => `${count} colegas con acceso`,
    privatePill: 'Solo para ti',
    accessLabels: { edit: 'Puede editar', view: 'Solo lectura', none: 'Sin acceso' },
    accessHints: {
      edit: 'Puede responder y tomar el relevo',
      view: 'Sigue el avance en vivo',
      none: 'Oculto para esta persona',
    },
    liveFooterEdit: (names) => `${names} pueden entrar a esta sesión y continuar contigo en vivo.`,
    liveFooterViewOnly: 'Compartido en solo lectura; tus colegas ven el progreso en vivo.',
    liveFooterPrivate: 'Esta conversación es privada y solo visible para ti.',
  },
  resources: {
    sharedState: 'Compartido',
    privateState: 'Privado',
    toggleAria: (name) => `Cambiar uso compartido de ${name}`,
    items: [
      {
        id: 'laptop',
        kind: 'machine',
        kindLabel: 'Equipo personal',
        name: 'Mi MacBook Pro',
        defaultShared: false,
        lockedBoundary: true,
        onDetail: 'Compartido con el espacio; carpetas personales y claves siguen aisladas.',
        offDetail: 'Privado por defecto. Tus carpetas personales y claves nunca se exponen.',
      },
      {
        id: 'studio',
        kind: 'machine',
        kindLabel: 'Equipo común',
        name: 'Mac Studio del equipo',
        defaultShared: true,
        onDetail: 'Compartido con 3 colegas para abrir sesiones en esta máquina.',
        offDetail: 'Sin compartir; desaparece al instante de la lista de tus colegas.',
      },
      {
        id: 'project',
        kind: 'project',
        kindLabel: 'Proyecto',
        name: 'Plan trimestral y documentación',
        defaultShared: true,
        onDetail: 'Visible para el espacio con herramientas y ajustes compartidos.',
        offDetail: 'Proyecto privado, oculto para el resto del equipo.',
      },
    ],
  },
  membersTab: {
    directoryTitle: 'Miembros del espacio',
    inviteLabel: 'Invitar colega',
    inviteCopied: 'Enlace copiado',
    todayHeading: 'Menciona colegas en notas de Hoy',
    todayHint: 'Pulsa en un miembro',
    note1Before: 'Alinear con ',
    note1After: ' la agenda de la próxima semana',
    note2Before: 'Avisar a ',
    note2Between: ' sobre ',
    note2Session: 'Brief de revisión trimestral',
    streamPreview: (name) => `Viendo las notas de Hoy de ${name} para seguir su avance.`,
  },
  members: [
    {
      id: 'm1',
      name: 'Lucía Morales',
      shortName: 'Lucía',
      email: 'lucia@northstar.team',
      workspaceRole: 'Admin',
      avatarBase: '/landing/avatars/es-1',
      initialAccess: 'edit',
    },
    {
      id: 'm2',
      name: 'Mateo Delgado',
      shortName: 'Mateo',
      email: 'mateo@northstar.team',
      workspaceRole: 'Miembro',
      avatarBase: '/landing/avatars/es-2',
      initialAccess: 'view',
    },
    {
      id: 'm3',
      name: 'Sofía Vargas',
      shortName: 'Sofía',
      email: 'sofia@northstar.team',
      workspaceRole: 'Miembro',
      avatarBase: '/landing/avatars/es-3',
      initialAccess: 'edit',
    },
  ],
};

const FR: TeamCollabLocaleData = {
  chromeTitle: 'Espace d’équipe',
  tabs: {
    chat: 'Chat partagé',
    resources: 'Machines & projets',
    members: 'Membres & Notes',
  },
  chat: {
    sessionTitle: 'Note de revue trimestrielle',
    shareToggleLabel: 'Partager aux collègues',
    sharedPill: (count) => `${count} collègues ont accès`,
    privatePill: 'Privé pour vous',
    accessLabels: { edit: 'Édition', view: 'Lecture seule', none: 'Aucun accès' },
    accessHints: {
      edit: 'Peut répondre et reprendre le fil',
      view: 'Suit l’avancement en direct',
      none: 'Masqué pour cette personne',
    },
    liveFooterEdit: (names) =>
      `${names} peuvent rejoindre cette session active et prendre le relais.`,
    liveFooterViewOnly: 'Partage en lecture seule ; vos collègues suivent l’avancement en direct.',
    liveFooterPrivate: 'Cette conversation est privée et visible uniquement par vous.',
  },
  resources: {
    sharedState: 'Partagé',
    privateState: 'Privé',
    toggleAria: (name) => `Basculer le partage pour ${name}`,
    items: [
      {
        id: 'laptop',
        kind: 'machine',
        kindLabel: 'Poste personnel',
        name: 'Mon MacBook Pro',
        defaultShared: false,
        lockedBoundary: true,
        onDetail: 'Partagé à l’équipe ; dossiers personnels et clés locales restent isolés.',
        offDetail: 'Privé par défaut. Dossiers personnels et clés ne sont jamais exposés.',
      },
      {
        id: 'studio',
        kind: 'machine',
        kindLabel: 'Hôte partagé',
        name: 'Mac Studio d’équipe',
        defaultShared: true,
        onDetail: 'Partagé avec 3 collègues pour lancer des sessions sur cet hôte.',
        offDetail: 'Partage coupé ; masqué aussitôt de la liste de vos collègues.',
      },
      {
        id: 'project',
        kind: 'project',
        kindLabel: 'Projet',
        name: 'Plan trimestriel & base doc',
        defaultShared: true,
        onDetail: 'Visible par l’équipe avec outils et réglages communs.',
        offDetail: 'Projet privé, masqué pour le reste de l’espace.',
      },
    ],
  },
  membersTab: {
    directoryTitle: 'Membres de l’espace',
    inviteLabel: 'Inviter un collègue',
    inviteCopied: 'Lien d’invitation copié',
    todayHeading: 'Mentionner des collègues dans Aujourd’hui',
    todayHint: 'Cliquer sur un membre',
    note1Before: 'Caler avec ',
    note1After: ' l’ordre du jour de la semaine prochaine',
    note2Before: 'Prévenir ',
    note2Between: ' pour suivre ',
    note2Session: 'Note de revue trimestrielle',
    streamPreview: (name) => `Flux Aujourd’hui de ${name} ouvert pour suivre son avancée.`,
  },
  members: [
    {
      id: 'm1',
      name: 'Camille Laurent',
      shortName: 'Camille',
      email: 'camille@northstar.team',
      workspaceRole: 'Admin',
      avatarBase: '/landing/avatars/fr-1',
      initialAccess: 'edit',
    },
    {
      id: 'm2',
      name: 'Lucas Moreau',
      shortName: 'Lucas',
      email: 'lucas@northstar.team',
      workspaceRole: 'Membre',
      avatarBase: '/landing/avatars/fr-2',
      initialAccess: 'view',
    },
    {
      id: 'm3',
      name: 'Chloé Bernard',
      shortName: 'Chloé',
      email: 'chloe@northstar.team',
      workspaceRole: 'Membre',
      avatarBase: '/landing/avatars/fr-3',
      initialAccess: 'edit',
    },
  ],
};

const RU: TeamCollabLocaleData = {
  chromeTitle: 'Командное пространство',
  tabs: {
    chat: 'Общий чат',
    resources: 'Машины и проекты',
    members: 'Участники и заметки',
  },
  chat: {
    sessionTitle: 'Бриф к квартальному обзору',
    shareToggleLabel: 'Открыть коллегам',
    sharedPill: (count) => `Доступ у ${count} коллег`,
    privatePill: 'Только для вас',
    accessLabels: { edit: 'Редактор', view: 'Чтение', none: 'Нет доступа' },
    accessHints: {
      edit: 'Может писать и продолжить работу',
      view: 'Следит за ходом в реальном времени',
      none: 'Скрыто от этого участника',
    },
    liveFooterEdit: (names) =>
      `${names} могут подключиться к этой сессии и продолжить работу вместе.`,
    liveFooterViewOnly: 'Открыт режим чтения: коллеги видят прогресс в реальном времени.',
    liveFooterPrivate: 'Диалог переведён в приватный режим и виден только вам.',
  },
  resources: {
    sharedState: 'Общий',
    privateState: 'Приватный',
    toggleAria: (name) => `Переключить общий доступ для ${name}`,
    items: [
      {
        id: 'laptop',
        kind: 'machine',
        kindLabel: 'Личное устройство',
        name: 'Мой MacBook Pro',
        defaultShared: false,
        lockedBoundary: true,
        onDetail: 'Открыт команде; личные папки и локальные ключи остаются изолированы.',
        offDetail: 'Приватен по умолчанию. Личные каталоги и ключи никогда не раскрываются.',
      },
      {
        id: 'studio',
        kind: 'machine',
        kindLabel: 'Общий хост',
        name: 'Mac Studio команды',
        defaultShared: true,
        onDetail: 'Открыт 3 коллегам для запуска общих рабочих сессий.',
        offDetail: 'Доступ закрыт и сразу скрыт из списка машин коллег.',
      },
      {
        id: 'project',
        kind: 'project',
        kindLabel: 'Проект',
        name: 'Квартальный план и база знаний',
        defaultShared: true,
        onDetail: 'Виден участникам пространства с общими инструментами.',
        offDetail: 'Приватный проект, скрытый от остальных участников.',
      },
    ],
  },
  membersTab: {
    directoryTitle: 'Участники пространства',
    inviteLabel: 'Пригласить коллегу',
    inviteCopied: 'Ссылка скопирована',
    todayHeading: 'Упоминайте коллег в заметках дня',
    todayHint: 'Нажмите на участника',
    note1Before: 'Сверить с ',
    note1After: ' повестку обзора на следующую неделю',
    note2Before: 'Подключить ',
    note2Between: ' к ',
    note2Session: 'Бриф к квартальному обзору',
    streamPreview: (name) => `Открыта лента заметок дня участника ${name}.`,
  },
  members: [
    {
      id: 'm1',
      name: 'Анна Соколова',
      shortName: 'Анна',
      email: 'anna@northstar.team',
      workspaceRole: 'Админ',
      avatarBase: '/landing/avatars/ru-1',
      initialAccess: 'edit',
    },
    {
      id: 'm2',
      name: 'Дмитрий Волков',
      shortName: 'Дмитрий',
      email: 'dmitry@northstar.team',
      workspaceRole: 'Участник',
      avatarBase: '/landing/avatars/ru-2',
      initialAccess: 'view',
    },
    {
      id: 'm3',
      name: 'Мария Орлова',
      shortName: 'Мария',
      email: 'maria@northstar.team',
      workspaceRole: 'Участник',
      avatarBase: '/landing/avatars/ru-3',
      initialAccess: 'edit',
    },
  ],
};

const DATA_BY_LOCALE: Record<ShowcaseLocale, TeamCollabLocaleData> = {
  en: EN,
  zh: ZH,
  'zh-hant': ZH_HANT,
  ja: JA,
  ko: KO,
  es: ES,
  fr: FR,
  ru: RU,
};

export function getTeamCollabData(locale: ShowcaseLocale): TeamCollabLocaleData {
  return DATA_BY_LOCALE[locale] ?? EN;
}
