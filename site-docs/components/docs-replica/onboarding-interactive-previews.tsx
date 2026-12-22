/**
 * Lightweight interactive onboarding & workflow previews for Lody Docs:
 *
 * - `ConceptMapPreview`            → Clickable mental-model map
 * - `QuickstartInstallPreview`     → Unified Desktop download CTA + macOS Homebrew + Server CLI
 * - `AgentRolePreview`             → Role preset selector & override detach demo
 * - `ScheduledTaskPreview`         → Agent schedule proposal card
 * - `DeviceResourceMonitorPreview` → 3-scope resource summary + resident session stop demo
 */

import { useState } from 'react';
import { Button } from '@lody/ui/button';
import { localizeSitePath, type SiteLocale } from '@site/src/site-pages/shared';
import { SiteAnchor } from '@site/components/site-anchor';
import { cn } from '@lody/views/lib/cn';
import {
  ArrowRight,
  Bot,
  CalendarClock,
  Check,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  FolderGit2,
  GitBranch,
  Layers,
  Laptop,
  MessageSquare,
  RotateCcw,
  Server,
  Square,
  Terminal,
  Users,
} from 'lucide-react';
import { SiteViewsPreviewScope } from '../views-preview-scope';

type PreviewProps = { locale?: SiteLocale };

// ---------------------------------------------------------------------------
// 1. ConceptMapPreview
// ---------------------------------------------------------------------------

type ConceptNodeId = 'workspace' | 'machine' | 'project' | 'provider' | 'session' | 'worktree';

type ConceptNodeText = {
  label: string;
  short: string;
  detail: string;
  href: string;
  cta: string;
};

const CONCEPT_NODES_EN: Record<ConceptNodeId, ConceptNodeText> = {
  workspace: {
    label: 'Workspace',
    short: 'Team & settings boundary',
    detail:
      'Top-level container for members, shared machines, projects, Agent Roles, and sessions.',
    href: '/docs/team',
    cta: 'Team & permissions',
  },
  machine: {
    label: 'Machine',
    short: 'Where agents actually run',
    detail:
      'Your laptop (bundled desktop daemon), a remote Linux server, or a teammate’s shared machine. Machines stay private until shared.',
    href: '/docs/machines',
    cta: 'Machines guide',
  },
  project: {
    label: 'Project / Repo',
    short: 'Local folder, GitHub, or GitLab',
    detail:
      'Start with any local directory, or connect GitHub / GitLab for managed worktrees, PR/MR review, CI status, and Auto Delivery.',
    href: '/docs/local-project',
    cta: 'Projects & Git',
  },
  provider: {
    label: 'AI Providers & Roles',
    short: 'Runtime + auth + reusable presets',
    detail:
      'AI Providers configure runtimes on a machine. Agent Roles save reusable machine + model + permission presets you can invoke with @role.',
    href: '/docs/ai-providers',
    cta: 'AI Providers',
  },
  session: {
    label: 'Session',
    short: 'One task, live across devices',
    detail:
      'Chat turns (rounds), inline diffs, line comments, Browser/Simulator preview, tabs, side chats, and live handoff to teammates.',
    href: '/docs/session',
    cta: 'Sessions guide',
  },
  worktree: {
    label: 'Worktree & PR',
    short: 'Isolated checkout per task',
    detail:
      'Each Git session gets its own worktree and branch so parallel agents never overwrite each other. Open a PR/MR or archive to clean up automatically.',
    href: '/docs/worktrees',
    cta: 'Worktrees',
  },
};

const CONCEPT_NODES_ZH: Record<ConceptNodeId, ConceptNodeText> = {
  workspace: {
    label: '工作区（Workspace）',
    short: '团队与配置边界',
    detail: '成员、共享机器、项目、Agent 角色与会话的顶层容器。',
    href: '/docs/team',
    cta: '团队与权限',
  },
  machine: {
    label: '机器（Machine）',
    short: 'Agent 实际执行的位置',
    detail: '桌面端内置 Daemon、远程服务器或同事共享机器。机器默认仅自己可见。',
    href: '/docs/machines',
    cta: '机器与连接',
  },
  project: {
    label: '项目 / 仓库',
    short: '本地目录、GitHub 或 GitLab',
    detail: '本地目录开箱即用；接入 GitHub 或 GitLab 后可获得托管 Worktree、PR/MR 审阅与自动交付。',
    href: '/docs/local-project',
    cta: '项目与 Git',
  },
  provider: {
    label: 'AI Providers 与角色',
    short: '运行时 + 认证 + 可复用预设',
    detail: 'AI Providers 管理各机器上的运行时；Agent 角色把常用机器、模型与权限存成一键预设。',
    href: '/docs/ai-providers',
    cta: 'AI Providers',
  },
  session: {
    label: '会话（Session）',
    short: '一个任务，多端实时同步',
    detail: '逐轮对话与 Diff、行评论、Browser/模拟器预览、多标签，以及随时交接给同事。',
    href: '/docs/session',
    cta: '会话与多标签',
  },
  worktree: {
    label: '工作树与 PR/MR',
    short: '每个任务独立的隔离目录',
    detail: '每个 Git 会话使用独立 Worktree 与分支，多个并行 Agent 互不覆盖文件。',
    href: '/docs/worktrees',
    cta: '工作树机制',
  },
};

const CONCEPT_NODES_BY_LOCALE: Record<SiteLocale, Record<ConceptNodeId, ConceptNodeText>> = {
  en: CONCEPT_NODES_EN,
  zh: CONCEPT_NODES_ZH,
  'zh-hant': {
    workspace: {
      ...CONCEPT_NODES_ZH.workspace,
      label: '工作區（Workspace）',
      short: '團隊與設定邊界',
      cta: '團隊與權限',
    },
    machine: {
      ...CONCEPT_NODES_ZH.machine,
      label: '機器（Machine）',
      short: 'Agent 實際執行的位置',
      cta: '機器與連線',
    },
    project: {
      ...CONCEPT_NODES_ZH.project,
      label: '專案 / 儲存庫',
      short: '本機目錄、GitHub 或 GitLab',
      cta: '專案與 Git',
    },
    provider: {
      ...CONCEPT_NODES_ZH.provider,
      label: 'AI Providers 與角色',
      short: '執行環境 + 驗證 + 預設',
      cta: 'AI Providers',
    },
    session: {
      ...CONCEPT_NODES_ZH.session,
      label: '工作階段（Session）',
      short: '一項任務，多端即時同步',
      cta: '工作階段',
    },
    worktree: {
      ...CONCEPT_NODES_ZH.worktree,
      label: 'Worktree 與 PR/MR',
      short: '彼此隔離的工作目錄',
      cta: 'Worktree',
    },
  },
  ja: {
    workspace: {
      ...CONCEPT_NODES_EN.workspace,
      label: 'ワークスペース',
      short: 'チームと設定の境界',
    },
    machine: { ...CONCEPT_NODES_EN.machine, label: 'マシン', short: 'エージェントの実行環境' },
    project: {
      ...CONCEPT_NODES_EN.project,
      label: 'プロジェクト / リポジトリ',
      short: 'ローカル・GitHub・GitLab',
    },
    provider: {
      ...CONCEPT_NODES_EN.provider,
      label: 'AI Providers & ロール',
      short: 'ランタイム・認証・プリセット',
    },
    session: {
      ...CONCEPT_NODES_EN.session,
      label: 'セッション',
      short: '1 タスク・マルチデバイス同期',
    },
    worktree: {
      ...CONCEPT_NODES_EN.worktree,
      label: 'Worktree & PR/MR',
      short: 'タスクごとの隔離チェックアウト',
    },
  },
  ko: {
    workspace: { ...CONCEPT_NODES_EN.workspace, label: '워크스페이스', short: '팀과 설정 경계' },
    machine: { ...CONCEPT_NODES_EN.machine, label: '머신', short: '에이전트 실행 위치' },
    project: {
      ...CONCEPT_NODES_EN.project,
      label: '프로젝트 / 저장소',
      short: '로컬·GitHub·GitLab',
    },
    provider: {
      ...CONCEPT_NODES_EN.provider,
      label: 'AI Providers & 역할',
      short: '런타임·인증·프리셋',
    },
    session: { ...CONCEPT_NODES_EN.session, label: '세션', short: '하나의 작업, 실시간 동기화' },
    worktree: {
      ...CONCEPT_NODES_EN.worktree,
      label: 'Worktree & PR/MR',
      short: '작업별 격리 체크아웃',
    },
  },
  es: CONCEPT_NODES_EN,
  fr: CONCEPT_NODES_EN,
  ru: CONCEPT_NODES_EN,
};

const NODE_ICONS: Record<ConceptNodeId, typeof Users> = {
  workspace: Users,
  machine: Server,
  project: FolderGit2,
  provider: Bot,
  session: MessageSquare,
  worktree: GitBranch,
};

export function ConceptMapPreview({ locale = 'en' }: PreviewProps) {
  const nodes = CONCEPT_NODES_BY_LOCALE[locale];
  const [active, setActive] = useState<ConceptNodeId>('session');
  const current = nodes[active];

  const renderNode = (id: ConceptNodeId) => {
    const Icon = NODE_ICONS[id];
    const node = nodes[id];
    const isSelected = active === id;
    return (
      <button
        key={id}
        type="button"
        onClick={() => setActive(id)}
        className={cn(
          'flex flex-col items-start rounded-lg border px-3 py-2.5 text-left transition-all',
          isSelected
            ? 'border-primary bg-primary/10 text-foreground shadow-xs ring-1 ring-primary/30'
            : 'border-border bg-card text-foreground hover:border-foreground/30 hover:bg-muted/40'
        )}
      >
        <span className="flex items-center gap-1.5 text-xs font-semibold">
          <Icon className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          {node.label}
        </span>
        <span className="mt-0.5 text-[11px] text-muted-foreground">{node.short}</span>
      </button>
    );
  };

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-5"
      >
        <div className="grid gap-2.5 sm:grid-cols-3">
          {renderNode('workspace')}
          {renderNode('machine')}
          {renderNode('project')}
          {renderNode('provider')}
          {renderNode('session')}
          {renderNode('worktree')}
        </div>
        <div className="mt-4 flex flex-col justify-between gap-3 rounded-lg border border-border bg-muted/35 p-3.5 sm:flex-row sm:items-center">
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-semibold">{current.label}</div>
            <p className="text-xs leading-relaxed text-muted-foreground">{current.detail}</p>
          </div>
          <SiteAnchor
            href={localizeSitePath(current.href, locale)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground no-underline hover:bg-muted"
          >
            <span>{current.cta}</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </SiteAnchor>
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. QuickstartInstallPreview — Unified Desktop CTA + macOS Homebrew + Server CLI
// ---------------------------------------------------------------------------

type InstallCopy = {
  desktopTab: string;
  serverUnixTab: string;
  serverWinTab: string;
  desktopTitle: string;
  desktopSub: string;
  downloadBtn: string;
  brewLabel: string;
  serverNote: string;
};

const INSTALL_COPY: Record<SiteLocale, InstallCopy> = {
  en: {
    desktopTab: 'Desktop App',
    serverUnixTab: 'Linux / macOS Server',
    serverWinTab: 'Windows Server',
    desktopTitle: 'macOS, Windows & Linux',
    desktopSub: 'Includes the local daemon automatically — install, sign in, and start chatting.',
    downloadBtn: 'Download Lody',
    brewLabel: 'macOS Homebrew',
    serverNote: 'No Node.js required. Installs lody, signs in, and starts the background daemon.',
  },
  zh: {
    desktopTab: '桌面端',
    serverUnixTab: 'Linux / macOS 服务器',
    serverWinTab: 'Windows 服务器',
    desktopTitle: '支持 macOS、Windows 与 Linux',
    desktopSub: '自带本机后台服务，下载登录后即可直接开始对话。',
    downloadBtn: '前往下载桌面端',
    brewLabel: 'macOS 也可使用 Homebrew 安装',
    serverNote: '无需预装 Node.js，自动安装 lody、完成登录并在后台启动服务。',
  },
  'zh-hant': {
    desktopTab: '桌面端',
    serverUnixTab: 'Linux / macOS 伺服器',
    serverWinTab: 'Windows 伺服器',
    desktopTitle: '支援 macOS、Windows 與 Linux',
    desktopSub: '內建本機背景服務，下載登入後即可直接開始對話。',
    downloadBtn: '前往下載桌面端',
    brewLabel: 'macOS 亦可使用 Homebrew 安裝',
    serverNote: '無需預裝 Node.js，自動安裝 lody、完成登入並在背景啟動服務。',
  },
  ja: {
    desktopTab: 'デスクトップアプリ',
    serverUnixTab: 'Linux / macOS サーバー',
    serverWinTab: 'Windows サーバー',
    desktopTitle: 'macOS・Windows・Linux 対応',
    desktopSub: 'ローカルデーモン内蔵。インストールしてサインインするだけですぐ使えます。',
    downloadBtn: 'Lody をダウンロード',
    brewLabel: 'macOS（Homebrew）',
    serverNote: 'Node.js 不要で lody の導入・サインイン・バックグラウンド起動まで完了します。',
  },
  ko: {
    desktopTab: '데스크톱 앱',
    serverUnixTab: 'Linux / macOS 서버',
    serverWinTab: 'Windows 서버',
    desktopTitle: 'macOS, Windows 및 Linux 지원',
    desktopSub: '로컬 데몬이 내장되어 설치 후 로그인하면 바로 시작할 수 있습니다.',
    downloadBtn: 'Lody 다운로드',
    brewLabel: 'macOS Homebrew',
    serverNote: 'Node.js 없이 lody 설치, 로그인 및 백그라운드 데몬 시작까지 자동 완료됩니다.',
  },
  es: {
    desktopTab: 'App de escritorio',
    serverUnixTab: 'Servidor Linux / macOS',
    serverWinTab: 'Servidor Windows',
    desktopTitle: 'macOS, Windows y Linux',
    desktopSub: 'Incluye el demonio local automáticamente: instala, inicia sesión y empieza.',
    downloadBtn: 'Descargar Lody',
    brewLabel: 'Homebrew en macOS',
    serverNote:
      'Sin Node.js previo. Instala lody, inicia sesión y arranca el servicio en segundo plano.',
  },
  fr: {
    desktopTab: 'Application bureau',
    serverUnixTab: 'Serveur Linux / macOS',
    serverWinTab: 'Serveur Windows',
    desktopTitle: 'macOS, Windows et Linux',
    desktopSub: 'Inclut le démon local automatiquement : installez, connectez-vous et démarrez.',
    downloadBtn: 'Télécharger Lody',
    brewLabel: 'macOS via Homebrew',
    serverNote: 'Sans Node.js requis. Installe lody, connecte la machine et démarre le démon.',
  },
  ru: {
    desktopTab: 'Десктопное приложение',
    serverUnixTab: 'Сервер Linux / macOS',
    serverWinTab: 'Сервер Windows',
    desktopTitle: 'macOS, Windows и Linux',
    desktopSub: 'Локальный демон уже встроен: установите, войдите и начинайте работу.',
    downloadBtn: 'Скачать Lody',
    brewLabel: 'macOS через Homebrew',
    serverNote: 'Node.js не требуется: скрипт установит lody, выполнит вход и запустит демон.',
  },
};

const BREW_CMD = 'brew install --cask lody';
const UNIX_SERVER_CMD = "curl -fsSL 'https://api.lody.ai/install.sh' | sh -s -- --channel 'stable'";
const WIN_SERVER_CMD =
  "& ([scriptblock]::Create((irm 'https://api.lody.ai/install.ps1'))) -Channel 'stable'";

export function QuickstartInstallPreview({ locale = 'en' }: PreviewProps) {
  const copy = INSTALL_COPY[locale];
  const [tab, setTab] = useState<'desktop' | 'server-unix' | 'server-win'>('desktop');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const downloadHref = localizeSitePath('/download', locale);

  const copyText = (key: string, value: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    }
  };

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm sm:p-5"
      >
        <div className="flex flex-wrap gap-1.5">
          {(
            [
              ['desktop', copy.desktopTab, Laptop],
              ['server-unix', copy.serverUnixTab, Server],
              ['server-win', copy.serverWinTab, Server],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                tab === id
                  ? 'border-primary bg-primary/10 text-foreground'
                  : 'border-border bg-card text-muted-foreground hover:text-foreground'
              )}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>

        {tab === 'desktop' ? (
          <div className="mt-4 space-y-3">
            <div className="flex flex-col justify-between gap-3 rounded-lg border border-border bg-card p-4 sm:flex-row sm:items-center">
              <div className="space-y-1">
                <div className="text-sm font-semibold">{copy.desktopTitle}</div>
                <p className="m-0 text-xs text-muted-foreground">{copy.desktopSub}</p>
              </div>
              <Button
                variant="primary"
                size="medium"
                nativeButton={false}
                render={<a href={downloadHref} target="_blank" rel="noreferrer" />}
              >
                <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{copy.downloadBtn}</span>
                <ExternalLink className="h-3 w-3 shrink-0 opacity-80" aria-hidden="true" />
              </Button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/35 px-3.5 py-2.5 text-xs">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
                  <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                  {copy.brewLabel}
                </span>
                <code className="rounded bg-background px-2 py-0.5 font-mono text-xs text-foreground">
                  {BREW_CMD}
                </code>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="mini"
                icon
                onClick={() => copyText('brew', BREW_CMD)}
                aria-label="Copy"
              >
                {copiedKey === 'brew' ? (
                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-4 space-y-2.5">
            <div className="flex items-start justify-between gap-2 rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs">
              <pre className="m-0 min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-all bg-transparent p-0 text-foreground">
                {tab === 'server-unix' ? UNIX_SERVER_CMD : WIN_SERVER_CMD}
              </pre>
              <Button
                type="button"
                variant="ghost"
                size="mini"
                icon
                onClick={() =>
                  copyText(tab, tab === 'server-unix' ? UNIX_SERVER_CMD : WIN_SERVER_CMD)
                }
                aria-label="Copy"
              >
                {copiedKey === tab ? (
                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </Button>
            </div>
            <p className="m-0 text-xs text-muted-foreground">{copy.serverNote}</p>
          </div>
        )}
      </SiteViewsPreviewScope>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. AgentRolePreview
// ---------------------------------------------------------------------------

type DemoRole = {
  id: string;
  name: string;
  alias: string;
  machines: string;
  provider: string;
  model: string;
  permission: string;
};

const DEMO_ROLES: readonly DemoRole[] = [
  {
    id: 'reviewer',
    name: 'Code Reviewer',
    alias: '@reviewer',
    machines: 'Mac Studio + Linux Build (2)',
    provider: 'Claude Code',
    model: 'claude-opus-4-6',
    permission: 'Read-only / Plan',
  },
  {
    id: 'fast-fixer',
    name: 'Quick Fixer',
    alias: '@quick-fix',
    machines: 'Mac Studio',
    provider: 'Codex',
    model: 'gpt-5.4 (Fast)',
    permission: 'Agent (full access)',
  },
  {
    id: 'docs',
    name: 'Docs Writer',
    alias: '@docs',
    machines: 'Any paired machine (3)',
    provider: 'Claude Code',
    model: 'claude-sonnet-4-6',
    permission: 'Ask before shell',
  },
];

export function AgentRolePreview({ locale = 'en' }: PreviewProps) {
  const isZh = locale === 'zh' || locale === 'zh-hant';
  const [roleId, setRoleId] = useState<string>('reviewer');
  const [overridden, setOverridden] = useState(false);

  const role = DEMO_ROLES.find((r) => r.id === roleId) ?? DEMO_ROLES[0]!;

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm"
      >
        <div className="flex flex-wrap items-center gap-2">
          {DEMO_ROLES.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setRoleId(item.id);
                setOverridden(false);
              }}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                roleId === item.id && !overridden
                  ? 'border-primary bg-primary/10 text-foreground ring-1 ring-primary/30'
                  : 'border-border bg-card text-muted-foreground hover:text-foreground'
              )}
            >
              <Bot className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{item.name}</span>
              <code className="rounded bg-muted px-1 text-[10px]">{item.alias}</code>
            </button>
          ))}
        </div>

        <div className="mt-3 grid gap-2 rounded-lg border border-border bg-muted/30 p-3 text-xs sm:grid-cols-2">
          <div>
            <span className="text-muted-foreground">
              {isZh ? '目标机器：' : 'Target machines: '}
            </span>
            <span className="font-medium">{role.machines}</span>
          </div>
          <div>
            <span className="text-muted-foreground">
              {isZh ? 'AI Provider：' : 'AI Provider: '}
            </span>
            <span className="font-medium">{role.provider}</span>
          </div>
          <div>
            <span className="text-muted-foreground">{isZh ? '模型：' : 'Model: '}</span>
            <span className="font-mono font-medium">
              {overridden ? 'gpt-5.4-mini' : role.model}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground">{isZh ? '权限：' : 'Permission: '}</span>
            <span className="font-medium">{role.permission}</span>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">
            {overridden
              ? isZh
                ? '已手动覆盖模型 · 角色标签解除绑定（原角色定义不变）'
                : 'Manual override active · role preset detached'
              : isZh
                ? `已套用 ${role.alias}`
                : `Active preset: ${role.alias}`}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="small"
            onClick={() => setOverridden((prev) => !prev)}
          >
            {overridden
              ? isZh
                ? '恢复角色绑定'
                : 'Re-apply role'
              : isZh
                ? '手动改模型'
                : 'Override model'}
          </Button>
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. ScheduledTaskPreview
// ---------------------------------------------------------------------------

export function ScheduledTaskPreview({ locale = 'en' }: PreviewProps) {
  const isZh = locale === 'zh' || locale === 'zh-hant';
  const [state, setState] = useState<'pending' | 'created' | 'dismissed'>('pending');

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="mx-auto max-w-xl overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm"
      >
        <div className="flex items-start gap-3">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <CalendarClock className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1 space-y-1.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold">
                {isZh ? '把它设为定时任务？' : 'Schedule this task?'}
              </span>
              <span className="rounded bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                0 9 * * 1-5
              </span>
            </div>
            <p className="text-muted-foreground">
              {isZh
                ? '工作日 09:00 · 角色 @reviewer · 目标：新建会话 · 检查昨日合入 PR 并汇总回归风险'
                : 'Weekdays at 09:00 · Role @reviewer · New session · Summarize yesterday’s merged PRs'}
            </p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {state === 'pending' ? (
                <>
                  <span className="inline-flex rounded-md ring-2 ring-primary/50 ring-offset-2 ring-offset-background">
                    <Button
                      type="button"
                      variant="primary"
                      size="small"
                      onClick={() => setState('created')}
                    >
                      {isZh ? '创建定时任务' : 'Create schedule'}
                    </Button>
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="small"
                    onClick={() => setState('dismissed')}
                  >
                    {isZh ? '忽略' : 'Dismiss'}
                  </Button>
                </>
              ) : (
                <div className="flex w-full items-center justify-between">
                  <span className="font-medium text-emerald-600 dark:text-emerald-400">
                    {state === 'created'
                      ? isZh
                        ? '已创建并启用定时任务'
                        : 'Scheduled task created'
                      : isZh
                        ? '已忽略提议'
                        : 'Proposal dismissed'}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="small"
                    onClick={() => setState('pending')}
                  >
                    <RotateCcw className="mr-1 h-3 w-3" />
                    {isZh ? '重置' : 'Reset'}
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5. DeviceResourceMonitorPreview
// ---------------------------------------------------------------------------

type DemoProc = {
  id: string;
  session: string;
  agent: string;
  status: 'running' | 'idle';
  cpu: string;
  mem: string;
};

const INITIAL_PROCS: readonly DemoProc[] = [
  {
    id: 'p1',
    session: 'Refactor auth middleware',
    agent: 'Claude Code',
    status: 'running',
    cpu: '142%',
    mem: '640 MB',
  },
  {
    id: 'p2',
    session: 'Add /health endpoint',
    agent: 'Codex',
    status: 'idle',
    cpu: '0.2%',
    mem: '310 MB',
  },
  {
    id: 'p3',
    session: 'Docs preview audit',
    agent: 'Antigravity',
    status: 'idle',
    cpu: '0.1%',
    mem: '285 MB',
  },
];

export function DeviceResourceMonitorPreview({ locale = 'en' }: PreviewProps) {
  const isZh = locale === 'zh' || locale === 'zh-hant';
  const [procs, setProcs] = useState<DemoProc[]>([...INITIAL_PROCS]);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const stopProc = (proc: DemoProc) => {
    if (proc.status === 'running' && confirmId !== proc.id) {
      setConfirmId(proc.id);
      return;
    }
    setProcs((prev) => prev.filter((p) => p.id !== proc.id));
    setConfirmId(null);
  };

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm"
      >
        <div className="grid gap-2 sm:grid-cols-3">
          <div className="rounded-lg border border-border bg-card p-2.5 text-xs">
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <Layers className="h-3.5 w-3.5" />
              CLI
            </div>
            <div className="mt-1 font-mono text-sm font-semibold">1.4% CPU · 118 MB</div>
          </div>
          <div className="rounded-lg border border-border bg-card p-2.5 text-xs">
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <Cpu className="h-3.5 w-3.5" />
              {isZh ? `ACP 会话 (${procs.length})` : `ACP sessions (${procs.length})`}
            </div>
            <div className="mt-1 font-mono text-sm font-semibold">
              {procs.length === 0
                ? '0% CPU · 0 MB'
                : procs.some((p) => p.status === 'running')
                  ? '142% CPU · 1.2 GB'
                  : '0.3% CPU · 595 MB'}
            </div>
          </div>
          <div className="rounded-lg border border-border bg-card p-2.5 text-xs">
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <Laptop className="h-3.5 w-3.5" />
              {isZh ? '设备信息' : 'Machine info'}
            </div>
            <div className="mt-1 font-mono text-sm font-semibold">10 cores · 32 GB RAM</div>
          </div>
        </div>

        <div className="mt-3 divide-y divide-border rounded-lg border border-border text-xs">
          {procs.length === 0 ? (
            <div className="flex items-center justify-between p-3 text-muted-foreground">
              <span>
                {isZh
                  ? '全部常驻进程已释放（对话历史完整保留）'
                  : 'All resident processes stopped (chat history preserved)'}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="small"
                onClick={() => setProcs([...INITIAL_PROCS])}
              >
                <RotateCcw className="mr-1 h-3 w-3" />
                {isZh ? '重置' : 'Reset'}
              </Button>
            </div>
          ) : (
            procs.map((proc, index) => (
              <div
                key={proc.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{proc.session}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {proc.agent} ·{' '}
                    <span
                      className={
                        proc.status === 'running'
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-emerald-600 dark:text-emerald-400'
                      }
                    >
                      {proc.status}
                    </span>{' '}
                    · {proc.cpu} · {proc.mem}
                  </div>
                </div>
                <span
                  className={cn(
                    'inline-flex rounded-md',
                    index === 0 && 'ring-2 ring-primary/50 ring-offset-1 ring-offset-background'
                  )}
                >
                  <Button
                    type="button"
                    variant={confirmId === proc.id ? 'primary' : 'ghost'}
                    size="small"
                    onClick={() => stopProc(proc)}
                  >
                    <Square className="h-3 w-3 shrink-0" />
                    {confirmId === proc.id
                      ? isZh
                        ? '确认中断并释放'
                        : 'Confirm stop'
                      : isZh
                        ? '停止进程'
                        : 'Stop'}
                  </Button>
                </span>
              </div>
            ))
          )}
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}
