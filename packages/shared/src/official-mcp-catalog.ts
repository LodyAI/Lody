import type { McpConnectionSpec, WorkspaceMcpServerMeta } from './workspace-mcp';
import type { McpServerId } from './ids';

/**
 * Lody's maintained catalog of MCP services. Each entry below is complete on its
 * own: connection, sign-in, the description in every product language and its
 * logo. Settings cards, `lody mcp catalog` / `add --official` and the Agent's
 * `lody_catalog` all read this list, so adding a service means adding one entry.
 * A logo from a source not yet in `OfficialMcpLogoSource` also needs its notice
 * in THIRD_PARTY_NOTICES.md.
 *
 * Adding one writes an ordinary `WorkspaceMcpServerMeta` row, so sessions,
 * defaults and authentication need no template awareness. Rows carry no template
 * id; `findOfficialMcpTemplate` recognises an entry by its endpoint.
 */
export type OfficialMcpTemplateId = string;

/** The product languages; English is required and is every other language's fallback. */
export const OFFICIAL_MCP_LOCALES = [
  'en',
  'zh_CN',
  'zh_Hant',
  'ja',
  'ko',
  'es',
  'fr',
  'ru',
] as const;
export type OfficialMcpLocale = (typeof OFFICIAL_MCP_LOCALES)[number];

/**
 * - `none`: works anonymously.
 * - `oauth`: the service's own sign-in; each machine authorizes in its local vault.
 * - `token`: a personal token stored in the machine's vault or read from `${VAR}`.
 */
export type OfficialMcpAuthentication = 'none' | 'oauth' | 'token';

/** Licensed logo sources; each has an entry in THIRD_PARTY_NOTICES.md. */
export type OfficialMcpLogoSource = 'simple-icons' | 'lobe-icons' | 'context7' | 'playwright-dev';

export type OfficialMcpLogoShape =
  | { kind: 'path'; d: string; fill: string; fillRule?: 'evenodd' }
  | { kind: 'rect'; width: string; height: string; rx: string; fill: string };

type OfficialMcpTemplateBase = {
  id: OfficialMcpTemplateId;
  name: string;
  publisher: string;
  description: { en: string } & Partial<Record<OfficialMcpLocale, string>>;
  category: 'documentation' | 'search' | 'productivity' | 'development' | 'design' | 'browser';
  /**
   * The shared connection an added entry starts from, never with credentials.
   * `createMcpServerFromOfficialTemplate` marks OAuth entries
   * `authentication: 'local'`; token entries stay unmarked so a `${VAR}`
   * reference remains a complete shared connection.
   */
  connection: McpConnectionSpec;
  /** The provider's public documentation page. Never fetched by Lody. */
  documentationUrl: string;
  /** Preview or review-pending templates are hidden until the Beta MCP integrations gate is on. */
  beta?: true;
  /** stdio templates are recognised by package, so a pinned version still matches. */
  packageName?: string;
  /**
   * Inlined, never fetched. `currentColor` fills follow the label colour so black
   * marks stay visible in dark mode; `fullBleed` marks already are a tile.
   * Without a logo, surfaces draw the name's initials.
   */
  logo?: {
    source: OfficialMcpLogoSource;
    viewBox: string;
    fullBleed?: boolean;
    shapes: OfficialMcpLogoShape[];
  };
};

export type OfficialMcpTemplate = OfficialMcpTemplateBase &
  (
    | { authentication: 'none' | 'oauth' }
    | {
        authentication: 'token';
        /** Sent as a bearer token; the editor offers `${VAR}` with this name. */
        tokenEnvironmentVariable: string;
      }
  );

export const OFFICIAL_MCP_TEMPLATES: readonly OfficialMcpTemplate[] = [
  {
    id: 'context7',
    name: 'Context7',
    publisher: 'Upstash',
    description: {
      en: 'Up-to-date library documentation and code examples.',
      zh_CN: '最新的库文档与代码示例。',
      zh_Hant: '最新的函式庫文件與程式碼範例。',
      ja: '最新のライブラリドキュメントとコード例。',
      ko: '최신 라이브러리 문서와 코드 예제.',
      es: 'Documentación de librerías y ejemplos de código actualizados.',
      fr: 'Documentation de bibliothèques et exemples de code à jour.',
      ru: 'Актуальная документация библиотек и примеры кода.',
    },
    category: 'documentation',
    authentication: 'none',
    connection: { transport: 'http', url: 'https://mcp.context7.com/mcp' },
    documentationUrl: 'https://github.com/upstash/context7',
    logo: {
      source: 'context7',
      viewBox: '0 0 28 28',
      fullBleed: true,
      shapes: [
        { kind: 'rect', width: '28', height: '28', rx: '4', fill: '#059669' },
        {
          kind: 'path',
          fill: 'white',
          d: 'M10.5724 15.2565C10.5724 17.5025 9.6613 19.3778 8.17805 21.1047H11.6319L11.6319 22.7786H6.33459V21.1895C7.95557 19.3566 8.58065 17.8628 8.58065 15.2565L10.5724 15.2565Z',
        },
        {
          kind: 'path',
          fill: 'white',
          d: 'M17.4276 15.2565C17.4276 17.5025 18.3387 19.3778 19.822 21.1047H16.3681V22.7786H21.6654V21.1895C20.0444 19.3566 19.4194 17.8628 19.4194 15.2565H17.4276Z',
        },
        {
          kind: 'path',
          fill: 'white',
          d: 'M10.5724 12.7435C10.5724 10.4975 9.66131 8.62224 8.17807 6.89532L11.6319 6.89532V5.22137L6.33461 5.22137V6.81056C7.95558 8.64343 8.58066 10.1373 8.58066 12.7435L10.5724 12.7435Z',
        },
        {
          kind: 'path',
          fill: 'white',
          d: 'M17.4276 12.7435C17.4276 10.4975 18.3387 8.62224 19.822 6.89532L16.3681 6.89532L16.3681 5.22138L21.6654 5.22138V6.81056C20.0444 8.64343 19.4194 10.1373 19.4194 12.7435H17.4276Z',
        },
      ],
    },
  },
  {
    id: 'deepwiki',
    name: 'DeepWiki',
    publisher: 'Cognition',
    description: {
      en: 'Ask questions about public GitHub repositories.',
      zh_CN: '就公开 GitHub 仓库提问。',
      zh_Hant: '針對公開 GitHub 儲存庫提問。',
      ja: '公開 GitHub リポジトリについて質問できます。',
      ko: '공개 GitHub 저장소에 대해 질문합니다.',
      es: 'Haz preguntas sobre repositorios públicos de GitHub.',
      fr: 'Posez des questions sur des dépôts GitHub publics.',
      ru: 'Вопросы о публичных репозиториях GitHub.',
    },
    category: 'documentation',
    authentication: 'none',
    connection: { transport: 'http', url: 'https://mcp.deepwiki.com/mcp' },
    documentationUrl: 'https://docs.devin.ai/work-with-devin/deepwiki-mcp',
  },
  {
    id: 'microsoft-learn',
    name: 'Microsoft Learn',
    publisher: 'Microsoft',
    description: {
      en: 'Search official Microsoft and Azure documentation.',
      zh_CN: '搜索 Microsoft 与 Azure 官方文档。',
      zh_Hant: '搜尋 Microsoft 與 Azure 官方文件。',
      ja: 'Microsoft と Azure の公式ドキュメントを検索。',
      ko: 'Microsoft 및 Azure 공식 문서를 검색합니다.',
      es: 'Busca en la documentación oficial de Microsoft y Azure.',
      fr: 'Recherchez dans la documentation officielle Microsoft et Azure.',
      ru: 'Поиск по официальной документации Microsoft и Azure.',
    },
    category: 'documentation',
    authentication: 'none',
    connection: { transport: 'http', url: 'https://learn.microsoft.com/api/mcp' },
    documentationUrl: 'https://learn.microsoft.com/training/support/mcp',
    logo: {
      source: 'lobe-icons',
      viewBox: '0 0 24 24',
      shapes: [
        { kind: 'path', fill: '#F25022', d: 'M11.49 2H2v9.492h9.492V2h-.002z' },
        { kind: 'path', fill: '#7FBA00', d: 'M22 2h-9.492v9.492H22V2z' },
        { kind: 'path', fill: '#00A4EF', d: 'M11.49 12.508H2V22h9.492v-9.492h-.002z' },
        { kind: 'path', fill: '#FFB900', d: 'M22 12.508h-9.492V22H22v-9.492z' },
      ],
    },
  },
  {
    id: 'cloudflare-docs',
    name: 'Cloudflare Docs',
    publisher: 'Cloudflare',
    description: {
      en: 'Search Cloudflare developer documentation.',
      zh_CN: '搜索 Cloudflare 开发者文档。',
      zh_Hant: '搜尋 Cloudflare 開發者文件。',
      ja: 'Cloudflare 開発者ドキュメントを検索。',
      ko: 'Cloudflare 개발자 문서를 검색합니다.',
      es: 'Busca en la documentación para desarrolladores de Cloudflare.',
      fr: 'Recherchez dans la documentation développeur Cloudflare.',
      ru: 'Поиск по документации Cloudflare для разработчиков.',
    },
    category: 'documentation',
    authentication: 'none',
    connection: { transport: 'http', url: 'https://docs.mcp.cloudflare.com/mcp' },
    documentationUrl: 'https://developers.cloudflare.com/agents/model-context-protocol/',
    logo: {
      source: 'lobe-icons',
      viewBox: '0 0 24 24',
      shapes: [
        {
          kind: 'path',
          fill: '#F38020',
          d: 'M16.493 17.4c.135-.52.08-.983-.161-1.338-.215-.328-.592-.519-1.05-.519l-8.663-.109a.148.148 0 01-.135-.082c-.027-.054-.027-.109-.027-.163.027-.082.108-.164.189-.164l8.744-.11c1.05-.054 2.153-.9 2.556-1.937l.511-1.31c.027-.055.027-.11.027-.164C17.92 8.91 15.66 7 12.942 7c-2.503 0-4.628 1.638-5.381 3.903a2.432 2.432 0 00-1.803-.491c-1.21.109-2.153 1.092-2.287 2.32-.027.328 0 .628.054.9C1.56 13.688 0 15.326 0 17.319c0 .19.027.355.027.545 0 .082.08.137.161.137h15.983c.08 0 .188-.055.215-.164l.107-.437',
        },
        {
          kind: 'path',
          fill: '#FCAD32',
          d: 'M19.238 11.75h-.242c-.054 0-.108.054-.135.109l-.35 1.2c-.134.52-.08.983.162 1.338.215.328.592.518 1.05.518l1.855.11c.054 0 .108.027.135.082.027.054.027.109.027.163-.027.082-.108.164-.188.164l-1.91.11c-1.05.054-2.153.9-2.557 1.937l-.134.355c-.027.055.026.137.107.137h6.592c.081 0 .162-.055.162-.137.107-.41.188-.846.188-1.31-.027-2.62-2.153-4.777-4.762-4.777',
        },
      ],
    },
  },
  {
    id: 'linear',
    name: 'Linear',
    publisher: 'Linear',
    description: {
      en: 'Find, create and update Linear issues and projects.',
      zh_CN: '查找、创建和更新 Linear 议题与项目。',
      zh_Hant: '尋找、建立和更新 Linear 議題與專案。',
      ja: 'Linear の課題とプロジェクトを検索・作成・更新。',
      ko: 'Linear 이슈와 프로젝트를 찾고 만들고 업데이트합니다.',
      es: 'Busca, crea y actualiza issues y proyectos de Linear.',
      fr: 'Trouvez, créez et mettez à jour les tickets et projets Linear.',
      ru: 'Поиск, создание и обновление задач и проектов Linear.',
    },
    category: 'productivity',
    authentication: 'oauth',
    connection: { transport: 'http', url: 'https://mcp.linear.app/mcp' },
    documentationUrl: 'https://linear.app/docs/mcp',
    logo: {
      source: 'simple-icons',
      viewBox: '0 0 24 24',
      shapes: [
        {
          kind: 'path',
          fill: '#5E6AD2',
          d: 'M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z',
        },
      ],
    },
  },
  {
    id: 'sentry',
    name: 'Sentry',
    publisher: 'Sentry',
    description: {
      en: 'Investigate Sentry issues, errors and releases.',
      zh_CN: '排查 Sentry 问题、错误与发布。',
      zh_Hant: '排查 Sentry 問題、錯誤與發布。',
      ja: 'Sentry の課題・エラー・リリースを調査。',
      ko: 'Sentry 이슈, 오류, 릴리스를 조사합니다.',
      es: 'Investiga issues, errores y releases de Sentry.',
      fr: 'Analysez les problèmes, erreurs et versions Sentry.',
      ru: 'Разбор проблем, ошибок и релизов Sentry.',
    },
    category: 'development',
    authentication: 'oauth',
    connection: { transport: 'http', url: 'https://mcp.sentry.dev/mcp' },
    documentationUrl: 'https://mcp.sentry.dev/',
    logo: {
      source: 'simple-icons',
      viewBox: '0 0 24 24',
      shapes: [
        {
          kind: 'path',
          fill: 'currentColor',
          d: 'M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z',
        },
      ],
    },
  },
  {
    id: 'notion',
    name: 'Notion',
    publisher: 'Notion',
    description: {
      en: 'Search and edit pages and databases in Notion.',
      zh_CN: '搜索和编辑 Notion 页面与数据库。',
      zh_Hant: '搜尋和編輯 Notion 頁面與資料庫。',
      ja: 'Notion のページとデータベースを検索・編集。',
      ko: 'Notion 페이지와 데이터베이스를 검색하고 편집합니다.',
      es: 'Busca y edita páginas y bases de datos de Notion.',
      fr: 'Recherchez et modifiez des pages et bases Notion.',
      ru: 'Поиск и редактирование страниц и баз данных Notion.',
    },
    category: 'productivity',
    authentication: 'oauth',
    connection: { transport: 'http', url: 'https://mcp.notion.com/mcp' },
    documentationUrl: 'https://developers.notion.com/guides/mcp/overview',
    logo: {
      source: 'simple-icons',
      viewBox: '0 0 24 24',
      shapes: [
        {
          kind: 'path',
          fill: 'currentColor',
          d: 'M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z',
        },
      ],
    },
  },
  {
    id: 'supabase',
    name: 'Supabase',
    publisher: 'Supabase',
    description: {
      en: 'Manage Supabase projects, databases and edge functions.',
      zh_CN: '管理 Supabase 项目、数据库与 Edge Functions。',
      zh_Hant: '管理 Supabase 專案、資料庫與 Edge Functions。',
      ja: 'Supabase のプロジェクト・データベース・Edge Functions を管理。',
      ko: 'Supabase 프로젝트, 데이터베이스, 엣지 함수를 관리합니다.',
      es: 'Gestiona proyectos, bases de datos y edge functions de Supabase.',
      fr: 'Gérez projets, bases de données et edge functions Supabase.',
      ru: 'Управление проектами, базами данных и edge-функциями Supabase.',
    },
    category: 'development',
    authentication: 'oauth',
    connection: {
      transport: 'http',
      url: 'https://mcp.supabase.com/mcp',
    },
    documentationUrl: 'https://supabase.com/docs/guides/ai-tools/mcp',
    logo: {
      source: 'simple-icons',
      viewBox: '0 0 24 24',
      shapes: [
        {
          kind: 'path',
          fill: '#3ECF8E',
          d: 'M11.9 1.036c-.015-.986-1.26-1.41-1.874-.637L.764 12.05C-.33 13.427.65 15.455 2.409 15.455h9.579l.113 7.51c.014.985 1.259 1.408 1.873.636l9.262-11.653c1.093-1.375.113-3.403-1.645-3.403h-9.642z',
        },
      ],
    },
  },
  {
    id: 'github',
    name: 'GitHub',
    publisher: 'GitHub',
    description: {
      en: 'Work with repositories, issues and pull requests on GitHub.',
      zh_CN: '处理 GitHub 上的仓库、议题与拉取请求。',
      zh_Hant: '處理 GitHub 上的儲存庫、議題與拉取請求。',
      ja: 'GitHub のリポジトリ・課題・プルリクエストを操作。',
      ko: 'GitHub 저장소, 이슈, 풀 리퀘스트를 다룹니다.',
      es: 'Trabaja con repositorios, issues y pull requests de GitHub.',
      fr: 'Travaillez avec dépôts, tickets et pull requests GitHub.',
      ru: 'Работа с репозиториями, задачами и pull request в GitHub.',
    },
    category: 'development',
    authentication: 'token',
    connection: { transport: 'http', url: 'https://api.githubcopilot.com/mcp/' },
    tokenEnvironmentVariable: 'GITHUB_PERSONAL_ACCESS_TOKEN',
    documentationUrl: 'https://github.com/github/github-mcp-server',
    logo: {
      source: 'simple-icons',
      viewBox: '0 0 24 24',
      shapes: [
        {
          kind: 'path',
          fill: 'currentColor',
          d: 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
        },
      ],
    },
  },
  {
    id: 'playwright',
    name: 'Playwright',
    publisher: 'Microsoft',
    description: {
      en: 'Drive a local browser for testing and web automation.',
      zh_CN: '驱动本地浏览器进行测试与网页自动化。',
      zh_Hant: '驅動本地瀏覽器進行測試與網頁自動化。',
      ja: 'ローカルブラウザを操作してテストや Web 自動化を実行。',
      ko: '로컬 브라우저로 테스트와 웹 자동화를 수행합니다.',
      es: 'Controla un navegador local para pruebas y automatización web.',
      fr: 'Pilotez un navigateur local pour les tests et l’automatisation web.',
      ru: 'Управление локальным браузером для тестов и веб-автоматизации.',
    },
    category: 'browser',
    authentication: 'none',
    connection: { transport: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
    documentationUrl: 'https://github.com/microsoft/playwright-mcp',
    packageName: '@playwright/mcp',
    logo: {
      source: 'playwright-dev',
      viewBox: '0 0 400 400',
      shapes: [
        {
          kind: 'path',
          fill: '#2D4552',
          d: 'M136.444 221.556C123.558 225.213 115.104 231.625 109.535 238.032C114.869 233.364 122.014 229.08 131.652 226.348C141.51 223.554 149.92 223.574 156.869 224.915V219.481C150.941 218.939 144.145 219.371 136.444 221.556ZM108.946 175.876L61.0895 188.484C61.0895 188.484 61.9617 189.716 63.5767 191.36L104.153 180.668C104.153 180.668 103.578 188.077 98.5847 194.705C108.03 187.559 108.946 175.876 108.946 175.876ZM149.005 288.347C81.6582 306.486 46.0272 228.438 35.2396 187.928C30.2556 169.229 28.0799 155.067 27.5 145.928C27.4377 144.979 27.4665 144.179 27.5336 143.446C24.04 143.657 22.3674 145.473 22.7077 150.721C23.2876 159.855 25.4633 174.016 30.4473 192.721C41.2301 233.225 76.8659 311.273 144.213 293.134C158.872 289.185 169.885 281.992 178.152 272.81C170.532 279.692 160.995 285.112 149.005 288.347ZM161.661 128.11V132.903H188.077C187.535 131.206 186.989 129.677 186.447 128.11H161.661Z',
        },
        {
          kind: 'path',
          fill: '#2D4552',
          d: 'M193.981 167.584C205.861 170.958 212.144 179.287 215.465 186.658L228.711 190.42C228.711 190.42 226.904 164.623 203.57 157.995C181.741 151.793 168.308 170.124 166.674 172.496C173.024 167.972 182.297 164.268 193.981 167.584ZM299.422 186.777C277.573 180.547 264.145 198.916 262.535 201.255C268.89 196.736 278.158 193.031 289.837 196.362C301.698 199.741 307.976 208.06 311.307 215.436L324.572 219.212C324.572 219.212 322.736 193.41 299.422 186.777ZM286.262 254.795L176.072 223.99C176.072 223.99 177.265 230.038 181.842 237.869L274.617 263.805C282.255 259.386 286.262 254.795 286.262 254.795ZM209.867 321.102C122.618 297.71 133.166 186.543 147.284 133.865C153.097 112.156 159.073 96.0203 164.029 85.204C161.072 84.5953 158.623 86.1529 156.203 91.0746C150.941 101.747 144.212 119.124 137.7 143.45C123.586 196.127 113.038 307.29 200.283 330.682C241.406 341.699 273.442 324.955 297.323 298.659C274.655 319.19 245.714 330.701 209.867 321.102Z',
        },
        {
          kind: 'path',
          fill: '#E2574C',
          d: 'M161.661 262.296V239.863L99.3324 257.537C99.3324 257.537 103.938 230.777 136.444 221.556C146.302 218.762 154.713 218.781 161.661 220.123V128.11H192.869C189.471 117.61 186.184 109.526 183.423 103.909C178.856 94.612 174.174 100.775 163.545 109.665C156.059 115.919 137.139 129.261 108.668 136.933C80.1966 144.61 57.179 142.574 47.5752 140.911C33.9601 138.562 26.8387 135.572 27.5049 145.928C28.0847 155.062 30.2605 169.224 35.2445 187.928C46.0272 228.433 81.663 306.481 149.01 288.342C166.602 283.602 179.019 274.233 187.626 262.291H161.661V262.296ZM61.0848 188.484L108.946 175.876C108.946 175.876 107.551 194.288 89.6087 199.018C71.6614 203.743 61.0848 188.484 61.0848 188.484Z',
        },
        {
          kind: 'path',
          fill: '#2EAD33',
          d: 'M341.786 129.174C329.345 131.355 299.498 134.072 262.612 124.185C225.716 114.304 201.236 97.0224 191.537 88.8994C177.788 77.3834 171.74 69.3802 165.788 81.4857C160.526 92.163 153.797 109.54 147.284 133.866C133.171 186.543 122.623 297.706 209.867 321.098C297.093 344.47 343.53 242.92 357.644 190.238C364.157 165.917 367.013 147.5 367.799 135.625C368.695 122.173 359.455 126.078 341.786 129.174ZM166.497 172.756C166.497 172.756 180.246 151.372 203.565 158C226.899 164.628 228.706 190.425 228.706 190.425L166.497 172.756ZM223.42 268.713C182.403 256.698 176.077 223.99 176.077 223.99L286.262 254.796C286.262 254.791 264.021 280.578 223.42 268.713ZM262.377 201.495C262.377 201.495 276.107 180.126 299.422 186.773C322.736 193.411 324.572 219.208 324.572 219.208L262.377 201.495Z',
        },
        {
          kind: 'path',
          fill: '#D65348',
          d: 'M139.88 246.04L99.3324 257.532C99.3324 257.532 103.737 232.44 133.607 222.496L110.647 136.33L108.663 136.933C80.1918 144.611 57.1742 142.574 47.5704 140.911C33.9554 138.563 26.834 135.572 27.5001 145.929C28.08 155.063 30.2557 169.224 35.2397 187.929C46.0225 228.433 81.6583 306.481 149.005 288.342L150.989 287.719L139.88 246.04ZM61.0848 188.485L108.946 175.876C108.946 175.876 107.551 194.288 89.6087 199.018C71.6615 203.743 61.0848 188.485 61.0848 188.485Z',
        },
        {
          kind: 'path',
          fill: '#1D8D22',
          d: 'M225.27 269.163L223.415 268.712C182.398 256.698 176.072 223.99 176.072 223.99L232.89 239.872L262.971 124.281L262.607 124.185C225.711 114.304 201.232 97.0224 191.532 88.8994C177.783 77.3834 171.735 69.3802 165.783 81.4857C160.526 92.163 153.797 109.54 147.284 133.866C133.171 186.543 122.623 297.706 209.867 321.097L211.655 321.5L225.27 269.163ZM166.497 172.756C166.497 172.756 180.246 151.372 203.565 158C226.899 164.628 228.706 190.425 228.706 190.425L166.497 172.756Z',
        },
        {
          kind: 'path',
          fill: '#C04B41',
          d: 'M141.946 245.451L131.072 248.537C133.641 263.019 138.169 276.917 145.276 289.195C146.513 288.922 147.74 288.687 149 288.342C152.302 287.451 155.364 286.348 158.312 285.145C150.371 273.361 145.118 259.789 141.946 245.451ZM137.7 143.451C132.112 164.307 127.113 194.326 128.489 224.436C130.952 223.367 133.554 222.371 136.444 221.551L138.457 221.101C136.003 188.939 141.308 156.165 147.284 133.866C148.799 128.225 150.318 122.978 151.832 118.085C149.393 119.637 146.767 121.228 143.776 122.867C141.759 129.093 139.722 135.898 137.7 143.451Z',
        },
      ],
    },
  },
  {
    id: 'chrome-devtools',
    name: 'Chrome DevTools',
    publisher: 'Google',
    description: {
      en: 'Inspect, debug and profile pages in a local Chrome.',
      zh_CN: '在本地 Chrome 中检查、调试和分析页面性能。',
      zh_Hant: '在本機 Chrome 中檢查、除錯和分析頁面效能。',
      ja: 'ローカルの Chrome でページを検査・デバッグ・プロファイル。',
      ko: '로컬 Chrome에서 페이지를 검사·디버깅·프로파일링합니다.',
      es: 'Inspecciona, depura y perfila páginas en un Chrome local.',
      fr: 'Inspectez, déboguez et profilez des pages dans un Chrome local.',
      ru: 'Проверка, отладка и профилирование страниц в локальном Chrome.',
    },
    category: 'browser',
    authentication: 'none',
    connection: {
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'chrome-devtools-mcp@latest'],
    },
    documentationUrl: 'https://github.com/ChromeDevTools/chrome-devtools-mcp',
    packageName: 'chrome-devtools-mcp',
    logo: {
      source: 'simple-icons',
      viewBox: '0 0 24 24',
      shapes: [
        {
          kind: 'path',
          fill: '#4285F4',
          d: 'M12 0C8.21 0 4.831 1.757 2.632 4.501l3.953 6.848A5.454 5.454 0 0 1 12 6.545h10.691A12 12 0 0 0 12 0zM1.931 5.47A11.943 11.943 0 0 0 0 12c0 6.012 4.42 10.991 10.189 11.864l3.953-6.847a5.45 5.45 0 0 1-6.865-2.29zm13.342 2.166a5.446 5.446 0 0 1 1.45 7.09l.002.001h-.002l-5.344 9.257c.206.01.413.016.621.016 6.627 0 12-5.373 12-12 0-1.54-.29-3.011-.818-4.364zM12 16.364a4.364 4.364 0 1 1 0-8.728 4.364 4.364 0 0 1 0 8.728Z',
        },
      ],
    },
  },
  {
    id: 'exa',
    name: 'Exa',
    publisher: 'Exa',
    description: {
      en: 'Search the web and fetch page content for research.',
      zh_CN: '搜索网页并抓取页面内容用于调研。',
      zh_Hant: '搜尋網頁並擷取頁面內容用於研究。',
      ja: 'Web を検索し、調査用にページ内容を取得。',
      ko: '웹을 검색하고 조사용 페이지 내용을 가져옵니다.',
      es: 'Busca en la web y obtiene el contenido de páginas para investigar.',
      fr: 'Recherchez sur le web et récupérez le contenu des pages pour vos recherches.',
      ru: 'Поиск в интернете и получение содержимого страниц для исследований.',
    },
    category: 'search',
    authentication: 'none',
    connection: { transport: 'http', url: 'https://mcp.exa.ai/mcp' },
    documentationUrl: 'https://exa.ai/docs/get-started/exa-mcp',
    logo: {
      source: 'lobe-icons',
      viewBox: '0 0 24 24',
      shapes: [
        {
          kind: 'path',
          fill: '#1F40ED',
          fillRule: 'evenodd',
          d: 'M3 0h19v1.791L13.892 12 22 22.209V24H3V0zm9.62 10.348l6.589-8.557H6.03l6.59 8.557zM5.138 3.935v7.17h5.52l-5.52-7.17zm5.52 8.96h-5.52v7.17l5.52-7.17zM6.03 22.21l6.59-8.557 6.589 8.557H6.03z',
        },
      ],
    },
  },
  {
    id: 'stripe',
    name: 'Stripe',
    publisher: 'Stripe',
    description: {
      en: 'Work with Stripe customers, payments, products and docs.',
      zh_CN: '处理 Stripe 的客户、支付、产品与文档。',
      zh_Hant: '處理 Stripe 的客戶、付款、產品與文件。',
      ja: 'Stripe の顧客・決済・商品・ドキュメントを扱います。',
      ko: 'Stripe 고객, 결제, 상품, 문서를 다룹니다.',
      es: 'Trabaja con clientes, pagos, productos y documentación de Stripe.',
      fr: 'Gérez clients, paiements, produits et documentation Stripe.',
      ru: 'Работа с клиентами, платежами, продуктами и документацией Stripe.',
    },
    category: 'development',
    authentication: 'oauth',
    connection: { transport: 'http', url: 'https://mcp.stripe.com' },
    documentationUrl: 'https://docs.stripe.com/mcp',
    logo: {
      source: 'simple-icons',
      viewBox: '0 0 24 24',
      shapes: [
        {
          kind: 'path',
          fill: '#635BFF',
          d: 'M13.976 9.15c-2.172-.806-3.356-1.426-3.356-2.409 0-.831.683-1.305 1.901-1.305 2.227 0 4.515.858 6.09 1.631l.89-5.494C18.252.975 15.697 0 12.165 0 9.667 0 7.589.654 6.104 1.872 4.56 3.147 3.757 4.992 3.757 7.218c0 4.039 2.467 5.76 6.476 7.219 2.585.92 3.445 1.574 3.445 2.583 0 .98-.84 1.545-2.354 1.545-1.875 0-4.965-.921-6.99-2.109l-.9 5.555C5.175 22.99 8.385 24 11.714 24c2.641 0 4.843-.624 6.328-1.813 1.664-1.305 2.525-3.236 2.525-5.732 0-4.128-2.524-5.851-6.594-7.305h.003z',
        },
      ],
    },
  },
  {
    id: 'posthog',
    name: 'PostHog',
    publisher: 'PostHog',
    description: {
      en: 'Query PostHog analytics, feature flags, experiments and errors.',
      zh_CN: '查询 PostHog 的分析数据、功能开关、实验与错误。',
      zh_Hant: '查詢 PostHog 的分析資料、功能開關、實驗與錯誤。',
      ja: 'PostHog の分析・フィーチャーフラグ・実験・エラーを照会。',
      ko: 'PostHog 분석, 기능 플래그, 실험, 오류를 조회합니다.',
      es: 'Consulta analíticas, feature flags, experimentos y errores de PostHog.',
      fr: 'Interrogez analyses, feature flags, expériences et erreurs PostHog.',
      ru: 'Запросы к аналитике, фича-флагам, экспериментам и ошибкам PostHog.',
    },
    category: 'development',
    authentication: 'oauth',
    connection: {
      transport: 'http',
      url: 'https://mcp.posthog.com/mcp',
    },
    documentationUrl: 'https://posthog.com/docs/model-context-protocol',
    logo: {
      source: 'simple-icons',
      viewBox: '0 0 24 24',
      shapes: [
        {
          kind: 'path',
          fill: 'currentColor',
          d: 'M9.854 14.5 5 9.647.854 5.5A.5.5 0 0 0 0 5.854V8.44a.5.5 0 0 0 .146.353L5 13.647l.147.146L9.854 18.5l.146.147v-.049c.065.03.134.049.207.049h2.586a.5.5 0 0 0 .353-.854L9.854 14.5zm0-5-4-4a.487.487 0 0 0-.409-.144.515.515 0 0 0-.356.21.493.493 0 0 0-.089.288V8.44a.5.5 0 0 0 .147.353l9 9a.5.5 0 0 0 .853-.354v-2.585a.5.5 0 0 0-.146-.354l-5-5zm1-4a.5.5 0 0 0-.854.354V8.44a.5.5 0 0 0 .147.353l4 4a.5.5 0 0 0 .853-.354V9.854a.5.5 0 0 0-.146-.354l-4-4zm12.647 11.515a3.863 3.863 0 0 1-2.232-1.1l-4.708-4.707a.5.5 0 0 0-.854.354v6.585a.5.5 0 0 0 .5.5H23.5a.5.5 0 0 0 .5-.5v-.6c0-.276-.225-.497-.499-.532zm-5.394.032a.8.8 0 1 1 0-1.6.8.8 0 0 1 0 1.6zM.854 15.5a.5.5 0 0 0-.854.354v2.293a.5.5 0 0 0 .5.5h2.293c.222 0 .39-.135.462-.309a.493.493 0 0 0-.109-.545L.854 15.501zM5 14.647.854 10.5a.5.5 0 0 0-.854.353v2.586a.5.5 0 0 0 .146.353L4.854 18.5l.146.147h2.793a.5.5 0 0 0 .353-.854L5 14.647z',
        },
      ],
    },
  },
  {
    id: 'google-analytics',
    name: 'Google Analytics',
    publisher: 'Google',
    description: {
      en: 'Query Google Analytics 4 traffic, channels, UTM attribution and reports.',
      zh_CN: '查询 Google Analytics 4 流量、来源渠道、UTM 归因与报表。',
      zh_Hant: '查詢 Google Analytics 4 流量、來源管道、UTM 歸因與報表。',
      ja: 'Google Analytics 4 のトラフィック・チャネル・UTM 帰属・レポートを照会。',
      ko: 'Google Analytics 4 트래픽, 채널, UTM 기여도 및 보고서를 조회합니다.',
      es: 'Consulta tráfico, canales, atribución UTM e informes de Google Analytics 4.',
      fr: 'Interrogez le trafic, les canaux, l’attribution UTM et les rapports Google Analytics 4.',
      ru: 'Запросы к трафику, каналам, UTM-атрибуции и отчётам Google Analytics 4.',
    },
    category: 'development',
    authentication: 'oauth',
    connection: {
      transport: 'http',
      url: 'https://ga-mcp.lody.ai/mcp',
    },
    documentationUrl: 'https://ga-mcp.lody.ai',
    beta: true,
    logo: {
      source: 'simple-icons',
      viewBox: '0 0 24 24',
      shapes: [
        {
          kind: 'path',
          fill: '#E37400',
          d: 'M22.84 2.9982v17.9987c.0086 1.6473-1.3197 2.9897-2.967 2.9984a2.9808 2.9808 0 01-.3677-.0208c-1.528-.226-2.6477-1.5558-2.6105-3.1V3.1204c-.0369-1.5458 1.0856-2.8762 2.6157-3.1 1.6361-.1915 3.1178.9796 3.3093 2.6158.014.1201.0208.241.0202.3619zM4.1326 18.0548c-1.6417 0-2.9726 1.331-2.9726 2.9726C1.16 22.6691 2.4909 24 4.1326 24s2.9726-1.3309 2.9726-2.9726-1.331-2.9726-2.9726-2.9726zm7.8728-9.0098c-.0171 0-.0342 0-.0513.0003-1.6495.0904-2.9293 1.474-2.891 3.1256v7.9846c0 2.167.9535 3.4825 2.3505 3.763 1.6118.3266 3.1832-.7152 3.5098-2.327.04-.1974.06-.3983.0593-.5998v-8.9585c.003-1.6474-1.33-2.9852-2.9773-2.9882z',
        },
      ],
    },
  },
  {
    id: 'figma-desktop',
    name: 'Figma',
    publisher: 'Figma',
    description: {
      en: 'Use the open Figma desktop app: frames, components and variables.',
      zh_CN: '连接已打开的 Figma 桌面 App：读取画框、组件与变量。',
      zh_Hant: '連接已開啟的 Figma 桌面 App：讀取畫框、元件與變數。',
      ja: '起動中の Figma デスクトップアプリに接続し、フレーム・コンポーネント・変数を参照。',
      ko: '실행 중인 Figma 데스크톱 앱에 연결해 프레임, 컴포넌트, 변수를 읽습니다.',
      es: 'Usa la app de escritorio de Figma abierta: frames, componentes y variables.',
      fr: 'Utilisez l’app de bureau Figma ouverte : frames, composants et variables.',
      ru: 'Работа с открытым приложением Figma: фреймы, компоненты и переменные.',
    },
    category: 'design',
    authentication: 'none',
    connection: { transport: 'http', url: 'http://127.0.0.1:3845/mcp' },
    documentationUrl:
      'https://developers.figma.com/docs/figma-mcp-server/local-server-installation/',
    logo: {
      source: 'lobe-icons',
      viewBox: '0 0 24 24',
      shapes: [
        { kind: 'path', fill: '#24CB71', d: 'M4 20a4 4 0 014-4h4v4a4 4 0 01-8 0z' },
        { kind: 'path', fill: '#FF7237', d: 'M12 0v8h4a4 4 0 000-8h-4z' },
        { kind: 'path', fill: '#00B6FF', d: 'M15.967 16a4 4 0 100-8 4 4 0 000 8z' },
        { kind: 'path', fill: '#FF3737', d: 'M4 4a4 4 0 004 4h4V0H8a4 4 0 00-4 4z' },
        { kind: 'path', fill: '#874FFF', d: 'M4 12a4 4 0 004 4h4V8H8a4 4 0 00-4 4z' },
      ],
    },
  },
];

export const getOfficialMcpTemplates = (options?: {
  includeBeta?: boolean;
}): readonly OfficialMcpTemplate[] =>
  options?.includeBeta
    ? OFFICIAL_MCP_TEMPLATES
    : OFFICIAL_MCP_TEMPLATES.filter((template) => !template.beta);

export const getOfficialMcpTemplate = (
  id: OfficialMcpTemplateId
): OfficialMcpTemplate | undefined => OFFICIAL_MCP_TEMPLATES.find((template) => template.id === id);

const endpointKey = (value: string): string | undefined => {
  try {
    const url = new URL(value.trim());
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase());
    // A desktop app's server is plain HTTP on each machine's own loopback.
    if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return undefined;
    return `${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return undefined;
  }
};

/** Package name of an npm spec (`@scope/name@1.2.3` → `@scope/name`). */
const packageOf = (spec: string): string => {
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
  return at > 0 ? spec.slice(0, at) : spec;
};

/**
 * The template an entry was made from, recognised by its endpoint: the HTTPS
 * host and path (or a loopback HTTP address, for desktop apps; ignoring a
 * trailing slash), or the stdio package it runs.
 */
export function findOfficialMcpTemplate(
  connection: McpConnectionSpec | undefined
): OfficialMcpTemplate | undefined {
  if (!connection) return undefined;
  if (connection.transport === 'http') {
    const key = endpointKey(connection.url);
    if (!key) return undefined;
    return OFFICIAL_MCP_TEMPLATES.find(
      (template) =>
        template.connection.transport === 'http' && endpointKey(template.connection.url) === key
    );
  }
  const packages = (connection.args ?? []).map(packageOf);
  return OFFICIAL_MCP_TEMPLATES.find(
    (template) =>
      template.connection.transport === 'stdio' &&
      template.packageName !== undefined &&
      template.connection.command === connection.command.trim() &&
      packages.includes(template.packageName)
  );
}

/** Workspace entries made from each template, in catalog order. */
export function groupWorkspaceMcpServersByOfficialTemplate(
  servers: readonly WorkspaceMcpServerMeta[]
): Map<OfficialMcpTemplateId, WorkspaceMcpServerMeta[]> {
  const groups = new Map<OfficialMcpTemplateId, WorkspaceMcpServerMeta[]>();
  for (const server of servers) {
    const template = findOfficialMcpTemplate(server.connection);
    if (!template) continue;
    const group = groups.get(template.id) ?? [];
    group.push(server);
    groups.set(template.id, group);
  }
  return groups;
}

/**
 * What a surface shows under a server's name: the description its author wrote,
 * otherwise the official template's in the reader's language. Official entries
 * store none, so every reader sees its own language.
 */
export function describeMcpServer(
  server: Pick<WorkspaceMcpServerMeta, 'description' | 'connection'>,
  locale?: string
): string | undefined {
  const own = server.description?.trim();
  if (own) return own;
  const template = findOfficialMcpTemplate(server.connection);
  return template && officialMcpDescription(template, locale);
}

/** A template's description in `locale`, falling back to English. */
export function officialMcpDescription(template: OfficialMcpTemplate, locale?: string): string {
  return template.description[locale as OfficialMcpLocale] ?? template.description.en;
}

/** A new workspace entry from a template; the caller writes it like any other entry. */
export function createMcpServerFromOfficialTemplate(
  template: OfficialMcpTemplate,
  options: {
    id: McpServerId;
    now: number;
    name?: string;
    enabledByDefault?: boolean;
    createdBy?: string;
  }
): WorkspaceMcpServerMeta {
  const connection: McpConnectionSpec =
    template.authentication === 'oauth'
      ? { ...structuredClone(template.connection), authentication: 'local' }
      : structuredClone(template.connection);
  return {
    id: options.id,
    name: options.name?.trim() || template.name,
    transport: connection.transport,
    connection,
    enabledByDefault: options.enabledByDefault === true,
    createdAt: options.now,
    updatedAt: options.now,
    ...(options.createdBy ? { createdBy: options.createdBy } : {}),
  };
}
