import type { SiteLocale } from '../src/site-pages/shared';

// Keep short sidebar labels in MDX. Send only the current page's title to the browser.
type GuideTitles = Record<
  | 'index'
  | 'quickstart'
  | 'github'
  | 'cli-runtimes'
  | 'mobile'
  | 'lody-review'
  | 'preview'
  | 'skills'
  | 'worktrees',
  string
>;

const titles: Record<SiteLocale, GuideTitles & Record<string, string>> = {
  en: {
    'lody-skills': 'Install official Lody Skills (lody & lody-cli) for external agents and bots',
    'prompt-shortcuts':
      'Create reusable workspace Prompt Shortcuts (/commands) with scope and mentions',
    index: 'Lody Docs — Set up Codex, Claude Code and other coding agents',
    quickstart: 'Install Lody and connect your first coding agent',
    github: 'Connect GitHub repositories and track pull requests',
    'cli-runtimes': 'Run ACP agents and configure custom CLI commands',
    mobile: 'Review code and approve agent requests on iOS and Android',
    'lody-review': 'Lody Review — Share code reviews as HTML reports',
    preview: 'Lody Preview — Inspect and annotate live web apps',
    skills: 'Find and use agent skills in a project',
    worktrees: 'Isolate parallel agent tasks with Git worktrees',
  },
  zh: {
    'lody-skills': '安装官方 Lody Skills（lody 与 lody-cli），让外部 Agent 通过 CLI 派发任务',
    'prompt-shortcuts': '创建带作用域与内嵌引用的工作区 Prompt 快捷指令（/命令）',
    'agent-roles': '创建自定义 Agent 角色，保存模型、权限和指令',
    'claude-codex-capabilities': 'Claude Code 和 Codex 在 Lody 中支持哪些功能？',
    mention: '用 @ 提及对话、文件、Issue 和 PR',
    index: 'Lody 文档 — 接入 Codex、Claude Code 等编程 Agent',
    quickstart: '安装 Lody 并接入第一个编程 Agent',
    github: '连接 GitHub 仓库，跟踪 PR 和 CI 状态',
    'cli-runtimes': '运行 ACP Agent 和配置自定义 CLI 命令',
    mobile: '在 iPhone 和安卓手机上查看代码改动、审批请求',
    'lody-review': 'Lody Review — 生成并分享代码审查报告',
    preview: 'Lody Preview — 实时预览网页，直接在页面上批注',
    skills: '查看和使用项目里的 Agent 技能',
    worktrees: '用 Git Worktree 隔离并行开发任务',
  },
  'zh-hant': {
    'lody-skills': '安裝官方 Lody Skills（lody 與 lody-cli），讓外部 Agent 透過 CLI 派發任務',
    'prompt-shortcuts': '建立含作用域與內嵌引用的工作區 Prompt 快捷指令（/指令）',
    index: 'Lody 文件 — 連接 Codex、Claude Code 等程式開發代理',
    quickstart: '安裝 Lody 並設定第一個程式開發代理',
    github: '連結 GitHub 儲存庫並追蹤 PR 和 CI 狀態',
    'cli-runtimes': '執行 ACP 代理與設定自訂 CLI 指令',
    mobile: '在 iPhone 和 Android 手機上檢視程式碼變更與核准請求',
    'lody-review': 'Lody Review — 產生並分享程式碼審查報告',
    preview: 'Lody Preview — 即時預覽網頁並加入註解',
    skills: '檢視及使用專案中的代理技能',
    worktrees: '使用 Git Worktree 隔離平行開發工作',
  },
  ja: {
    'lody-skills':
      '公式 Lody Skills（lody / lody-cli）を導入して外部エージェントからタスクを委譲する',
    'prompt-shortcuts': 'スコープとメンション付きのプロンプトショートカット（/コマンド）を作成する',
    notification: 'プッシュ通知を設定する',
    index: 'Lody ドキュメント — Codex や Claude Code の設定と使い方',
    quickstart: 'Lody のインストールと最初のエージェントの設定',
    github: 'GitHub リポジトリの接続とプルリクエストの確認',
    'cli-runtimes': 'ACP エージェントの実行と CLI コマンドの設定',
    mobile: 'iOS・Android でコードの変更を確認し、リクエストを承認する',
    'lody-review': 'Lody Review でコードレビューを HTML レポートにして共有する',
    preview: 'Lody Preview で Web ページをプレビューして注釈を付ける',
    skills: 'プロジェクトのエージェントスキルを探して使う',
    worktrees: 'Git ワークツリーで並行作業を分離する',
  },
  ko: {
    'lody-skills': '공식 Lody Skills(lody, lody-cli) 설치로 외부 에이전트에서 CLI 작업 위임하기',
    'prompt-shortcuts': '범위와 멘션이 포함된 워크스페이스 프롬프트 단축키(/명령) 만들기',
    index: 'Lody 문서 — Codex와 Claude Code 설정 및 사용법',
    quickstart: 'Lody 설치 및 첫 코딩 에이전트 연결',
    github: 'GitHub 저장소 연결과 풀 리퀘스트 추적',
    'cli-runtimes': 'ACP 에이전트 실행 및 사용자 지정 CLI 명령 설정',
    mobile: 'iOS와 Android에서 코드 변경 확인 및 요청 승인',
    'lody-review': 'Lody Review로 코드 리뷰를 HTML 보고서로 공유하기',
    preview: 'Lody Preview로 웹 페이지 미리 보기 및 주석 추가',
    skills: '프로젝트의 에이전트 스킬 찾기 및 사용',
    worktrees: 'Git 워크트리로 병렬 작업 분리하기',
  },
  es: {
    'lody-skills': 'Instala Lody Skills oficiales (lody y lody-cli) para agentes y bots externos',
    'prompt-shortcuts': 'Crea atajos de prompt (/comandos) reutilizables con alcance y menciones',
    index: 'Documentación de Lody — Configura Codex y Claude Code',
    quickstart: 'Instala Lody y conecta tu primer agente de programación',
    github: 'Conecta repositorios de GitHub y sigue tus pull requests',
    'cli-runtimes': 'Ejecuta agentes ACP y configura comandos de la CLI',
    mobile: 'Revisa cambios y aprueba solicitudes en iOS y Android',
    'lody-review': 'Lody Review — Comparte revisiones de código en HTML',
    preview: 'Lody Preview — Previsualiza y anota páginas web en vivo',
    skills: 'Busca y usa habilidades de agentes en tu proyecto',
    worktrees: 'Aísla tareas paralelas con worktrees de Git',
  },
  fr: {
    'lody-skills':
      'Installer les Lody Skills officiels (lody et lody-cli) pour agents et bots externes',
    'prompt-shortcuts':
      'Créer des raccourcis de prompt (/commandes) réutilisables avec portée et mentions',
    mention: 'Mentionner une conversation ou un fichier avec @',
    notification: 'Configurer les notifications push',
    session: 'Créer et gérer des sessions de développement',
    index: 'Documentation Lody — Configurer Codex et Claude Code',
    quickstart: 'Installer Lody et connecter son premier agent de code',
    github: 'Connecter des dépôts GitHub et suivre les pull requests',
    'cli-runtimes': 'Lancer des agents ACP et configurer les commandes CLI',
    mobile: 'Vérifier les modifications et approuver les demandes sur iOS et Android',
    'lody-review': 'Lody Review — Partager une revue de code au format HTML',
    preview: 'Lody Preview — Prévisualiser et annoter une page web',
    skills: 'Rechercher et utiliser les compétences des agents du projet',
    worktrees: 'Isoler les tâches parallèles avec les worktrees Git',
  },
  ru: {
    'lody-skills':
      'Установка официальных Lody Skills (lody и lody-cli) для внешних агентов и ботов',
    'prompt-shortcuts':
      'Создание переиспользуемых быстрых промптов (/команд) с областью и упоминаниями',
    index: 'Документация Lody — Настройка Codex и Claude Code',
    quickstart: 'Установка Lody и подключение первого агента',
    github: 'Подключение репозиториев GitHub и отслеживание пул-реквестов',
    'cli-runtimes': 'Запуск агентов ACP и настройка команд CLI',
    mobile: 'Просмотр изменений и одобрение запросов на iOS и Android',
    'lody-review': 'Lody Review — Как поделиться HTML-отчётом о проверке кода',
    preview: 'Lody Preview — Предпросмотр страниц и комментарии к элементам',
    skills: 'Поиск и использование навыков агентов в проекте',
    worktrees: 'Параллельные задачи в отдельных рабочих деревьях Git',
  },
};

export function docsSearchTitle(locale: SiteLocale, slug: string | undefined) {
  const guides: Readonly<Record<string, string>> = titles[locale];
  const key = slug ?? 'index';
  return Object.hasOwn(guides, key) ? guides[key] : undefined;
}
