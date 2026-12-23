/**
 * Docs previews for the Slash Command Hub and Mention reference pages, powered
 * by `@lody/views/mentions`.
 *
 * - `SlashCommandsPreview` → interactive Desktop Slash Command Hub demo
 * - `MentionPreview`       → interactive `@` / `$` 6-category menu with chip insertion
 *
 * All data is synthetic and renders completely in prerendered HTML; see
 * `site-docs/AGENTS.md` → "Product replica boundary".
 */

import { useState } from 'react';
import {
  MentionMenuView,
  SlashCommandMenuView,
  type MentionCategoryItem,
  type MentionEntryItem,
} from '@lody/views/mentions';
import type { SiteLocale } from '@site/src/site-pages/shared';
import {
  Bot,
  Boxes,
  CircleDot,
  FileCode2,
  Folder,
  GitPullRequest,
  MessageSquare,
  X,
} from 'lucide-react';
import { SiteViewsPreviewScope } from '../views-preview-scope';

// ---------------------------------------------------------------------------
// Desktop Slash Command Hub
// ---------------------------------------------------------------------------

type SlashHubCommand = {
  command: string;
  description: string;
  category: string;
  badge: string;
  result: string;
};

const SLASH_HUB_COPY: Record<
  SiteLocale,
  {
    placeholder: string;
    resetHint: string;
    commands: readonly SlashHubCommand[];
  }
> = {
  en: {
    placeholder: '/ Search config, session actions, prompts, or agent commands…',
    resetHint: 'Triggered:',
    commands: [
      {
        command: '/model:opus',
        description: 'Switch the active model inline (supports mid-sentence /scope:query).',
        category: 'Config',
        badge: 'Config',
        result: 'Model switched to Claude Opus 4.6 (press Cmd/Ctrl+Z to undo)',
      },
      {
        command: '/role:reviewer',
        description: 'Apply an Agent Role preset or press Alt+Enter to @mention it.',
        category: 'Config',
        badge: 'Role',
        result: 'Applied Agent Role "Code Reviewer" (machine + model + permissions)',
      },
      {
        command: '/mcp',
        description: 'Toggle MCP servers for this session (Cmd/Ctrl+Enter for multi-select).',
        category: 'Config',
        badge: 'MCP',
        result: 'Enabled Context7 and Playwright MCP servers for next turn',
      },
      {
        command: '/fork',
        description: 'Fork this session into the current workspace or a fresh Git worktree.',
        category: 'Session',
        badge: 'Action',
        result: 'Opened Fork menu (Current workspace / New worktree)',
      },
      {
        command: '/copy-markdown',
        description: 'Copy the full conversation as Markdown (from the ⋯ session menu).',
        category: 'Session',
        badge: 'Action',
        result: 'Copied conversation as Markdown to clipboard',
      },
      {
        command: '/fix-ci',
        description: 'Reusable workspace Prompt shortcut: inspect failed checks and propose a fix.',
        category: 'Prompt',
        badge: 'Prompt',
        result: 'Inserted Prompt shortcut "fix-ci" into the composer',
      },
      {
        command: '/review',
        description: 'Agent-provided ACP command: review the current changes and report findings.',
        category: 'Agent',
        badge: 'Agent',
        result: 'Queued agent command /review for the current session',
      },
    ],
  },
  zh: {
    placeholder: '/ 或 、 搜索运行配置、会话操作、Prompt 或 Agent 命令…',
    resetHint: '已触发：',
    commands: [
      {
        command: '/model:opus',
        description: '就地切换当前模型（支持句中输入 /scope:query）。',
        category: '配置',
        badge: '配置',
        result: '已切换模型为 Claude Opus 4.6（按 Cmd/Ctrl+Z 可撤销）',
      },
      {
        command: '/role:reviewer',
        description: '应用 Agent 角色预设，或按 Option/Alt+Enter 插入 @角色。',
        category: '配置',
        badge: '角色',
        result: '已套用「代码审查」Agent 角色（机器 + 模型 + 权限）',
      },
      {
        command: '/mcp',
        description: '按会话开关 MCP 服务器（Cmd/Ctrl+Enter 多选）。',
        category: '配置',
        badge: 'MCP',
        result: '已为下一轮启用 Context7 与 Playwright MCP 服务器',
      },
      {
        command: '/fork',
        description: '分叉当前会话到当前工作区或新建独立 Worktree（guidang / fencha）。',
        category: '会话操作',
        badge: '操作',
        result: '已打开分叉选择（当前工作区 / 新 Worktree）',
      },
      {
        command: '/copy-markdown',
        description: '复制完整会话为 Markdown（同步包含 ⋯ 菜单里的所有会话操作）。',
        category: '会话操作',
        badge: '操作',
        result: '已将对话复制为 Markdown 到剪贴板',
      },
      {
        command: '/fix-ci',
        description: '工作区 Prompt 快捷指令：拉取失败 CI 日志并定位修复方案。',
        category: 'Prompt',
        badge: 'Prompt',
        result: '已将 Prompt「fix-ci」插入输入框',
      },
      {
        command: '/review',
        description: '由当前 Agent 提供的 ACP 命令：审查本次改动并汇总问题。',
        category: 'Agent',
        badge: 'Agent',
        result: '已填入 Agent 命令 /review',
      },
    ],
  },
  'zh-hant': {
    placeholder: '/ 或 、 搜尋執行設定、工作階段操作、Prompt 或 Agent 指令…',
    resetHint: '已觸發：',
    commands: [
      {
        command: '/model:opus',
        description: '即時切換目前模型（支援句中 /scope:query）。',
        category: '設定',
        badge: '設定',
        result: '已切換模型為 Claude Opus 4.6（按 Cmd/Ctrl+Z 可復原）',
      },
      {
        command: '/role:reviewer',
        description: '套用 Agent 角色預設，或按 Alt+Enter 插入 @角色。',
        category: '設定',
        badge: '角色',
        result: '已套用「程式碼審查」Agent 角色',
      },
      {
        command: '/mcp',
        description: '切換目前工作階段的 MCP 伺服器（Cmd/Ctrl+Enter 多選）。',
        category: '設定',
        badge: 'MCP',
        result: '已啟用 Context7 與 Playwright MCP 伺服器',
      },
      {
        command: '/fork',
        description: '將目前工作階段分叉到目前工作區或新的 Git Worktree。',
        category: '工作階段',
        badge: '操作',
        result: '已開啟分叉選單',
      },
      {
        command: '/copy-markdown',
        description: '將完整對話複製為 Markdown。',
        category: '工作階段',
        badge: '操作',
        result: '已將對話複製為 Markdown',
      },
      {
        command: '/fix-ci',
        description: '工作區 Prompt 快捷指令：檢查失敗 CI 並提出修復方案。',
        category: 'Prompt',
        badge: 'Prompt',
        result: '已插入 Prompt「fix-ci」',
      },
      {
        command: '/review',
        description: 'Agent 提供的 ACP 指令：審查目前變更並回報發現。',
        category: 'Agent',
        badge: 'Agent',
        result: '已排入 Agent 指令 /review',
      },
    ],
  },
  ja: {
    placeholder: '/ 設定・セッション操作・Prompt・エージェントコマンドを検索…',
    resetHint: '実行結果：',
    commands: [
      {
        command: '/model:opus',
        description: 'モデルをインライン切替（文中でも /scope:query が使えます）。',
        category: '設定',
        badge: '設定',
        result: 'モデルを Claude Opus 4.6 に切り替えました（Cmd/Ctrl+Z で元に戻せます）',
      },
      {
        command: '/role:reviewer',
        description: 'Agent ロールを適用、または Alt+Enter で @メンション。',
        category: '設定',
        badge: 'ロール',
        result: 'Agent ロール「Code Reviewer」を適用しました',
      },
      {
        command: '/mcp',
        description: 'このセッションの MCP サーバーを切替（Cmd/Ctrl+Enter で複数選択）。',
        category: '設定',
        badge: 'MCP',
        result: 'Context7 と Playwright MCP を有効化しました',
      },
      {
        command: '/fork',
        description: '現在のワークスペースまたは新しい Worktree へセッションをフォーク。',
        category: 'セッション',
        badge: '操作',
        result: 'フォークメニューを開きました',
      },
      {
        command: '/copy-markdown',
        description: '会話全体を Markdown としてコピーします。',
        category: 'セッション',
        badge: '操作',
        result: '会話を Markdown でコピーしました',
      },
      {
        command: '/fix-ci',
        description: 'ワークスペースの Prompt ショートカット：失敗した CI を調査して修正。',
        category: 'Prompt',
        badge: 'Prompt',
        result: 'Prompt「fix-ci」を入力欄に挿入しました',
      },
      {
        command: '/review',
        description: 'エージェント提供の ACP コマンド：現在の変更をレビューして報告。',
        category: 'Agent',
        badge: 'Agent',
        result: 'エージェントコマンド /review を入力しました',
      },
    ],
  },
  ko: {
    placeholder: '/ 설정, 세션 작업, Prompt 또는 에이전트 명령 검색…',
    resetHint: '실행됨:',
    commands: [
      {
        command: '/model:opus',
        description: '모델을 인라인 전환합니다(문장 중간 /scope:query 지원).',
        category: '설정',
        badge: '설정',
        result: '모델을 Claude Opus 4.6으로 전환했습니다(Cmd/Ctrl+Z로 실행 취소)',
      },
      {
        command: '/role:reviewer',
        description: 'Agent 역할 프리셋을 적용하거나 Alt+Enter로 @멘션합니다.',
        category: '설정',
        badge: '역할',
        result: 'Agent 역할 "Code Reviewer"가 적용되었습니다',
      },
      {
        command: '/mcp',
        description: '현재 세션의 MCP 서버를 전환합니다(Cmd/Ctrl+Enter 다중 선택).',
        category: '설정',
        badge: 'MCP',
        result: 'Context7 및 Playwright MCP 서버를 활성화했습니다',
      },
      {
        command: '/fork',
        description: '현재 워크스페이스 또는 새 Git Worktree로 세션을 포크합니다.',
        category: '세션',
        badge: '작업',
        result: '포크 메뉴를 열었습니다',
      },
      {
        command: '/copy-markdown',
        description: '전체 대화를 Markdown으로 복사합니다.',
        category: '세션',
        badge: '작업',
        result: '대화를 Markdown으로 복사했습니다',
      },
      {
        command: '/fix-ci',
        description: '워크스페이스 Prompt 단축 명령: 실패한 CI를 점검하고 수정합니다.',
        category: 'Prompt',
        badge: 'Prompt',
        result: 'Prompt "fix-ci"를 입력창에 삽입했습니다',
      },
      {
        command: '/review',
        description: '에이전트 제공 ACP 명령: 현재 변경 사항을 리뷰하고 보고합니다.',
        category: 'Agent',
        badge: 'Agent',
        result: '에이전트 명령 /review가 입력되었습니다',
      },
    ],
  },
  es: {
    placeholder: '/ Buscar configuración, acciones de sesión, prompts o comandos del agente…',
    resetHint: 'Acción:',
    commands: [
      {
        command: '/model:opus',
        description: 'Cambia el modelo en línea (admite /scope:query en medio del texto).',
        category: 'Configuración',
        badge: 'Config',
        result: 'Modelo cambiado a Claude Opus 4.6 (Cmd/Ctrl+Z para deshacer)',
      },
      {
        command: '/role:reviewer',
        description: 'Aplica un Agent Role o pulsa Alt+Enter para mencionarlo con @.',
        category: 'Configuración',
        badge: 'Rol',
        result: 'Agent Role «Code Reviewer» aplicado',
      },
      {
        command: '/mcp',
        description: 'Activa o desactiva servidores MCP en esta sesión (Cmd/Ctrl+Enter).',
        category: 'Configuración',
        badge: 'MCP',
        result: 'Servidores MCP Context7 y Playwright activados',
      },
      {
        command: '/fork',
        description: 'Bifurca esta sesión en el espacio actual o en un nuevo worktree.',
        category: 'Sesión',
        badge: 'Acción',
        result: 'Menú de bifurcación abierto',
      },
      {
        command: '/copy-markdown',
        description: 'Copia la conversación completa en formato Markdown.',
        category: 'Sesión',
        badge: 'Acción',
        result: 'Conversación copiada en Markdown',
      },
      {
        command: '/fix-ci',
        description: 'Atajo Prompt del espacio: analiza fallos de CI y propone una solución.',
        category: 'Prompt',
        badge: 'Prompt',
        result: 'Prompt «fix-ci» insertado en el compositor',
      },
      {
        command: '/review',
        description: 'Comando ACP del agente: revisa los cambios actuales e informa hallazgos.',
        category: 'Agente',
        badge: 'Agente',
        result: 'Comando /review listo para enviar',
      },
    ],
  },
  fr: {
    placeholder: '/ Rechercher configuration, actions de session, prompts ou commandes…',
    resetHint: 'Action :',
    commands: [
      {
        command: '/model:opus',
        description: 'Change de modèle en ligne (prend en charge /scope:query dans la phrase).',
        category: 'Configuration',
        badge: 'Config',
        result: 'Modèle basculé sur Claude Opus 4.6 (Cmd/Ctrl+Z pour annuler)',
      },
      {
        command: '/role:reviewer',
        description: 'Applique un Agent Role ou appuyez sur Alt+Entrée pour le @mentionner.',
        category: 'Configuration',
        badge: 'Rôle',
        result: 'Agent Role « Code Reviewer » appliqué',
      },
      {
        command: '/mcp',
        description:
          'Active les serveurs MCP de la session (Cmd/Ctrl+Entrée pour sélection multiple).',
        category: 'Configuration',
        badge: 'MCP',
        result: 'Serveurs MCP Context7 et Playwright activés',
      },
      {
        command: '/fork',
        description: 'Duplique la session dans l’espace courant ou un nouveau worktree.',
        category: 'Session',
        badge: 'Action',
        result: 'Menu de bifurcation ouvert',
      },
      {
        command: '/copy-markdown',
        description: 'Copie toute la conversation au format Markdown.',
        category: 'Session',
        badge: 'Action',
        result: 'Conversation copiée en Markdown',
      },
      {
        command: '/fix-ci',
        description: 'Raccourci Prompt de l’espace : inspecter une CI en échec et corriger.',
        category: 'Prompt',
        badge: 'Prompt',
        result: 'Prompt « fix-ci » inséré dans la zone de saisie',
      },
      {
        command: '/review',
        description: 'Commande ACP de l’agent : relit les changements en cours.',
        category: 'Agent',
        badge: 'Agent',
        result: 'Commande agent /review préparée',
      },
    ],
  },
  ru: {
    placeholder: '/ Поиск настроек, действий сессии, промптов и команд агента…',
    resetHint: 'Выполнено:',
    commands: [
      {
        command: '/model:opus',
        description: 'Переключает модель прямо в строке ввода (поддерживает /scope:query).',
        category: 'Настройки',
        badge: 'Конфиг',
        result: 'Модель переключена на Claude Opus 4.6 (Cmd/Ctrl+Z — отмена)',
      },
      {
        command: '/role:reviewer',
        description: 'Применяет Agent Role или Alt+Enter для @упоминания.',
        category: 'Настройки',
        badge: 'Роль',
        result: 'Применена роль «Code Reviewer»',
      },
      {
        command: '/mcp',
        description: 'Включает MCP-серверы для сессии (Cmd/Ctrl+Enter для мультивыбора).',
        category: 'Настройки',
        badge: 'MCP',
        result: 'Включены серверы MCP Context7 и Playwright',
      },
      {
        command: '/fork',
        description: 'Создаёт ветку сессии в текущем каталоге или новом worktree.',
        category: 'Сессия',
        badge: 'Действие',
        result: 'Открыто меню разветвления сессии',
      },
      {
        command: '/copy-markdown',
        description: 'Копирует весь диалог в формате Markdown.',
        category: 'Сессия',
        badge: 'Действие',
        result: 'Диалог скопирован в Markdown',
      },
      {
        command: '/fix-ci',
        description: 'Prompt-ярлык пространства: проверить упавший CI и предложить исправление.',
        category: 'Prompt',
        badge: 'Prompt',
        result: 'Prompt «fix-ci» вставлен в поле ввода',
      },
      {
        command: '/review',
        description: 'ACP-команда агента: проверить текущие изменения и отчитаться.',
        category: 'Агент',
        badge: 'Агент',
        result: 'Команда агента /review подготовлена',
      },
    ],
  },
};

/** Interactive Desktop Slash Command Hub preview powered by @lody/views/mentions. */
export function SlashCommandsPreview({ locale = 'en' }: { locale?: SiteLocale }) {
  const copy = SLASH_HUB_COPY[locale];
  const [selected, setSelected] = useState<SlashHubCommand | null>(null);

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-6"
      >
        <div className="mx-auto w-full max-w-2xl space-y-3">
          {selected ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
              <div className="min-w-0 truncate">
                <span className="font-semibold text-foreground">{copy.resetHint}</span>{' '}
                <code className="rounded bg-background px-1.5 py-0.5 font-mono text-[11px]">
                  {selected.command}
                </code>{' '}
                <span className="text-muted-foreground">— {selected.result}</span>
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                aria-label="Clear"
                className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : null}
          <SlashCommandMenuView
            commands={copy.commands.map((cmd) => ({
              command: cmd.command,
              description: cmd.description,
              category: cmd.category,
              badge: cmd.badge,
            }))}
            searchPlaceholder={copy.placeholder}
            onSelectCommand={(cmd) => {
              const found = copy.commands.find((entry) => entry.command === cmd.command) ?? null;
              setSelected(found);
            }}
          />
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Mentions (@ files, sessions, agent roles, Issues / PRs, $ skills)
// ---------------------------------------------------------------------------

export type MentionPreviewKind = 'file' | 'session' | 'role' | 'issue' | 'skill';

type SkillScope = 'project' | 'global' | 'system';
type MentionCategoryLabel = 'file' | 'session' | 'role' | 'issue' | 'pr' | 'skill';

type MentionCopy = {
  scope: Record<SkillScope, string>;
  category: Record<MentionCategoryLabel, string>;
};

const MENTION_COPY: Record<SiteLocale, MentionCopy> = {
  en: {
    scope: { project: 'Project', global: 'Global', system: 'System' },
    category: {
      file: 'Files',
      session: 'Sessions',
      role: 'Agent Roles',
      issue: 'Issues',
      pr: 'Pull Requests',
      skill: 'Skills',
    },
  },
  zh: {
    scope: { project: '项目', global: '全局', system: '系统' },
    category: {
      file: '文件',
      session: '会话',
      role: 'Agent 角色',
      issue: 'Issues',
      pr: 'Pull Requests',
      skill: 'Skills',
    },
  },
  'zh-hant': {
    scope: { project: '專案', global: '全域', system: '系統' },
    category: {
      file: '檔案',
      session: '工作階段',
      role: 'Agent 角色',
      issue: 'Issues',
      pr: 'Pull Requests',
      skill: 'Skills',
    },
  },
  ja: {
    scope: { project: 'プロジェクト', global: 'グローバル', system: 'システム' },
    category: {
      file: 'ファイル',
      session: 'セッション',
      role: 'Agent ロール',
      issue: 'Issues',
      pr: 'Pull Requests',
      skill: 'Skills',
    },
  },
  ko: {
    scope: { project: '프로젝트', global: '전역', system: '시스템' },
    category: {
      file: '파일',
      session: '세션',
      role: 'Agent 역할',
      issue: 'Issues',
      pr: 'Pull Requests',
      skill: 'Skills',
    },
  },
  es: {
    scope: { project: 'Proyecto', global: 'Global', system: 'Sistema' },
    category: {
      file: 'Archivos',
      session: 'Sesiones',
      role: 'Agent Roles',
      issue: 'Issues',
      pr: 'Pull Requests',
      skill: 'Skills',
    },
  },
  fr: {
    scope: { project: 'Projet', global: 'Global', system: 'Système' },
    category: {
      file: 'Fichiers',
      session: 'Sessions',
      role: 'Agent Roles',
      issue: 'Issues',
      pr: 'Pull Requests',
      skill: 'Skills',
    },
  },
  ru: {
    scope: { project: 'Проект', global: 'Глобально', system: 'Система' },
    category: {
      file: 'Файлы',
      session: 'Сессии',
      role: 'Роли агентов',
      issue: 'Issues',
      pr: 'Pull Requests',
      skill: 'Навыки',
    },
  },
};

const FILE_ITEMS = [
  { path: 'src/routes/health.ts', detail: 'src/routes/health.ts' },
  { path: 'src/auth/token-refresh.ts', detail: 'src/auth/token-refresh.ts' },
  { path: 'packages/shared/src/ai.ts', detail: 'packages/shared/src/ai.ts' },
  { path: 'packages/shared/src/agent-role.ts', detail: 'packages/shared/src/agent-role.ts' },
  { path: 'README.md', detail: 'README.md' },
] as const;

const SESSION_ITEMS = [
  { id: 'sess-auth', label: 'Fix OAuth refresh race', detail: 'acme/api-server · feat/auth-fix' },
  { id: 'sess-ui', label: 'Redesign settings header', detail: 'acme/web-app · feat/header' },
] as const;

const ROLE_ITEMS = [
  { id: 'role-review', label: '@reviewer', detail: 'Claude Opus 4.6 · 2 machines', badge: 'Role' },
  { id: 'role-fast', label: '@quick-fix', detail: 'Codex Fast · Mac Studio', badge: 'Role' },
  { id: 'role-docs', label: '@docs-editor', detail: 'Claude Sonnet · Linux Box', badge: 'Role' },
] as const;

const SKILL_ITEMS: readonly { name: string; scope: SkillScope }[] = [
  { name: 'review-pr', scope: 'project' },
  { name: 'release-notes', scope: 'project' },
  { name: 'write-tests', scope: 'global' },
  { name: 'genui', scope: 'system' },
];

const DEFAULT_CHIP_BY_KIND: Record<MentionPreviewKind, { id: string; label: string }> = {
  file: { id: 'src/routes/health.ts', label: '@health.ts' },
  session: { id: 'sess-auth', label: '@Fix OAuth refresh race' },
  role: { id: 'role-review', label: '@reviewer' },
  issue: { id: 'issue-412', label: '#412' },
  skill: { id: 'review-pr', label: '$review-pr' },
};

/** Interactive 6-category mention menu powered by @lody/views/mentions. */
export function MentionPreview({
  locale = 'en',
  kind = 'file',
}: {
  locale?: SiteLocale;
  kind?: MentionPreviewKind;
}) {
  const copy = MENTION_COPY[locale];
  const [chips, setChips] = useState<Array<{ id: string; label: string }>>([
    DEFAULT_CHIP_BY_KIND[kind],
  ]);

  const categories: MentionCategoryItem[] = [
    {
      id: 'file',
      label: copy.category.file,
      icon: <Folder className="h-3.5 w-3.5 shrink-0" />,
      items: FILE_ITEMS.map((item) => ({
        id: item.path,
        label: item.path.split('/').pop() || item.path,
        detail: item.detail,
        icon: <FileCode2 className="h-3.5 w-3.5 shrink-0" />,
      })),
    },
    {
      id: 'session',
      label: copy.category.session,
      icon: <MessageSquare className="h-3.5 w-3.5 shrink-0" />,
      items: SESSION_ITEMS.map((item) => ({
        id: item.id,
        label: item.label,
        detail: item.detail,
      })),
    },
    {
      id: 'role',
      label: copy.category.role,
      icon: <Bot className="h-3.5 w-3.5 shrink-0" />,
      items: ROLE_ITEMS.map((item) => ({
        id: item.id,
        label: item.label,
        detail: item.detail,
        badge: item.badge,
      })),
    },
    {
      id: 'issue',
      label: copy.category.issue,
      icon: <CircleDot className="h-3.5 w-3.5 shrink-0" />,
      items: [
        {
          id: 'issue-412',
          label: '#412 Add /health version endpoint',
          detail: 'open · enhancement',
        },
        {
          id: 'issue-398',
          label: '#398 Refresh expired token automatically',
          detail: 'open · bug',
        },
      ],
    },
    {
      id: 'pr',
      label: copy.category.pr,
      icon: <GitPullRequest className="h-3.5 w-3.5 shrink-0" />,
      items: [
        {
          id: 'pr-1284',
          label: '#1284 Refactor session toolbar layout',
          detail: 'open · +142 -64',
        },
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

  const handleSelect = (categoryId: string, item: MentionEntryItem) => {
    const formatted =
      categoryId === 'skill' || item.label.startsWith('@') || item.label.startsWith('#')
        ? item.label
        : `@${item.label}`;
    setChips((prev) =>
      prev.some((chip) => chip.id === item.id) ? prev : [...prev, { id: item.id, label: formatted }]
    );
  };

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-6"
      >
        <div className="mx-auto w-full max-w-2xl space-y-3">
          {chips.length > 0 ? (
            <div className="flex min-h-[36px] flex-wrap items-center gap-1.5 rounded-lg border border-border bg-muted/30 px-3 py-1.5 text-xs">
              {chips.map((chip) => (
                <span
                  key={chip.id}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 font-mono text-[11px] font-medium text-foreground"
                >
                  {chip.label}
                  <button
                    type="button"
                    onClick={() => setChips((prev) => prev.filter((c) => c.id !== chip.id))}
                    aria-label={`Remove ${chip.label}`}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          <MentionMenuView
            categories={categories}
            defaultCategoryId={kind}
            onSelectItem={handleSelect}
            searchPlaceholder={kind === 'skill' ? '$review' : '@src/routes'}
          />
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}
