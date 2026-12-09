/**
 * Landing SEO / AI-crawler payload: localized keyword mapping, search title,
 * description, feature catalog, and `@graph` JSON-LD (Organization + WebSite +
 * SoftwareApplication).
 * Kept free of React so route heads and Node tests can import it directly.
 */

import type { SiteLocale } from '@site/src/site-pages/shared';

export type LandingSeoLocale = SiteLocale;

export type LandingFeatureItem = {
  name: string;
  description: string;
};

export type LandingKeywordMap = {
  /** Native developer search term mapped from the English category Top Keyword. */
  primary: string;
  /** Native high-intent secondary terms woven into meta, headings, and copy. */
  secondary: readonly string[];
};

const IN_LANGUAGE_BY_LOCALE: Record<LandingSeoLocale, string> = {
  en: 'en-US',
  zh: 'zh-CN',
  'zh-hant': 'zh-Hant',
  ja: 'ja',
  ko: 'ko',
  es: 'es',
  fr: 'fr',
  ru: 'ru',
};

const KEYWORDS_BY_LOCALE: Record<LandingSeoLocale, LandingKeywordMap> = {
  en: {
    primary: 'AI Agent Workspace',
    secondary: [
      'Claude Code, Codex & Antigravity',
      'Native iOS & Android',
      'Remote Control',
      'Remote Browser & Mobile Simulators',
      'Daily Notes',
      'Agent Roles & Schedules',
      'Team Permissions & E2EE',
    ],
  },
  zh: {
    primary: 'AI Agent 工作区',
    secondary: [
      'Claude Code、Codex 与 Antigravity',
      '原生 iOS 与 Android',
      '稳定远程控制',
      '远程浏览器与手机模拟器',
      '每日笔记',
      'Agent Role 与定时任务',
      '团队三级权限共享',
      '端到端加密',
    ],
  },
  'zh-hant': {
    primary: 'AI Agent 工作區',
    secondary: [
      'Claude Code、Codex 與 Antigravity',
      '原生 iOS 與 Android',
      '穩定遠端控制',
      '遠端瀏覽器與行動模擬器',
      '每日筆記',
      'Agent Role 與排程',
      '團隊三級權限共享',
      '端對端加密',
    ],
  },
  ja: {
    primary: 'AI エージェントワークスペース',
    secondary: [
      'Claude Code・Codex・Antigravity',
      'ネイティブ iOS・Android',
      '高安定リモートコントロール',
      '遠隔ブラウザ＆シミュレーター',
      'デイリーノート',
      'Agent Role・定期実行',
      'チーム階層別権限',
      'エンドツーエンド暗号化',
    ],
  },
  ko: {
    primary: 'AI 에이전트 워크스페이스',
    secondary: [
      'Claude Code, Codex, Antigravity',
      '네이티브 iOS 및 Android',
      '안정적인 원격 제어',
      '원격 브라우저 및 시뮬레이터',
      '데일리 노트',
      'Agent Role 및 예약 작업',
      '팀 3단계 권한 공유',
      '종단간 암호화',
    ],
  },
  es: {
    primary: 'Espacio de trabajo para agentes IA',
    secondary: [
      'Claude Code, Codex y Antigravity',
      'Apps nativas iOS y Android',
      'Control remoto estable',
      'Navegador y simuladores remotos',
      'Notas diarias',
      'Agent Roles y tareas programadas',
      'Permisos de equipo',
      'Cifrado de extremo a extremo',
    ],
  },
  fr: {
    primary: 'Espace de travail pour agents IA',
    secondary: [
      'Claude Code, Codex & Antigravity',
      'Apps natives iOS & Android',
      'Contrôle à distance stable',
      'Navigateur & simulateurs distants',
      'Notes quotidiennes',
      'Agent Roles & planifications',
      'Permissions d’équipe',
      'Chiffrement de bout en bout',
    ],
  },
  ru: {
    primary: 'Рабочее пространство для ИИ-агентов',
    secondary: [
      'Claude Code, Codex и Antigravity',
      'Нативные iOS и Android',
      'Стабильный удалённый контроль',
      'Удалённый браузер и симуляторы',
      'Ежедневные заметки',
      'Agent Roles и расписание',
      'Права команды',
      'Сквозное шифрование',
    ],
  },
};

const FEATURES_BY_LOCALE: Record<LandingSeoLocale, readonly LandingFeatureItem[]> = {
  en: [
    {
      name: 'Silky native iOS and Android apps',
      description:
        'Dynamic Island approvals, remote browser and mobile simulator previews, and local-first sync.',
    },
    {
      name: 'Rock-solid remote daemon control',
      description:
        'Persistent local daemons keep queues, turns, and live steer running across disconnects.',
    },
    {
      name: 'Remote external browser with visual annotations',
      description:
        'Preview remote dev servers and click UI elements to send feedback straight into chat.',
    },
    {
      name: 'Remote iOS Simulator and Android Emulator preview',
      description: 'Stream running mobile simulators from remote hosts directly inside Lody.',
    },
    {
      name: 'Integrated Daily Notes (Today)',
      description:
        'Keyboard-first outliner linking @teammates, live @sessions, and #PRs via Cmd+Shift+D.',
    },
    {
      name: 'Agent Roles and Orchestrator Teams',
      description:
        'Freeze machine, runtime, model, and permissions into @Roles that coordinate across repos.',
    },
    {
      name: 'Role Memory plugins (nmem)',
      description: 'Bind persistent memory to individual Roles without sharing secrets.',
    },
    {
      name: 'Prompt Shortcuts and Project Skills',
      description: 'Trigger shared / shortcuts and repo $skills in one keystroke.',
    },
    {
      name: 'Scheduled tasks and daemon automations',
      description: 'Recurring local schedules, auto-resume after quota resets, and PR CI fixes.',
    },
    {
      name: 'Three-tier team collaboration and permissions',
      description: 'Private by default. Grant access separately per machine, project, and session.',
    },
    {
      name: 'Live session handoff and co-steering',
      description:
        'Join a teammate’s active session and Git worktree instead of static screenshots.',
    },
    {
      name: 'Full native multi-agent harnesses beyond ACP',
      description:
        'Native capability sync for Claude Code, Codex, Kimi, DeepSeek, Pi, and Devin, plus ACP.',
    },
    {
      name: 'End-to-End Encrypted (E2EE) workspaces',
      description:
        'Device-only keys, signed permission ledger, and Passkey recovery (coming soon).',
    },
    {
      name: 'Live diffs, PR CI checks, and usage by member',
      description: 'Line diff comments synced to GitHub, PR merges, and token analytics.',
    },
  ],
  zh: [
    {
      name: '原生 iOS 与 Android 丝滑体验',
      description: '灵动岛审批权限、远端预览浏览器与 iOS/Android 模拟器、本地优先秒开同步。',
    },
    {
      name: '高稳定 Daemon 远程控制',
      description: '一行命令持久在线，断网不掉任务，支持队列编辑与实时 Steer。',
    },
    {
      name: '远程外屏浏览器与视觉批注',
      description: '跨网预览远端开发服务器，点击 UI 元素直接批注回传对话修改。',
    },
    {
      name: '远程 iOS / Android 模拟器预览',
      description: '在 Lody 内实时流式预览远端宿主机的移动端模拟器。',
    },
    {
      name: '工作区原生每日笔记（Today）',
      description: '⌘⇧D 随时呼出大纲流，用 @成员、@会话、#PR 串联工作脉络。',
    },
    {
      name: 'Agent Role 与 Orchestrator 团队',
      description: '固化机器、模型与权限为 @Role，跨仓库互相调用并行协作。',
    },
    {
      name: 'Role 记忆插件扩展（nmem）',
      description: '为角色挂载跨会话持久记忆，沉淀架构规范且隔离密钥。',
    },
    {
      name: 'Prompt Shortcuts 与项目 $Skills',
      description: '团队共享 / 快捷提示词与仓库技能，一键触发标准流程。',
    },
    {
      name: '定时任务与守护自动化',
      description: '本机定期巡检、额度恢复自动续跑、后台条件触发与 PR 自动修 CI。',
    },
    {
      name: '机器、项目、对话三级团队权限',
      description: '默认私有，按需逐级授权共享算力、项目与实时会话。',
    },
    {
      name: '实时会话交接与共同 Steer',
      description: '直接进入同事正在运行的会话与 Worktree 接力，告别截图。',
    },
    {
      name: '超越 ACP 的满血多 Agent 接入',
      description: '原生适配 Claude Code、Codex、Kimi、DeepSeek、Pi、Devin，并兼容 ACP。',
    },
    {
      name: '端到端加密工作区（即将上线）',
      description: '零知识设备密钥、防篡改签名权限账本与 Passkey 恢复。',
    },
    {
      name: '实时 Diff、PR 合入与用量统计',
      description: '会话内同步 GitHub 审查评论、跟进 CI 并按成员统计 Token。',
    },
  ],
  'zh-hant': [
    {
      name: '原生 iOS 與 Android 流暢體驗',
      description: '動態島即時核准、遠端預覽瀏覽器與 iOS/Android 模擬器、本機優先同步。',
    },
    {
      name: '高穩定遠端控制',
      description: '一行指令持久連線，斷線不中斷佇列與即時 Steer。',
    },
    {
      name: '遠端外屏瀏覽器與視覺標註',
      description: '跨網預覽遠端伺服器並點擊元件直接回傳對話修改。',
    },
    {
      name: '遠端 iOS / Android 模擬器預覽',
      description: '於 Lody 內即時檢視遠端主機上的行動模擬器。',
    },
    {
      name: '工作區原生每日筆記（Today）',
      description: '⌘⇧D 即開大綱，直接連結 @成員、@對話與 #PR。',
    },
    {
      name: 'Agent Role 與 Orchestrator 團隊',
      description: '固化機器、模型與權限為 @Role，跨倉庫互相調用。',
    },
    {
      name: 'Role 記憶外掛（nmem）',
      description: '為角色掛載持久記憶，沉澱規範且不外洩金鑰。',
    },
    {
      name: 'Prompt Shortcuts 與 $Skills',
      description: '共用 / 快捷指令與儲存庫技能，一鍵觸發標準流程。',
    },
    {
      name: '排程任務與自動化',
      description: '本機定期執行、額度重置續跑與 PR 自動修補 CI。',
    },
    {
      name: '機器、專案、對話三級團隊權限',
      description: '預設私有，依層級精細開啟機器與對話共享。',
    },
    {
      name: '即時工作階段交接',
      description: '直接加入隊友進行中的 Worktree 與 Diff 共同開發。',
    },
    {
      name: '超越 ACP 的多 Agent 原生能力',
      description: '完整支援 Claude Code、Codex、Kimi、DeepSeek、Pi、Devin 與 ACP。',
    },
    {
      name: '端對端加密工作區（即將上線）',
      description: '裝置金鑰、簽章權限帳本與 Passkey 復原。',
    },
    {
      name: '即時 Diff、PR 與成員用量',
      description: '同步 GitHub 評論、追蹤 CI 並依成員統計 Token。',
    },
  ],
  ja: [
    {
      name: '滑らかなネイティブ iOS / Android',
      description:
        'Dynamic Island 承認、遠隔ブラウザ・シミュレーター確認、ローカルファースト同期。',
    },
    {
      name: '高安定リモートコントロール',
      description: '常駐デーモンが回線断でもキューとリアルタイム指示を維持。',
    },
    {
      name: '遠隔ブラウザと視覚注釈',
      description: '遠隔サーバー画面の要素をクリックして直接チャットへ修正指示。',
    },
    {
      name: '遠隔 iOS / Android シミュレーター',
      description: '遠隔ホストのモバイルシミュレーターを Lody 内で確認。',
    },
    {
      name: 'ワークスペース統合デイリーノート',
      description: '⌘⇧D で即開くアウトライナーで @メンバー・@セッション・#PR を接続。',
    },
    {
      name: 'Agent Role とオーケストレーター',
      description: 'マシン・モデル・権限を @Role 化し、複数 Agent を相互連携。',
    },
    {
      name: 'Role メモリ拡張（nmem）',
      description: '設計規約や判断を Role 単位で永続化。',
    },
    {
      name: 'Prompt Shortcut と $Skills',
      description: '共有 / ショートカットとリポジトリスキルを 1 打鍵で実行。',
    },
    {
      name: 'スケジュールタスクと自動化',
      description: '定期実行、クォータ回復後の自動再開、CI 自動修復に対応。',
    },
    {
      name: '3 階層チーム権限共有',
      description: 'デフォルト非公開。マシン・プロジェクト・セッション別に権限付与。',
    },
    {
      name: 'ライブセッション引き継ぎ',
      description: '稼働中セッションと worktree にそのまま合流して共同作業。',
    },
    {
      name: 'ACP を超えるネイティブ多 Agent 統合',
      description: 'Claude Code・Codex・Kimi・DeepSeek・Pi・Devin と ACP 全般に対応。',
    },
    {
      name: 'エンドツーエンド暗号化（近日公開）',
      description: 'デバイス鍵、署名付き権限台帳、Passkey 復旧。',
    },
    {
      name: 'ライブ Diff・PR・メンバー別使用量',
      description: 'GitHub 同期コメント、PR マージ、トークン集計を一画面で。',
    },
  ],
  ko: [
    {
      name: '매끄러운 네이티브 iOS 및 Android',
      description: 'Dynamic Island 승인, 원격 브라우저 및 시뮬레이터 프리뷰, 로컬 퍼스트 동기화.',
    },
    {
      name: '고안정 원격 제어',
      description: '상주 데몬이 끊김 없이 대기열과 실시간 Steer를 유지합니다.',
    },
    {
      name: '원격 브라우저 및 시각 주석',
      description: '원격 개발 서버 UI 요소를 클릭해 채팅으로 바로 수정 피드백.',
    },
    {
      name: '원격 iOS 및 Android 시뮬레이터',
      description: '원격 호스트의 모바일 시뮬레이터를 Lody 안에서 실시간 확인.',
    },
    {
      name: '내장 데일리 노트(Today)',
      description: '⌘⇧D 아웃라이너에서 @팀원, @세션, #PR을 실시간 연결.',
    },
    {
      name: 'Agent Role 및 오케스트레이터',
      description: '머신, 모델, 권한을 @Role로 고정해 에이전트 팀을 자동 편성.',
    },
    {
      name: 'Role 메모리 확장(nmem)',
      description: '역할별 영구 메모리로 아키텍처 규칙을 세션 간 유지.',
    },
    {
      name: 'Prompt Shortcut 및 $Skills',
      description: '팀 공용 / 단축 명령과 저장소 스킬을 한 번에 실행.',
    },
    {
      name: '예약 작업 및 자동화',
      description: '로컬 정기 스케줄, 쿼터 복구 자동 재개, PR CI 자동 수정.',
    },
    {
      name: '3단계 팀 권한 공유',
      description: '기본 비공개 아래 머신, 프로젝트, 세션별로 세밀하게 공유.',
    },
    {
      name: '실시간 세션 인수인계',
      description: '진행 중인 세션과 Git worktree에 바로 합류해 공동 제어.',
    },
    {
      name: 'ACP를 넘어선 멀티 에이전트 통합',
      description: 'Claude Code, Codex, Kimi, DeepSeek, Pi, Devin 네이티브와 ACP 전체 지원.',
    },
    {
      name: '종단간 암호화(출시 예정)',
      description: '기기 전용 키, 서명된 권한 원장, Passkey 복구.',
    },
    {
      name: '실시간 Diff, PR, 사용량 분석',
      description: 'GitHub 코멘트 동기화, PR 병합, 멤버별 토큰 통계.',
    },
  ],
  es: [
    {
      name: 'Apps nativas fluidas en iOS y Android',
      description: 'Dynamic Island, navegador y simuladores remotos, y sincronización local-first.',
    },
    {
      name: 'Control remoto sin cortes',
      description: 'Demonios persistentes mantienen colas y steer ante cambios de red.',
    },
    {
      name: 'Navegador remoto con anotaciones visuales',
      description: 'Haz clic en elementos UI remotos para enviar feedback directo al chat.',
    },
    {
      name: 'Simuladores iOS y Android remotos',
      description: 'Inspecciona simuladores móviles desde hosts remotos dentro de Lody.',
    },
    {
      name: 'Notas diarias integradas (Today)',
      description: 'Esquema ⌘⇧D conectado a @compañeros, @sesiones y #PRs.',
    },
    {
      name: 'Agent Roles y equipos orquestados',
      description: 'Fija máquina, modelo y permisos en @Roles reutilizables.',
    },
    {
      name: 'Memoria persistente por Rol (nmem)',
      description: 'Conserva reglas técnicas entre sesiones sin exponer secretos.',
    },
    {
      name: 'Prompt Shortcuts y $Skills',
      description: 'Ejecuta atajos / compartidos y skills del repo en un toque.',
    },
    {
      name: 'Tareas programadas y automatizaciones',
      description: 'Cron local, reanudación tras cuotas y corrección automática de CI.',
    },
    {
      name: 'Permisos de equipo en tres niveles',
      description: 'Privado por defecto: comparte por máquina, proyecto y sesión.',
    },
    {
      name: 'Traspaso en vivo de sesiones',
      description: 'Continúa en el mismo worktree y diff en lugar de capturas.',
    },
    {
      name: 'Integración nativa más allá de ACP',
      description: 'Claude Code, Codex, Kimi, DeepSeek, Pi y Devin completos más ACP.',
    },
    {
      name: 'Cifrado de extremo a extremo (próximamente)',
      description: 'Claves locales, registro firmado y recuperación Passkey.',
    },
    {
      name: 'Diffs, PRs y consumo por miembro',
      description: 'Comentarios sincronizados con GitHub, fusiones y métricas de tokens.',
    },
  ],
  fr: [
    {
      name: 'Applications natives iOS et Android',
      description:
        'Dynamic Island, navigateur et simulateurs distants, et synchronisation local-first.',
    },
    {
      name: 'Contrôle à distance ultra-stable',
      description: 'Le démon persistant garde files et steer actifs malgré les coupures.',
    },
    {
      name: 'Navigateur distant avec annotations',
      description: 'Cliquez sur un élément UI distant pour renvoyer le retour au chat.',
    },
    {
      name: 'Simulateurs iOS et Android distants',
      description: 'Prévisualisez vos simulateurs mobiles distants directement dans Lody.',
    },
    {
      name: 'Notes quotidiennes intégrées (Today)',
      description: 'Plan ⌘⇧D relié à @collègues, @sessions et #PR.',
    },
    {
      name: 'Agent Roles et orchestrateur',
      description: 'Figez machine, modèle et permissions en @Roles réutilisables.',
    },
    {
      name: 'Mémoire par rôle (nmem)',
      description: 'Conservez vos règles d’architecture entre sessions sans fuite de secrets.',
    },
    {
      name: 'Prompt Shortcuts et $Skills',
      description: 'Déclenchez raccourcis / et skills du dépôt d’une frappe.',
    },
    {
      name: 'Tâches planifiées et automatisations',
      description: 'Cron local, reprise après quota et maintenance CI des PR.',
    },
    {
      name: 'Permissions d’équipe sur 3 niveaux',
      description: 'Privé par défaut : partagez machine, projet et session séparément.',
    },
    {
      name: 'Relais de session en direct',
      description: 'Rejoignez le worktree et diff actifs plutôt qu’un lien figé.',
    },
    {
      name: 'Intégrations natives au-delà d’ACP',
      description: 'Claude Code, Codex, Kimi, DeepSeek, Pi et Devin complets plus ACP.',
    },
    {
      name: 'Chiffrement de bout en bout (bientôt)',
      description: 'Clés locales, registre signé et récupération Passkey.',
    },
    {
      name: 'Diffs, PR et usage par membre',
      description: 'Commentaires GitHub synchronisés, fusions et coûts en jetons.',
    },
  ],
  ru: [
    {
      name: 'Плавные нативные iOS и Android',
      description: 'Dynamic Island, удалённый браузер и симуляторы, и local-first синхронизация.',
    },
    {
      name: 'Стойкий удалённый контроль',
      description: 'Фоновый демон сохраняет очередь и steer при обрывах сети.',
    },
    {
      name: 'Удалённый браузер с аннотациями',
      description: 'Кликайте по UI-элементам и отправляйте правки сразу в чат.',
    },
    {
      name: 'Удалённые симуляторы iOS и Android',
      description: 'Стримьте мобильные симуляторы с удалённых хостов прямо в Lody.',
    },
    {
      name: 'Ежедневные заметки (Today)',
      description: 'Аутлайнер ⌘⇧D со ссылками на @коллег, @сессии и #PR.',
    },
    {
      name: 'Agent Roles и оркестратор',
      description: 'Закрепляйте машину, модель и права в @Roles для командной работы.',
    },
    {
      name: 'Память ролей (nmem)',
      description: 'Долговременные правила архитектуры без раскрытия секретов.',
    },
    {
      name: 'Prompt Shortcuts и $Skills',
      description: 'Запускайте / шорткаты и навыки репозитория одним нажатием.',
    },
    {
      name: 'Расписание и автоматизация',
      description: 'Локальный cron, автопродолжение после квот и починка CI.',
    },
    {
      name: 'Командные права на трёх уровнях',
      description: 'Приватно по умолчанию: отдельные права на машины, проекты и сессии.',
    },
    {
      name: 'Живая передача сессий',
      description: 'Подключайтесь к реальному worktree и diff вместо скриншотов.',
    },
    {
      name: 'Полная нативная интеграция шире ACP',
      description: 'Полные адаптеры Claude Code, Codex, Kimi, DeepSeek, Pi, Devin и ACP.',
    },
    {
      name: 'Сквозное шифрование E2EE (скоро)',
      description: 'Ключи на устройствах, подписанный реестр и Passkey-восстановление.',
    },
    {
      name: 'Diff, PR и расход токенов',
      description: 'Синхронизация комментариев GitHub, слияния и аналитика по участникам.',
    },
  ],
};

const META_DESCRIPTION_BY_LOCALE: Record<LandingSeoLocale, string> = {
  en: 'Run Claude Code, Codex, Antigravity, Kimi, Pi, and ACP agents in parallel on desktop and native iOS/Android. Stable remote control, remote browser & mobile simulators, Daily Notes, Agent Roles, team permissions, and E2EE.',
  zh: 'Lody 是全平台 AI Agent 工作区：沿用 Claude Code、Codex、Antigravity 等订阅，桌面多开并行、原生 iOS/Android 随时掌控、稳定远程控制与浏览器/模拟器预览、每日笔记、Agent Role 定时任务、团队三级权限与端到端加密。',
  'zh-hant':
    'Lody 是全平台 AI Agent 工作區：沿用 Claude Code、Codex、Antigravity 等訂閱，結合桌面多開並行、原生 iOS/Android、穩定遠端控制、瀏覽器與模擬器預覽、每日筆記、Agent Role、團隊三級權限與端對端加密。',
  ja: 'Claude Code・Codex・Antigravity・ACP を並列実行できる AI エージェントワークスペース。デスクトップ並列、ネイティブ iOS/Android、遠隔ブラウザ＆シミュレーター、デイリーノート、Agent Role、チーム権限、E2EE を統合。',
  ko: 'Claude Code, Codex, Antigravity 및 ACP 에이전트를 데스크톱과 네이티브 iOS/Android에서 병렬 실행하세요. 안정적인 원격 제어, 브라우저 및 시뮬레이터, 데일리 노트, Agent Role, 3단계 팀 권한과 E2EE 지원.',
  es: 'Ejecuta Claude Code, Codex, Antigravity y agentes ACP en paralelo en escritorio y apps nativas iOS/Android. Control remoto estable, navegador y simuladores remotos, Notas diarias, Agent Roles, permisos de equipo y E2EE.',
  fr: 'Exécutez Claude Code, Codex, Antigravity et ACP en parallèle sur ordinateur et mobile natif iOS/Android. Contrôle à distance stable, navigateur et simulateurs distants, Notes quotidiennes, Agent Roles, permissions d’équipe et E2EE.',
  ru: 'Запускайте Claude Code, Codex, Antigravity и ACP параллельно на десктопе и нативных iOS/Android. Стойкий удалённый контроль, удалённый браузер и симуляторы, ежедневные заметки, Agent Roles, права команды и E2EE.',
};

const PAGE_TITLE_BY_LOCALE: Record<LandingSeoLocale, string> = {
  en: 'Lody: AI Agent Workspace for Desktop & Native Mobile',
  zh: 'Lody：AI Agent 工作区，桌面并行、原生手机与团队协作',
  'zh-hant': 'Lody：AI Agent 工作區，桌面並行、原生行動與團隊協作',
  ja: 'Lody：AI エージェントワークスペース（デスクトップ＆モバイル）',
  ko: 'Lody: AI 에이전트 워크스페이스 (데스크톱 및 네이티브 모바일)',
  es: 'Lody: Espacio de trabajo para agentes IA en escritorio y móvil',
  fr: 'Lody : Espace de travail pour agents IA sur ordinateur et mobile',
  ru: 'Lody: Рабочее пространство для ИИ-агентов',
};

const OFFERS_DESCRIPTION_BY_LOCALE: Record<LandingSeoLocale, string> = {
  en: 'Free tier and Plus plans; bring your own agent subscriptions',
  zh: '提供免费版与 Plus 方案，直接沿用已有 Agent 订阅',
  'zh-hant': '提供免費版與 Plus 方案，直接沿用既有 Agent 訂閱',
  ja: '無料プランと Plus プランを提供（既存サブスクリプション利用可）',
  ko: '무료 및 Plus 플랜 제공(기존 구독 연동 가능)',
  es: 'Planes Free y Plus; usa tus propias suscripciones',
  fr: 'Offre gratuite et forfaits Plus ; utilisez vos abonnements',
  ru: 'Бесплатный тариф и планы Plus со своими подписками',
};

const LANDING_URL_BY_LOCALE: Record<LandingSeoLocale, string> = {
  en: 'https://lody.ai/',
  zh: 'https://lody.ai/zh/',
  'zh-hant': 'https://lody.ai/zh-hant/',
  ja: 'https://lody.ai/ja/',
  ko: 'https://lody.ai/ko/',
  es: 'https://lody.ai/es/',
  fr: 'https://lody.ai/fr/',
  ru: 'https://lody.ai/ru/',
};

export function landingSeoKeywords(locale: LandingSeoLocale): LandingKeywordMap {
  return KEYWORDS_BY_LOCALE[locale];
}

export function landingFeatures(locale: LandingSeoLocale): readonly LandingFeatureItem[] {
  return FEATURES_BY_LOCALE[locale];
}

export function landingMetaDescription(locale: LandingSeoLocale): string {
  return META_DESCRIPTION_BY_LOCALE[locale];
}

export function landingPageTitle(locale: LandingSeoLocale): string {
  return PAGE_TITLE_BY_LOCALE[locale];
}

/**
 * Single `@graph` JSON-LD document (Organization + WebSite +
 * SoftwareApplication) emitted in static HTML for search engines and AI crawlers.
 */
export function landingJsonLd(locale: LandingSeoLocale): Record<string, unknown> {
  const features = landingFeatures(locale);
  const url = LANDING_URL_BY_LOCALE[locale];
  const inLanguage = IN_LANGUAGE_BY_LOCALE[locale];
  const description = landingMetaDescription(locale);

  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        '@id': 'https://lody.ai/#organization',
        name: 'Lody',
        url: 'https://lody.ai/',
        logo: 'https://lody.ai/_docs-assets/logo-96.png',
        sameAs: [
          'https://github.com/LodyAI/Lody',
          'https://x.com/lody_ai',
          'https://discord.gg/E8mZtMu38s',
        ],
      },
      {
        '@type': 'WebSite',
        '@id': `${url}#website`,
        name: 'Lody',
        url,
        inLanguage,
        publisher: { '@id': 'https://lody.ai/#organization' },
      },
      {
        '@type': 'SoftwareApplication',
        '@id': `${url}#software`,
        name: 'Lody',
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'macOS, Windows, Linux, iOS, Android, Web',
        inLanguage,
        url,
        downloadUrl: 'https://lody.ai/download/',
        description,
        publisher: { '@id': 'https://lody.ai/#organization' },
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
          description: OFFERS_DESCRIPTION_BY_LOCALE[locale],
        },
        featureList: features.map((f) => f.name),
        about: features.map((f) => ({
          '@type': 'Thing',
          name: f.name,
          description: f.description,
        })),
      },
    ],
  };
}
