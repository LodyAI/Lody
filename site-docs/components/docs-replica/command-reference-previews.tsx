/**
 * Docs previews for the slash-command and mention reference pages, powered by
 * `@lody/views/mentions`.
 *
 * - `SlashCommandsPreview`  → interactive `/` command menu (`SlashCommandMenuView`)
 * - `MentionPreview`        → interactive `@` / `$` two-level menu (`MentionMenuView`)
 *
 * All data is synthetic and renders completely in prerendered HTML; see
 * `site-docs/AGENTS.md` → "Product replica boundary".
 */

import {
  MentionMenuView,
  SlashCommandMenuView,
  type MentionCategoryItem,
} from '@lody/views/mentions';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { Boxes, CircleDot, FileCode2, Folder, GitPullRequest } from 'lucide-react';
import { SiteViewsPreviewScope } from '../views-preview-scope';

// ---------------------------------------------------------------------------
// Slash commands
// ---------------------------------------------------------------------------

type SlashCommand = {
  name: string;
  description: string;
};

/** Synthetic agent command list. The real list comes from ACP discovery. */
const SLASH_COMMANDS_COPY: Record<SiteLocale, readonly SlashCommand[]> = {
  en: [
    {
      name: '/debug',
      description: 'Enable debug logging for this session and help diagnose issues.',
    },
    {
      name: '/simplify',
      description: 'Review changed code for reuse, quality, and efficiency, then fix issues.',
    },
    {
      name: '/batch',
      description: 'Research and plan a large-scale change, then execute it in parallel.',
    },
    {
      name: '/loop',
      description: 'Run a prompt or slash command on a recurring interval.',
    },
    {
      name: '/review',
      description: 'Review the current changes and report findings.',
    },
  ],
  zh: [
    {
      name: '/debug',
      description: '为当前会话开启调试日志并协助排查问题。',
    },
    {
      name: '/simplify',
      description: '审查已修改代码的复用性、质量与效率，并修复发现的问题。',
    },
    {
      name: '/batch',
      description: '调研并规划大规模改动，随后并行执行。',
    },
    {
      name: '/loop',
      description: '按固定时间间隔循环运行提示词或斜杠命令。',
    },
    {
      name: '/review',
      description: '审查当前改动并汇报发现的问题。',
    },
  ],
  'zh-hant': [
    {
      name: '/debug',
      description: '為目前工作階段啟用偵錯記錄並協助診斷問題。',
    },
    {
      name: '/simplify',
      description: '檢視已修改程式碼的重用性、品質與效率，並修復問題。',
    },
    {
      name: '/batch',
      description: '研究並規劃大規模變更，接著平行執行。',
    },
    {
      name: '/loop',
      description: '依固定間隔定期執行提示詞或斜線指令。',
    },
    {
      name: '/review',
      description: '審查目前的變更並回報發現的問題。',
    },
  ],
  ja: [
    {
      name: '/debug',
      description: 'このセッションのデバッグログを有効にし、問題の診断を支援します。',
    },
    {
      name: '/simplify',
      description: '変更されたコードの再利用性・品質・効率をレビューし、問題を修正します。',
    },
    {
      name: '/batch',
      description: '大規模な変更を調査・計画し、並列で実行します。',
    },
    {
      name: '/loop',
      description: 'プロンプトやスラッシュコマンドを一定間隔で繰り返し実行します。',
    },
    {
      name: '/review',
      description: '現在の変更内容をレビューして指摘事項を報告します。',
    },
  ],
  ko: [
    {
      name: '/debug',
      description: '이 세션의 디버그 로깅을 켜고 문제 진단을 돕습니다.',
    },
    {
      name: '/simplify',
      description: '변경된 코드의 재사용성, 품질, 효율성을 검토하고 문제를 수정합니다.',
    },
    {
      name: '/batch',
      description: '대규모 변경 사항을 조사하고 계획한 뒤 병렬로 실행합니다.',
    },
    {
      name: '/loop',
      description: '프롬프트나 슬래시 명령어를 일정 간격으로 반복 실행합니다.',
    },
    {
      name: '/review',
      description: '현재 변경 사항을 검토하고 결과를 보고합니다.',
    },
  ],
  es: [
    {
      name: '/debug',
      description:
        'Activa el registro de depuración en esta sesión y ayuda a diagnosticar problemas.',
    },
    {
      name: '/simplify',
      description:
        'Revisa el código modificado para mejorar reutilización, calidad y eficiencia, y corrige incidencias.',
    },
    {
      name: '/batch',
      description: 'Investiga y planifica un cambio a gran escala y luego ejecútalo en paralelo.',
    },
    {
      name: '/loop',
      description: 'Ejecuta un prompt o comando de barra en un intervalo recurrente.',
    },
    {
      name: '/review',
      description: 'Revisa los cambios actuales e informa los hallazgos.',
    },
  ],
  fr: [
    {
      name: '/debug',
      description:
        'Active la journalisation de débogage pour cette session et aide à diagnostiquer les problèmes.',
    },
    {
      name: '/simplify',
      description:
        'Examine le code modifié pour sa réutilisabilité, sa qualité et son efficacité, puis corrige les problèmes.',
    },
    {
      name: '/batch',
      description: 'Analyse et planifie un changement d’envergure, puis l’exécute en parallèle.',
    },
    {
      name: '/loop',
      description: 'Exécute un prompt ou une commande slash à intervalle régulier.',
    },
    {
      name: '/review',
      description: 'Examine les modifications en cours et signale les points relevés.',
    },
  ],
  ru: [
    {
      name: '/debug',
      description:
        'Включает отладочное логирование для этой сессии и помогает диагностировать проблемы.',
    },
    {
      name: '/simplify',
      description:
        'Проверяет изменённый код на переиспользование, качество и эффективность, затем исправляет замечания.',
    },
    {
      name: '/batch',
      description: 'Исследует и планирует масштабное изменение, затем выполняет его параллельно.',
    },
    {
      name: '/loop',
      description: 'Запускает промпт или слэш-команду с заданным интервалом.',
    },
    {
      name: '/review',
      description: 'Проверяет текущие изменения и сообщает о найденных проблемах.',
    },
  ],
};

const SLASH_CAPTION: Record<SiteLocale, string> = {
  en: 'Mock composer. Type / to open the command list; commands are synthetic and come from the agent.',
  zh: '模拟输入框。输入 / 打开命令列表；命令为模拟数据，由 Agent 提供。',
  'zh-hant': '模擬輸入框。輸入 / 開啟指令列表；指令為模擬資料，由 Agent 提供。',
  ja: 'モック入力欄です。/ を入力するとコマンド一覧が開きます。コマンドはモックデータで、エージェントから提供されます。',
  ko: '모의 입력창입니다. /를 입력하면 명령어 목록이 열립니다. 명령어는 모의 데이터이며 에이전트가 제공합니다.',
  es: 'Compositor de ejemplo. Escribe / para abrir la lista de comandos; los comandos son sintéticos y provienen del agente.',
  fr: 'Zone de saisie factice. Saisissez / pour ouvrir la liste des commandes ; les commandes sont factices et fournies par l’agent.',
  ru: 'Демонстрационное поле ввода. Введите /, чтобы открыть список команд; команды приведены для примера и предоставляются агентом.',
};

/** Interactive slash-command menu powered by @lody/views/mentions. */
export function SlashCommandsPreview({ locale = 'en' }: { locale?: SiteLocale }) {
  const commands = SLASH_COMMANDS_COPY[locale];
  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-6"
      >
        <div className="mx-auto w-full max-w-2xl">
          <SlashCommandMenuView
            commands={commands.map((cmd) => ({
              command: cmd.name,
              description: cmd.description,
            }))}
            searchPlaceholder="/"
          />
        </div>
      </SiteViewsPreviewScope>
      <div className="mt-2 text-center text-xs text-muted-foreground">{SLASH_CAPTION[locale]}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Mentions (@ files, Issues / PRs, $ skills)
// ---------------------------------------------------------------------------

export type MentionPreviewKind = 'file' | 'issue' | 'skill';

type SkillScope = 'project' | 'global' | 'system';
type MentionCategoryLabel = 'file' | 'issue' | 'pr' | 'skill';

type MentionCopy = {
  caption: Record<MentionPreviewKind, string>;
  scope: Record<SkillScope, string>;
  category: Record<MentionCategoryLabel, string>;
};

const MENTION_COPY: Record<SiteLocale, MentionCopy> = {
  en: {
    caption: {
      file: 'Mock composer. Type @ to fuzzy-match files and folders in the selected project.',
      issue:
        'Mock composer. Type @, then choose Issues or Pull Requests to mention one from the selected repository.',
      skill: 'Mock composer. Type $ to browse the skills available to the project and machine.',
    },
    scope: { project: 'Project', global: 'Global', system: 'System' },
    category: { file: 'Files', issue: 'Issues', pr: 'Pull Requests', skill: 'Skills' },
  },
  zh: {
    caption: {
      file: '模拟输入框。输入 @ 可按文件名或路径模糊匹配所选项目中的文件和文件夹。',
      issue: '模拟输入框。输入 @ 后选择 Issues 或 Pull Requests，可提及所选仓库中的 Issue 或 PR。',
      skill: '模拟输入框。输入 $ 可浏览项目与机器上可用的 Skill。',
    },
    scope: { project: '项目', global: '全局', system: '系统' },
    category: { file: '文件', issue: 'Issues', pr: 'Pull Requests', skill: 'Skills' },
  },
  'zh-hant': {
    caption: {
      file: '模擬輸入框。輸入 @ 可依檔案名稱或路徑模糊比對所選專案中的檔案與資料夾。',
      issue:
        '模擬輸入框。輸入 @ 後選擇 Issues 或 Pull Requests，即可提及所選儲存庫中的 Issue 或 PR。',
      skill: '模擬輸入框。輸入 $ 可瀏覽專案與機器上可用的 Skill。',
    },
    scope: { project: '專案', global: '全域', system: '系統' },
    category: { file: '檔案', issue: 'Issues', pr: 'Pull Requests', skill: 'Skills' },
  },
  ja: {
    caption: {
      file: 'モック入力欄です。@ を入力すると、選択中プロジェクトのファイルやフォルダーをあいまい検索できます。',
      issue:
        'モック入力欄です。@ を入力して Issues または Pull Requests を選ぶと、選択中リポジトリの Issue や PR を参照できます。',
      skill:
        'モック入力欄です。$ を入力すると、プロジェクトやマシンで利用可能なスキルを一覧できます。',
    },
    scope: { project: 'プロジェクト', global: 'グローバル', system: 'システム' },
    category: { file: 'ファイル', issue: 'Issues', pr: 'Pull Requests', skill: 'Skills' },
  },
  ko: {
    caption: {
      file: '모의 입력창입니다. @를 입력하면 선택한 프로젝트의 파일과 폴더를 퍼지 검색할 수 있습니다.',
      issue:
        '모의 입력창입니다. @를 입력한 뒤 Issues 또는 Pull Requests를 선택해 저장소의 이슈나 PR을 멘션할 수 있습니다.',
      skill:
        '모의 입력창입니다. $를 입력하면 프로젝트와 머신에서 사용할 수 있는 스킬을 탐색할 수 있습니다.',
    },
    scope: { project: '프로젝트', global: '전역', system: '시스템' },
    category: { file: '파일', issue: 'Issues', pr: 'Pull Requests', skill: 'Skills' },
  },
  es: {
    caption: {
      file: 'Compositor de ejemplo. Escribe @ para buscar de forma aproximada archivos y carpetas del proyecto seleccionado.',
      issue:
        'Compositor de ejemplo. Escribe @ y elige Issues o Pull Requests para mencionar uno del repositorio seleccionado.',
      skill:
        'Compositor de ejemplo. Escribe $ para explorar las skills disponibles en el proyecto y la máquina.',
    },
    scope: { project: 'Proyecto', global: 'Global', system: 'Sistema' },
    category: { file: 'Archivos', issue: 'Issues', pr: 'Pull Requests', skill: 'Skills' },
  },
  fr: {
    caption: {
      file: 'Zone de saisie factice. Saisissez @ pour rechercher par correspondance floue des fichiers et dossiers du projet sélectionné.',
      issue:
        'Zone de saisie factice. Saisissez @ puis choisissez Issues ou Pull Requests pour en mentionner une du dépôt sélectionné.',
      skill:
        'Zone de saisie factice. Saisissez $ pour parcourir les skills disponibles pour le projet et la machine.',
    },
    scope: { project: 'Projet', global: 'Global', system: 'Système' },
    category: { file: 'Fichiers', issue: 'Issues', pr: 'Pull Requests', skill: 'Skills' },
  },
  ru: {
    caption: {
      file: 'Демонстрационное поле ввода. Введите @ для нечёткого поиска файлов и папок в выбранном проекте.',
      issue:
        'Демонстрационное поле ввода. Введите @ и выберите Issues или Pull Requests, чтобы упомянуть задачу или PR из выбранного репозитория.',
      skill:
        'Демонстрационное поле ввода. Введите $, чтобы просмотреть навыки, доступные для проекта и машины.',
    },
    scope: { project: 'Проект', global: 'Глобально', system: 'Система' },
    category: { file: 'Файлы', issue: 'Issues', pr: 'Pull Requests', skill: 'Навыки' },
  },
};

type FileItem = {
  path: string;
  kind: 'dir' | 'file';
  /** The first folder carries the app's code-folder mark. */
  code?: boolean;
};

const FILE_QUERY = 'packages/shared/src';

/** Synthetic project paths from the app's own `packages/shared/src` shape. */
const FILE_ITEMS: readonly FileItem[] = [
  { path: 'packages/shared/src/', kind: 'dir', code: true },
  { path: 'packages/shared/src/acp/', kind: 'dir' },
  { path: 'packages/shared/src/node/', kind: 'dir' },
  { path: 'packages/shared/src/ai.ts', kind: 'file' },
  { path: 'packages/shared/src/auth.ts', kind: 'file' },
  { path: 'packages/shared/src/index.ts', kind: 'file' },
  { path: 'packages/shared/src/loro-server-auth.ts', kind: 'file' },
  { path: 'packages/shared/src/message-schemas.ts', kind: 'file' },
];

type SkillItem = {
  name: string;
  scope: SkillScope;
};

const SKILL_QUERY = 'review';

/** Synthetic skills, mirroring the story fixtures' project/global/system set. */
const SKILL_ITEMS: readonly SkillItem[] = [
  { name: 'review-agent', scope: 'system' },
  { name: 'code-collab-debug', scope: 'project' },
  { name: 'kill-ai-slop', scope: 'global' },
  { name: 'skill-creator', scope: 'system' },
  { name: 'openai-docs', scope: 'system' },
];

/** Interactive two-level mention menu powered by @lody/views/mentions. */
export function MentionPreview({
  locale = 'en',
  kind = 'file',
}: {
  locale?: SiteLocale;
  kind?: MentionPreviewKind;
}) {
  const copy = MENTION_COPY[locale];
  const categories: MentionCategoryItem[] = [
    {
      id: 'file',
      label: copy.category.file,
      icon: <Folder className="h-3.5 w-3.5 shrink-0" />,
      items: FILE_ITEMS.map((item) => ({
        id: item.path,
        label: item.path.split('/').pop() || item.path,
        detail: item.path,
        icon: <FileCode2 className="h-3.5 w-3.5 shrink-0" />,
      })),
    },
    {
      id: 'issue',
      label: copy.category.issue,
      icon: <CircleDot className="h-3.5 w-3.5 shrink-0" />,
      items: [
        { id: 'issue-412', label: '#412 Support pure view exports', detail: 'open · enhancement' },
        { id: 'issue-398', label: '#398 Sync docs previews with live UI', detail: 'open · docs' },
      ],
    },
    {
      id: 'pr',
      label: copy.category.pr,
      icon: <GitPullRequest className="h-3.5 w-3.5 shrink-0" />,
      items: [
        { id: 'pr-1284', label: '#1284 Extract @lody/views package', detail: 'open · +420 -180' },
      ],
    },
    {
      id: 'skill',
      label: copy.category.skill,
      icon: <Boxes className="h-3.5 w-3.5 shrink-0" />,
      badge: '$',
      items: SKILL_ITEMS.map((item) => ({
        id: item.name,
        label: `$${item.name}`,
        badge: copy.scope[item.scope],
      })),
    },
  ];

  const caption =
    kind === 'issue'
      ? copy.caption.issue
      : kind === 'skill'
        ? copy.caption.skill
        : copy.caption.file;

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-6"
      >
        <div className="mx-auto w-full max-w-2xl">
          <MentionMenuView
            categories={categories}
            defaultCategoryId={kind}
            searchPlaceholder={
              kind === 'skill' ? `$${SKILL_QUERY}` : `@${kind === 'file' ? FILE_QUERY : ''}`
            }
          />
        </div>
      </SiteViewsPreviewScope>
      <div className="mt-2 text-center text-xs text-muted-foreground">{caption}</div>
    </div>
  );
}
