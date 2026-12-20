import type { SiteLocale } from '../src/site-pages/shared';

// Keep short sidebar labels in MDX. Send only the current page's title to the browser.
type GuideTitles = Record<
  | 'index'
  | 'quickstart'
  | 'github'
  | 'cli-runtimes'
  | 'mobile'
  | 'cloud-machine'
  | 'lody-review'
  | 'preview'
  | 'skills'
  | 'worktrees',
  string
>;

const titles: Record<SiteLocale, GuideTitles & Record<string, string>> = {
  en: {
    index: 'Lody Docs — Set up Codex, Claude Code and other coding agents',
    quickstart: 'Install Lody and connect your first coding agent',
    github: 'Connect GitHub repositories and track pull requests',
    'cli-runtimes': 'Run ACP agents and configure custom CLI commands',
    mobile: 'Review code and approve agent requests on iOS and Android',
    'cloud-machine': 'Lody Cloud Machine — Run coding agents on managed Linux',
    'lody-review': 'Lody Review — Share code reviews as HTML reports',
    preview: 'Lody Preview — Inspect and annotate live web apps',
    skills: 'Find and use agent skills in a project',
    worktrees: 'Isolate parallel agent tasks with Git worktrees',
  },
  zh: {
    'agent-roles': '创建自定义 Agent 角色，保存模型、权限和指令',
    'claude-codex-capabilities': 'Claude Code 和 Codex 在 Lody 中支持哪些功能？',
    mention: '用 @ 提及对话、文件、Issue 和 PR',
    index: 'Lody 文档 — 接入 Codex、Claude Code 等编程 Agent',
    quickstart: '安装 Lody 并接入第一个编程 Agent',
    github: '连接 GitHub 仓库，跟踪 PR 和 CI 状态',
    'cli-runtimes': '运行 ACP Agent 和配置自定义 CLI 命令',
    mobile: '在 iPhone 和安卓手机上查看代码改动、审批请求',
    'cloud-machine': 'Lody 云主机 — 在云端 Linux 上运行编程 Agent',
    'lody-review': 'Lody Review — 生成并分享代码审查报告',
    preview: 'Lody Preview — 实时预览网页，直接在页面上批注',
    skills: '查看和使用项目里的 Agent 技能',
    worktrees: '用 Git Worktree 隔离并行开发任务',
  },
  'zh-hant': {
    index: 'Lody 文件 — 連接 Codex、Claude Code 等程式開發代理',
    quickstart: '安裝 Lody 並設定第一個程式開發代理',
    github: '連結 GitHub 儲存庫並追蹤 PR 和 CI 狀態',
    'cli-runtimes': '執行 ACP 代理與設定自訂 CLI 指令',
    mobile: '在 iPhone 和 Android 手機上檢視程式碼變更與核准請求',
    'cloud-machine': 'Lody 雲端主機 — 在 Linux 執行程式開發代理',
    'lody-review': 'Lody Review — 產生並分享程式碼審查報告',
    preview: 'Lody Preview — 即時預覽網頁並加入註解',
    skills: '檢視及使用專案中的代理技能',
    worktrees: '使用 Git Worktree 隔離平行開發工作',
  },
  ja: {
    notification: 'プッシュ通知を設定する',
    index: 'Lody ドキュメント — Codex や Claude Code の設定と使い方',
    quickstart: 'Lody のインストールと最初のエージェントの設定',
    github: 'GitHub リポジトリの接続とプルリクエストの確認',
    'cli-runtimes': 'ACP エージェントの実行と CLI コマンドの設定',
    mobile: 'iOS・Android でコードの変更を確認し、リクエストを承認する',
    'cloud-machine': 'Lody Cloud Machine で Linux 上のエージェントを実行する',
    'lody-review': 'Lody Review でコードレビューを HTML レポートにして共有する',
    preview: 'Lody Preview で Web ページをプレビューして注釈を付ける',
    skills: 'プロジェクトのエージェントスキルを探して使う',
    worktrees: 'Git ワークツリーで並行作業を分離する',
  },
  ko: {
    index: 'Lody 문서 — Codex와 Claude Code 설정 및 사용법',
    quickstart: 'Lody 설치 및 첫 코딩 에이전트 연결',
    github: 'GitHub 저장소 연결과 풀 리퀘스트 추적',
    'cli-runtimes': 'ACP 에이전트 실행 및 사용자 지정 CLI 명령 설정',
    mobile: 'iOS와 Android에서 코드 변경 확인 및 요청 승인',
    'cloud-machine': 'Lody Cloud Machine에서 Linux 코딩 에이전트 실행',
    'lody-review': 'Lody Review로 코드 리뷰를 HTML 보고서로 공유하기',
    preview: 'Lody Preview로 웹 페이지 미리 보기 및 주석 추가',
    skills: '프로젝트의 에이전트 스킬 찾기 및 사용',
    worktrees: 'Git 워크트리로 병렬 작업 분리하기',
  },
  es: {
    index: 'Documentación de Lody — Configura Codex y Claude Code',
    quickstart: 'Instala Lody y conecta tu primer agente de programación',
    github: 'Conecta repositorios de GitHub y sigue tus pull requests',
    'cli-runtimes': 'Ejecuta agentes ACP y configura comandos de la CLI',
    mobile: 'Revisa cambios y aprueba solicitudes en iOS y Android',
    'cloud-machine': 'Lody Cloud Machine — Ejecuta agentes en Linux en la nube',
    'lody-review': 'Lody Review — Comparte revisiones de código en HTML',
    preview: 'Lody Preview — Previsualiza y anota páginas web en vivo',
    skills: 'Busca y usa habilidades de agentes en tu proyecto',
    worktrees: 'Aísla tareas paralelas con worktrees de Git',
  },
  fr: {
    mention: 'Mentionner une conversation ou un fichier avec @',
    notification: 'Configurer les notifications push',
    session: 'Créer et gérer des sessions de développement',
    index: 'Documentation Lody — Configurer Codex et Claude Code',
    quickstart: 'Installer Lody et connecter son premier agent de code',
    github: 'Connecter des dépôts GitHub et suivre les pull requests',
    'cli-runtimes': 'Lancer des agents ACP et configurer les commandes CLI',
    mobile: 'Vérifier les modifications et approuver les demandes sur iOS et Android',
    'cloud-machine': 'Lody Cloud Machine — Exécuter des agents sous Linux dans le cloud',
    'lody-review': 'Lody Review — Partager une revue de code au format HTML',
    preview: 'Lody Preview — Prévisualiser et annoter une page web',
    skills: 'Rechercher et utiliser les compétences des agents du projet',
    worktrees: 'Isoler les tâches parallèles avec les worktrees Git',
  },
  ru: {
    index: 'Документация Lody — Настройка Codex и Claude Code',
    quickstart: 'Установка Lody и подключение первого агента',
    github: 'Подключение репозиториев GitHub и отслеживание пул-реквестов',
    'cli-runtimes': 'Запуск агентов ACP и настройка команд CLI',
    mobile: 'Просмотр изменений и одобрение запросов на iOS и Android',
    'cloud-machine': 'Lody Cloud Machine — Запуск агентов в облаке на Linux',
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
