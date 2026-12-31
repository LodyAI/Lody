/**
 * Real UI Spotlight Guides built with @lody/ui + @lody/views tokens:
 *
 * - `SettingsSpotlightPreview`      → Real Lody Settings sidebar + action spotlight
 * - `SessionActionSpotlightPreview` → Real Lody Desktop session chrome (top bar,
 *                                      bottom terminal dock, info bar above composer,
 *                                      and Today selection bar)
 *
 * Every control mirrors the actual component structure in `packages/components`
 * — zero fabricated toolbars and zero redundant meta-captions.
 */

import { useState, type ReactNode } from 'react';
import { CuidaSidebarExpandOutline } from '@lody/ui';
import { Button } from '@lody/ui/button';
import { cn } from '@lody/views/lib/cn';
import type { SiteLocale } from '@site/src/site-pages/shared';
import {
  Bell,
  Bot,
  CalendarArrowUp,
  CalendarDays,
  Check,
  ChevronDown,
  CircleCheck,
  Code2,
  Copy,
  Ellipsis,
  Eye,
  FileDiff,
  Files,
  FileText,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  GitPullRequestDraft,
  Globe,
  Keyboard,
  Laptop,
  Link2,
  LockKeyhole,
  MessageSquarePlus,
  Monitor,
  MonitorPlay,
  MoreHorizontal,
  PictureInPicture2,
  Pin,
  Plug,
  Plus,
  RefreshCw,
  Rocket,
  SlidersHorizontal,
  Square,
  TerminalSquare,
  Trash2,
  UserRoundCog,
  Users,
  X,
} from 'lucide-react';
import { SiteViewsPreviewScope } from '../views-preview-scope';

type PreviewProps = { locale?: SiteLocale };

const SPOTLIGHT_RING =
  'relative ring-2 ring-primary ring-offset-2 ring-offset-background shadow-[0_0_0_4px_hsl(var(--primary)/0.14)]';

function Beacon({ step }: { step?: number }) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute -right-1.5 -top-1.5 z-10 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground shadow-sm"
    >
      {step ?? ''}
    </span>
  );
}

function SpotlightButtonWrap({
  step,
  active = true,
  children,
}: {
  step?: number;
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <span className={cn('relative inline-flex rounded-md', active && SPOTLIGHT_RING)}>
      {active && step != null ? <Beacon step={step} /> : null}
      {children}
    </span>
  );
}

// ---------------------------------------------------------------------------
// 1. SettingsSpotlightPreview — Real Lody Settings navigation + target action
// ---------------------------------------------------------------------------

export type SettingsSpotlightTarget =
  | 'ai-providers'
  | 'projects'
  | 'git-github'
  | 'git-gitlab'
  | 'machines'
  | 'machines-share'
  | 'mcp'
  | 'roles'
  | 'prompts'
  | 'members'
  | 'notifications'
  | 'this-computer'
  | 'shortcuts';

type NavItem = {
  id: string;
  en: string;
  zh: string;
  icon: typeof SlidersHorizontal;
  group: 'personal' | 'workspace' | 'agent' | 'billing';
};

const NAV_ITEMS: readonly NavItem[] = [
  {
    id: 'preferences',
    en: 'Preferences',
    zh: '偏好设置',
    icon: SlidersHorizontal,
    group: 'personal',
  },
  { id: 'machines', en: 'Machines', zh: '机器', icon: Monitor, group: 'workspace' },
  { id: 'projects', en: 'Projects', zh: '项目', icon: FolderOpen, group: 'workspace' },
  { id: 'git', en: 'Git integrations', zh: 'Git 集成', icon: GitBranch, group: 'workspace' },
  { id: 'members', en: 'Members', zh: '成员', icon: Users, group: 'workspace' },
  { id: 'ai-providers', en: 'AI Providers', zh: 'AI Providers', icon: Bot, group: 'agent' },
  { id: 'mcp', en: 'MCP', zh: 'MCP', icon: Plug, group: 'agent' },
  { id: 'roles', en: 'Roles', zh: '角色', icon: UserRoundCog, group: 'agent' },
  { id: 'prompts', en: 'Prompts', zh: 'Prompt', icon: FileText, group: 'agent' },
];

function navIdForTarget(target: SettingsSpotlightTarget): string {
  switch (target) {
    case 'ai-providers':
      return 'ai-providers';
    case 'projects':
      return 'projects';
    case 'git-github':
    case 'git-gitlab':
      return 'git';
    case 'machines':
    case 'machines-share':
      return 'machines';
    case 'mcp':
      return 'mcp';
    case 'roles':
      return 'roles';
    case 'prompts':
      return 'prompts';
    case 'members':
      return 'members';
    case 'notifications':
    case 'this-computer':
    case 'shortcuts':
      return 'preferences';
  }
}

export function SettingsSpotlightPreview({
  locale = 'en',
  target = 'ai-providers',
}: PreviewProps & { target?: SettingsSpotlightTarget }) {
  const isZh = locale === 'zh' || locale === 'zh-hant';
  const [clicked, setClicked] = useState(false);
  const [toggleA, setToggleA] = useState(target === 'this-computer');
  const [toggleB, setToggleB] = useState(true);
  const activeNav = navIdForTarget(target);

  const visibleNav = NAV_ITEMS.filter((item) => {
    if (item.id === activeNav) return true;
    if (
      ['preferences', 'machines', 'projects', 'git', 'ai-providers', 'mcp', 'roles'].includes(
        item.id
      )
    ) {
      return true;
    }
    return false;
  });

  const renderPanel = (): ReactNode => {
    switch (target) {
      case 'ai-providers':
        return (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-sm font-semibold">AI Providers</div>
                <div className="text-xs text-muted-foreground">Mac Studio · Online</div>
              </div>
              <div className="flex items-center gap-2">
                <SpotlightButtonWrap step={2}>
                  <Button
                    type="button"
                    variant="primary"
                    size="small"
                    onClick={() => setClicked((v) => !v)}
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" />
                    {isZh ? '添加 Provider' : 'Add provider'}
                  </Button>
                </SpotlightButtonWrap>
              </div>
            </div>
            <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2 text-xs">
              <div>
                <div className="font-medium">Claude Code</div>
                <div className="text-[11px] text-muted-foreground">
                  {clicked
                    ? isZh
                      ? '连接测试通过 · 发现 5 个模型'
                      : 'Test passed · 5 models ready'
                    : 'v2.1.341 · Managed'}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <span
                  className={cn('inline-flex rounded-md', !clicked && 'ring-1 ring-primary/60')}
                >
                  <Button
                    type="button"
                    variant="secondary"
                    size="small"
                    onClick={() => setClicked(true)}
                  >
                    {clicked ? (
                      <Check className="h-3 w-3 shrink-0 text-emerald-500" />
                    ) : (
                      <RefreshCw className="h-3 w-3 shrink-0" />
                    )}
                    {isZh ? '测试' : 'Test'}
                  </Button>
                </span>
              </div>
            </div>
          </div>
        );

      case 'projects':
        return (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold">{isZh ? '项目' : 'Projects'}</div>
              <SpotlightButtonWrap step={2}>
                <Button
                  type="button"
                  variant="primary"
                  size="small"
                  onClick={() => setClicked((v) => !v)}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  {isZh ? '添加项目' : 'Add project'}
                </Button>
              </SpotlightButtonWrap>
            </div>
            <div className="rounded-lg border border-border bg-card px-3 py-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-medium">~/code/web-app</span>
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {clicked ? (isZh ? '已添加 · Mac Studio' : 'Added · Mac Studio') : 'Mac Studio'}
                </span>
              </div>
            </div>
          </div>
        );

      case 'git-github':
        return (
          <div className="space-y-3">
            <div className="text-sm font-semibold">{isZh ? 'Git 集成' : 'Git integrations'}</div>
            <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2.5 text-xs">
              <div>
                <div className="font-semibold">GitHub</div>
                <div className="text-[11px] text-muted-foreground">
                  {clicked
                    ? isZh
                      ? '已授权 Lody GitHub App · 可勾选同步仓库'
                      : 'GitHub App authorized · select repositories'
                    : isZh
                      ? '授权仓库、PR 与 CI 同步'
                      : 'Authorize repos, PRs & CI sync'}
                </div>
              </div>
              <SpotlightButtonWrap step={2}>
                <Button
                  type="button"
                  variant="primary"
                  size="small"
                  onClick={() => setClicked((v) => !v)}
                >
                  {isZh ? '管理' : 'Manage'}
                </Button>
              </SpotlightButtonWrap>
            </div>
          </div>
        );

      case 'git-gitlab':
        return (
          <div className="space-y-3">
            <div className="text-sm font-semibold">{isZh ? 'Git 集成' : 'Git integrations'}</div>
            <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2.5 text-xs">
              <div>
                <div className="font-semibold">GitLab</div>
                <div className="text-[11px] text-muted-foreground">
                  {clicked
                    ? 'gitlab.company.internal · Token verified'
                    : 'gitlab.com / Self-hosted'}
                </div>
              </div>
              <SpotlightButtonWrap step={2}>
                <Button
                  type="button"
                  variant="primary"
                  size="small"
                  onClick={() => setClicked((v) => !v)}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  {isZh ? '添加实例' : 'Add instance'}
                </Button>
              </SpotlightButtonWrap>
            </div>
          </div>
        );

      case 'machines':
        return (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold">{isZh ? '机器' : 'Machines'}</div>
              <SpotlightButtonWrap step={2}>
                <Button
                  type="button"
                  variant="primary"
                  size="small"
                  onClick={() => setClicked((v) => !v)}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  {isZh ? '添加机器' : 'Add machine'}
                </Button>
              </SpotlightButtonWrap>
            </div>
            <div className="rounded-lg border border-border bg-card px-3 py-2 text-xs">
              {clicked ? (
                <code className="block truncate font-mono text-[11px]">
                  curl -fsSL https://api.lody.ai/install.sh | sh -s -- --auth &lt;one-time-token&gt;
                </code>
              ) : (
                <div className="flex items-center justify-between">
                  <span className="font-medium">
                    Mac Studio ({isZh ? '当前机器' : 'This machine'})
                  </span>
                  <span className="text-emerald-600 dark:text-emerald-400">
                    {isZh ? '在线' : 'Online'}
                  </span>
                </div>
              )}
            </div>
          </div>
        );

      case 'machines-share':
        return (
          <div className="space-y-3">
            <div className="text-sm font-semibold">Mac Studio</div>
            <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2.5 text-xs">
              <div>
                <div className="font-medium">{isZh ? '共享机器' : 'Share machine'}</div>
                <div className="text-[11px] text-muted-foreground">
                  {toggleA
                    ? isZh
                      ? '已共享 · 队友可查看已共享项目并在本机发起会话'
                      : 'Shared · teammates can run sessions on shared projects'
                    : isZh
                      ? '私有 · 仅你自己可见'
                      : 'Private · visible only to you'}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={toggleA}
                onClick={() => setToggleA((v) => !v)}
                className={cn(
                  SPOTLIGHT_RING,
                  'inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors',
                  toggleA ? 'bg-primary' : 'bg-muted'
                )}
              >
                <Beacon step={2} />
                <span
                  className={cn(
                    'h-5 w-5 rounded-full bg-background shadow-sm transition-transform',
                    toggleA ? 'translate-x-5' : 'translate-x-0'
                  )}
                />
              </button>
            </div>
          </div>
        );

      case 'mcp':
        return (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold">MCP</div>
              <SpotlightButtonWrap step={2}>
                <Button
                  type="button"
                  variant="primary"
                  size="small"
                  onClick={() => setClicked((v) => !v)}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  {isZh ? '添加服务器' : 'Add server'}
                </Button>
              </SpotlightButtonWrap>
            </div>
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              {['Context7', 'Linear', 'Sentry', 'GitHub', 'Playwright', 'Figma'].map((name) => (
                <span
                  key={name}
                  className={cn(
                    'rounded-md border px-2 py-1 font-medium',
                    clicked
                      ? 'border-primary/40 bg-primary/10 text-foreground'
                      : 'border-border bg-card text-muted-foreground'
                  )}
                >
                  {name}
                </span>
              ))}
            </div>
          </div>
        );

      case 'roles':
        return (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold">{isZh ? '角色' : 'Roles'}</div>
              <SpotlightButtonWrap step={2}>
                <Button
                  type="button"
                  variant="primary"
                  size="small"
                  onClick={() => setClicked((v) => !v)}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  {isZh ? '新建角色' : 'New role'}
                </Button>
              </SpotlightButtonWrap>
            </div>
            <div className="rounded-lg border border-border bg-card px-3 py-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-medium">Code Reviewer · @reviewer</span>
                <span className="text-[11px] text-muted-foreground">
                  {clicked ? (isZh ? '已共享给工作区' : 'Shared with workspace') : '2 machines'}
                </span>
              </div>
            </div>
          </div>
        );

      case 'prompts':
        return (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold">{isZh ? 'Prompt' : 'Prompts'}</div>
              <SpotlightButtonWrap step={2}>
                <Button
                  type="button"
                  variant="primary"
                  size="small"
                  onClick={() => setClicked((v) => !v)}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  {isZh ? '新建 Prompt' : 'New Prompt'}
                </Button>
              </SpotlightButtonWrap>
            </div>
            <div className="rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs">
              /fix-ci · {isZh ? '在输入框键入 / 调用' : 'Invoke with / in composer'}
            </div>
          </div>
        );

      case 'members':
        return (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold">{isZh ? '成员' : 'Members'}</div>
              <SpotlightButtonWrap step={2}>
                <Button
                  type="button"
                  variant="primary"
                  size="small"
                  onClick={() => setClicked((v) => !v)}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  {isZh ? '邀请成员' : 'Invite Member'}
                </Button>
              </SpotlightButtonWrap>
            </div>
            <div className="rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
              {clicked
                ? isZh
                  ? '已复制工作区邀请链接'
                  : 'Workspace invite link copied'
                : 'Owner · Admin · Member'}
            </div>
          </div>
        );

      case 'notifications':
        return (
          <div className="space-y-2.5 text-xs">
            <div className="text-sm font-semibold">
              {isZh ? '偏好设置 → 会话' : 'Preferences → Conversations'}
            </div>
            <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2">
              <span className="flex items-center gap-1.5 font-medium">
                <Bell className="h-3.5 w-3.5" />
                {isZh
                  ? '使用此电脑时暂停手机通知'
                  : 'Pause phone notifications while using this computer'}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={toggleB}
                onClick={() => setToggleB((v) => !v)}
                className={cn(
                  SPOTLIGHT_RING,
                  'inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors',
                  toggleB ? 'bg-primary' : 'bg-muted'
                )}
              >
                <Beacon step={2} />
                <span
                  className={cn(
                    'h-4 w-4 rounded-full bg-background shadow-sm transition-transform',
                    toggleB ? 'translate-x-4' : 'translate-x-0'
                  )}
                />
              </button>
            </div>
          </div>
        );

      case 'this-computer':
        return (
          <div className="space-y-2.5 text-xs">
            <div className="text-sm font-semibold">
              {isZh ? '偏好设置 → 本机' : 'Preferences → This computer'}
            </div>
            <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2">
              <span className="flex items-center gap-1.5 font-medium">
                <Laptop className="h-3.5 w-3.5" />
                {isZh ? '运行本机 Agent' : 'Run local agent'}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={toggleA}
                onClick={() => setToggleA((v) => !v)}
                className={cn(
                  SPOTLIGHT_RING,
                  'inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors',
                  toggleA ? 'bg-primary' : 'bg-muted'
                )}
              >
                <Beacon step={2} />
                <span
                  className={cn(
                    'h-4 w-4 rounded-full bg-background shadow-sm transition-transform',
                    toggleA ? 'translate-x-4' : 'translate-x-0'
                  )}
                />
              </button>
            </div>
          </div>
        );

      case 'shortcuts':
        return (
          <div className="space-y-2.5 text-xs">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Keyboard className="h-4 w-4" />
              {isZh ? '偏好设置 → 键盘快捷键' : 'Preferences → Keyboard shortcuts'}
            </div>
            <div
              className={cn(
                SPOTLIGHT_RING,
                'inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2'
              )}
            >
              <Beacon step={2} />
              <span>
                {isZh
                  ? '点击任意绑定即可重新录制快捷键'
                  : 'Click any binding to record a custom shortcut'}
              </span>
            </div>
          </div>
        );
    }
  };

  return (
    <div className="my-5">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-sm"
      >
        <div className="flex flex-col sm:flex-row">
          <div className="flex flex-row flex-wrap gap-1 border-b border-border bg-sidebar-background p-2 sm:w-44 sm:shrink-0 sm:flex-col sm:border-b-0 sm:border-r">
            {visibleNav.map((item) => {
              const Icon = item.icon;
              const isActive = item.id === activeNav;
              return (
                <div
                  key={item.id}
                  className={cn(
                    'flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs',
                    isActive
                      ? cn(SPOTLIGHT_RING, 'bg-primary/10 font-semibold text-foreground')
                      : 'text-muted-foreground'
                  )}
                >
                  {isActive ? <Beacon step={1} /> : null}
                  <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">{isZh ? item.zh : item.en}</span>
                </div>
              );
            })}
          </div>
          <div className="min-w-0 flex-1 p-4">{renderPanel()}</div>
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. SessionActionSpotlightPreview — Real Desktop Session Chrome Spotlights
//
// Faithful replicas of the real Lody Desktop surfaces:
//   - Top Bar (`SessionTabBar` + `toolbarNode`): session tab, editor launcher
//     split pill, `SessionAccessControl` pill, `⋯` menu, bottom terminal panel
//     toggle (`CuidaSidebarExpandOutline` -90deg), right sidebar toggle (180deg)
//   - Bottom Terminal Dock (`TerminalDock`): bottom sidebar with 32px tab strip
//     (`TerminalSquare` + title + `×`, `+` new tab, `ChevronDown` collapse)
//   - Session Info Bar (`SessionInfoBar` + `ContextChip`): glued directly above
//     the composer with emerald `MonitorPlay` preview chip, PR/branch/diffstat,
//     `Create PR | ▾` / `Merge | ▾` split actions, and `Rocket` Auto delivery
//   - Today (`TodayView` toolbar + floating `TodaySelectionBar`)
// ---------------------------------------------------------------------------

export type SessionActionTarget =
  | 'terminal'
  | 'browser'
  | 'auto-delivery'
  | 'share'
  | 'create-pr'
  | 'open-in'
  | 'today';

type TerminalTab = {
  id: string;
  title: string;
  cmd: string;
  output: string;
};

const INITIAL_TERMINAL_TABS: readonly TerminalTab[] = [
  {
    id: 'term-1',
    title: 'zsh',
    cmd: 'pnpm test -- health',
    output: '✓ src/health.test.ts (4 tests) 38ms',
  },
  {
    id: 'term-2',
    title: 'git',
    cmd: 'git status -sb',
    output: '## feat/health-endpoint\n M src/routes/health.ts',
  },
];

const EDITOR_LAUNCHERS = ['VS Code', 'Zed', 'Xcode', 'Sublime Text'] as const;

function SessionDesktopTopBar({
  isZh,
  spotlight,
  editorLabel = 'VS Code',
  accessMode = 'private',
  terminalOpen = false,
  onEditorClick,
  onAccessClick,
  onTerminalToggle,
}: {
  isZh: boolean;
  spotlight?: 'open-in' | 'share' | 'terminal';
  editorLabel?: string;
  accessMode?: 'private' | 'read';
  terminalOpen?: boolean;
  onEditorClick?: () => void;
  onAccessClick?: () => void;
  onTerminalToggle?: () => void;
}) {
  return (
    <div className="flex h-11 items-center justify-between gap-2 border-b border-border/70 bg-background px-3 text-xs">
      {/* Left: Session tab strip (`SessionTabBar`) */}
      <div className="flex min-w-0 items-center gap-1.5">
        <div className="flex h-8 max-w-[180px] items-center gap-1.5 rounded-md border border-border/60 bg-muted/60 px-2.5 text-foreground">
          <Bot className="h-3 w-3 shrink-0 opacity-60" aria-hidden="true" />
          <span className="truncate font-medium">feat/health-endpoint</span>
        </div>
        <span
          aria-hidden="true"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground"
        >
          <Plus className="h-3.5 w-3.5" />
        </span>
      </div>

      {/* Right: `toolbarNode` in exact product order */}
      <div className="flex shrink-0 items-center gap-1.5">
        {/* 1. Editor launcher split pill (`headerLauncherPrimary` + `headerLauncherSelect`) */}
        <span
          className={cn(
            'relative inline-flex items-center rounded-md',
            spotlight === 'open-in' && SPOTLIGHT_RING
          )}
        >
          {spotlight === 'open-in' ? <Beacon step={1} /> : null}
          <button
            type="button"
            onClick={onEditorClick}
            className="inline-flex h-6 items-center gap-1 rounded-l-md border border-r-0 border-foreground/15 bg-transparent px-2 text-xs font-medium text-foreground/80 transition-colors hover:border-foreground/30 hover:text-foreground"
          >
            <Code2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{editorLabel}</span>
          </button>
          <button
            type="button"
            aria-label={isZh ? '选择打开方式' : 'Select launcher'}
            onClick={onEditorClick}
            className="inline-flex h-6 items-center rounded-r-md border border-foreground/15 bg-transparent px-1 text-foreground/75 transition-colors hover:border-foreground/30 hover:text-foreground"
          >
            <ChevronDown className="h-3 w-3" aria-hidden="true" />
          </button>
        </span>

        {/* 2. Access pill (`SessionAccessControl`) */}
        <span
          className={cn(
            'relative inline-flex items-center rounded-md',
            spotlight === 'share' && SPOTLIGHT_RING
          )}
        >
          {spotlight === 'share' ? <Beacon step={1} /> : null}
          <button
            type="button"
            onClick={onAccessClick}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-foreground/15 bg-transparent px-2 text-xs font-medium text-foreground/80 transition-colors hover:border-foreground/30 hover:text-foreground"
          >
            {accessMode === 'read' ? (
              <Eye className="h-3 w-3 shrink-0" aria-hidden="true" />
            ) : (
              <LockKeyhole className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            <span className="hidden sm:inline">
              {accessMode === 'read'
                ? isZh
                  ? '团队只读'
                  : 'Team read'
                : isZh
                  ? '私密'
                  : 'Private'}
            </span>
            <ChevronDown className="h-3 w-3 opacity-70" aria-hidden="true" />
          </button>
        </span>

        {/* 3. Session `⋯` menu trigger (`SessionHeaderMenu`) */}
        <span
          aria-hidden="true"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground"
        >
          <Ellipsis className="h-4 w-4" />
        </span>

        {/* 4. Bottom terminal panel toggle (`TerminalDockToggleButton`: -90deg) */}
        <SpotlightButtonWrap step={1} active={spotlight === 'terminal'}>
          <Button
            type="button"
            variant="ghost"
            size="small"
            icon
            aria-label={
              terminalOpen
                ? isZh
                  ? '隐藏终端面板'
                  : 'Hide terminal panel'
                : isZh
                  ? '显示终端面板'
                  : 'Show terminal panel'
            }
            aria-pressed={terminalOpen}
            onClick={onTerminalToggle}
          >
            <CuidaSidebarExpandOutline
              className={cn('h-4 w-4 -rotate-90', terminalOpen && 'text-foreground')}
              aria-hidden="true"
            />
          </Button>
        </SpotlightButtonWrap>

        {/* 5. Right side panel toggle (`sidebarToggleButton`: 180deg) */}
        <span
          aria-hidden="true"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground"
        >
          <CuidaSidebarExpandOutline className="h-4 w-4 rotate-180" />
        </span>
      </div>
    </div>
  );
}

function TerminalDockSpotlight({ isZh }: { isZh: boolean }) {
  const [dockOpen, setDockOpen] = useState(true);
  const [tabs, setTabs] = useState<TerminalTab[]>(() => [...INITIAL_TERMINAL_TABS]);
  const [activeId, setActiveId] = useState<string>('term-1');

  const activeTab = tabs.find((tab) => tab.id === activeId) ?? tabs[0] ?? null;

  const handleToggleDock = () => {
    if (!dockOpen && tabs.length === 0) {
      const next: TerminalTab = {
        id: 'term-1',
        title: 'zsh',
        cmd: 'pwd',
        output: '~/worktrees/feat-health',
      };
      setTabs([next]);
      setActiveId(next.id);
      setDockOpen(true);
      return;
    }
    setDockOpen((open) => !open);
  };

  const handleAddTab = () => {
    if (tabs.length >= 8) return;
    const index = tabs.length + 1;
    const next: TerminalTab = {
      id: `term-${Date.now()}-${index}`,
      title: `zsh (${index})`,
      cmd: 'pwd',
      output: '~/worktrees/feat-health',
    };
    setTabs((prev) => [...prev, next]);
    setActiveId(next.id);
    setDockOpen(true);
  };

  const handleCloseTab = (id: string) => {
    const remaining = tabs.filter((tab) => tab.id !== id);
    setTabs(remaining);
    if (remaining.length === 0) {
      setDockOpen(false);
      return;
    }
    if (activeId === id) {
      setActiveId(remaining[0]!.id);
    }
  };

  return (
    <div className="my-5">
      <SiteViewsPreviewScope
        locale={isZh ? 'zh' : 'en'}
        className="overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-sm"
      >
        <SessionDesktopTopBar
          isZh={isZh}
          spotlight="terminal"
          terminalOpen={dockOpen}
          onTerminalToggle={handleToggleDock}
        />

        {/* Compact conversation surface above the bottom dock */}
        <div className="space-y-2.5 bg-background px-4 py-3 text-xs">
          <div className="flex items-start gap-2 text-muted-foreground">
            <Bot className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
            <p className="m-0 leading-relaxed">
              {isZh ? (
                <>
                  已添加{' '}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                    /health
                  </code>{' '}
                  路由与回归测试，可在下方终端运行{' '}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                    pnpm test
                  </code>{' '}
                  验证。
                </>
              ) : (
                <>
                  Added{' '}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                    /health
                  </code>{' '}
                  endpoint and tests. Run{' '}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                    pnpm test
                  </code>{' '}
                  in the bottom terminal to verify.
                </>
              )}
            </p>
          </div>
          <div className="rounded-lg border border-border/70 bg-card/50 px-3 py-1.5 text-[11px] text-muted-foreground/75">
            {isZh ? '告诉 Agent 你需要什么...' : 'Ask the agent anything...'}
          </div>
        </div>

        {/* Real `TerminalDock` bottom sidebar */}
        {dockOpen && activeTab ? (
          <div className="border-t border-border bg-sidebar-background">
            {/* Top 32px tab strip: terminal tabs + `+` on left, `ChevronDown` collapse on right */}
            <div className="flex min-h-9 items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1 text-[11px] text-muted-foreground">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                {tabs.map((tab) => {
                  const isActive = tab.id === activeTab.id;
                  return (
                    <div
                      key={tab.id}
                      role="tab"
                      aria-selected={isActive}
                      className={cn(
                        'flex h-6 shrink-0 items-center gap-1 rounded-md px-2 transition-colors',
                        isActive
                          ? 'bg-background text-foreground shadow-xs dark:bg-muted/70'
                          : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => setActiveId(tab.id)}
                        className="flex items-center gap-1"
                      >
                        <TerminalSquare
                          className="h-3 w-3 shrink-0 opacity-70"
                          aria-hidden="true"
                        />
                        <span className="max-w-[96px] truncate">{tab.title}</span>
                      </button>
                      <button
                        type="button"
                        aria-label={isZh ? '关闭终端' : 'Close terminal'}
                        onClick={() => handleCloseTab(tab.id)}
                        className="rounded-xs p-0.5 opacity-60 transition-opacity hover:opacity-100"
                      >
                        <X className="h-2.5 w-2.5" aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
                <span className={cn('relative inline-flex rounded-md', SPOTLIGHT_RING)}>
                  <Beacon step={2} />
                  <button
                    type="button"
                    aria-label={isZh ? '新建终端' : 'New terminal'}
                    disabled={tabs.length >= 8}
                    onClick={handleAddTab}
                    className="flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40"
                  >
                    <Plus className="h-3 w-3" aria-hidden="true" />
                  </button>
                </span>
              </div>

              <button
                type="button"
                aria-label={isZh ? '收起终端面板' : 'Hide panel'}
                onClick={() => setDockOpen(false)}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground"
              >
                <ChevronDown className="h-3.5 w-3.5 opacity-75" aria-hidden="true" />
              </button>
            </div>

            {/* Active terminal body */}
            <div className="space-y-1 px-3.5 py-2.5 font-mono text-[11px] leading-relaxed">
              <div>
                <span className="text-emerald-600 dark:text-emerald-400">
                  ~/worktrees/feat-health
                </span>{' '}
                <span className="text-muted-foreground">$</span>{' '}
                <span className="text-foreground">{activeTab.cmd}</span>
              </div>
              <div className="whitespace-pre-line text-muted-foreground">{activeTab.output}</div>
            </div>
          </div>
        ) : null}
      </SiteViewsPreviewScope>
    </div>
  );
}

function TodaySpotlight({ isZh }: { isZh: boolean }) {
  const [converted, setConverted] = useState(false);

  return (
    <div className="my-5">
      <SiteViewsPreviewScope
        locale={isZh ? 'zh' : 'en'}
        className="overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-sm"
      >
        {/* Real `TodayToolbar` (`today-view.tsx`) */}
        <div className="flex h-10 items-center justify-between gap-2 border-b border-border/60 px-4 text-xs">
          <span className="font-medium text-muted-foreground">
            {isZh ? '今天 · 12月21日' : 'Today · Dec 21'}
          </span>
          <div className="flex items-center gap-1 text-muted-foreground">
            <span
              aria-hidden="true"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md"
            >
              <CalendarDays className="h-4 w-4" />
            </span>
            <span
              aria-hidden="true"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md"
            >
              <PictureInPicture2 className="h-4 w-4" />
            </span>
            <span
              aria-hidden="true"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md"
            >
              <Pin className="h-4 w-4 rotate-45" />
            </span>
            <span
              aria-hidden="true"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md"
            >
              <MoreHorizontal className="h-4 w-4" />
            </span>
          </div>
        </div>

        {/* Floating `TodaySelectionBar` + outline bullets (`today-selection-bar.tsx`) */}
        <div className="space-y-2.5 px-4 py-3.5 text-xs">
          <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md">
            <span
              aria-hidden="true"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground"
            >
              <Square className="h-3.5 w-3.5" />
            </span>
            <SpotlightButtonWrap step={1}>
              <Button
                type="button"
                variant={converted ? 'primary' : 'ghost'}
                size="small"
                onClick={() => setConverted((v) => !v)}
              >
                <MessageSquarePlus className="h-3.5 w-3.5 shrink-0" />
                {converted
                  ? isZh
                    ? '已转为会话'
                    : 'Converted'
                  : isZh
                    ? '转换为任务'
                    : 'Convert to task'}
              </Button>
            </SpotlightButtonWrap>
            <span
              aria-hidden="true"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground"
            >
              <CalendarArrowUp className="h-3.5 w-3.5" />
            </span>
            <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border" />
            <span
              aria-hidden="true"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground"
            >
              <Copy className="h-3.5 w-3.5" />
            </span>
            <span
              aria-hidden="true"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </span>
          </div>

          <div className="space-y-1.5 pl-1">
            <div
              className={cn(
                'flex items-center gap-2 rounded-md px-2 py-1.5',
                !converted && 'bg-primary/10'
              )}
            >
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/70"
              />
              {converted ? (
                <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 font-medium text-foreground">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                  {isZh ? '排查缓存穿透并补回归测试' : 'Fix cache stampede and add regression test'}
                </span>
              ) : (
                <span className="font-medium text-foreground">
                  {isZh ? '排查缓存穿透并补回归测试' : 'Fix cache stampede and add regression test'}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 px-2 py-1 text-muted-foreground">
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/50"
              />
              <span>{isZh ? '复核 PR #2857 的 CI 检查结果' : 'Review CI checks on PR #2857'}</span>
            </div>
          </div>
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

export function SessionActionSpotlightPreview({
  locale = 'en',
  target = 'terminal',
}: PreviewProps & { target?: SessionActionTarget }) {
  const isZh = locale === 'zh' || locale === 'zh-hant';
  const [activated, setActivated] = useState(false);
  const [menuOpen, setMenuOpen] = useState(target === 'auto-delivery' || target === 'open-in');
  const [selectedEditor, setSelectedEditor] =
    useState<(typeof EDITOR_LAUNCHERS)[number]>('VS Code');
  const [accessMode, setAccessMode] = useState<'private' | 'read'>('private');

  if (target === 'terminal') {
    return <TerminalDockSpotlight isZh={isZh} />;
  }

  if (target === 'today') {
    return <TodaySpotlight isZh={isZh} />;
  }

  // Top-bar targets: `open-in` (editor split launcher pill) and `share` (`SessionAccessControl`)
  if (target === 'open-in' || target === 'share') {
    return (
      <div className="my-5">
        <SiteViewsPreviewScope
          locale={locale}
          className="overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-sm"
        >
          <SessionDesktopTopBar
            isZh={isZh}
            spotlight={target}
            editorLabel={selectedEditor}
            accessMode={accessMode}
            onEditorClick={() => {
              if (target === 'open-in') setMenuOpen((v) => !v);
            }}
            onAccessClick={() => {
              if (target === 'share') setMenuOpen((v) => !v);
            }}
          />

          {target === 'open-in' && menuOpen ? (
            <div className="flex justify-end bg-muted/20 px-3 py-2.5">
              <div className="w-52 rounded-lg border border-border bg-popover p-1 text-xs text-popover-foreground shadow-md">
                {EDITOR_LAUNCHERS.map((editor) => {
                  const selected = editor === selectedEditor;
                  return (
                    <button
                      key={editor}
                      type="button"
                      onClick={() => setSelectedEditor(editor)}
                      className={cn(
                        'flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left transition-colors',
                        selected
                          ? 'bg-muted/70 font-medium text-foreground'
                          : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'
                      )}
                    >
                      <span className="flex items-center gap-2">
                        <Code2 className="h-3.5 w-3.5 opacity-75" aria-hidden="true" />
                        {editor}
                      </span>
                      {selected ? <Check className="h-3.5 w-3.5 text-primary" /> : null}
                    </button>
                  );
                })}
                <div className="my-1 h-px bg-border" />
                <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground">
                  <FolderOpen className="h-3.5 w-3.5 opacity-75" aria-hidden="true" />
                  <span>{isZh ? '在访达中打开' : 'Open in Finder'}</span>
                </div>
                <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground">
                  <Copy className="h-3.5 w-3.5 opacity-75" aria-hidden="true" />
                  <span>{isZh ? '复制路径' : 'Copy path'}</span>
                </div>
              </div>
            </div>
          ) : null}

          {target === 'share' ? (
            <div className="flex justify-end bg-muted/20 px-3 py-2.5">
              <div className="w-64 space-y-2.5 rounded-lg border border-border bg-popover p-3 text-xs text-popover-foreground shadow-md">
                <div>
                  <div className="font-semibold text-foreground">
                    {isZh ? '团队访问权限' : 'Team access'}
                  </div>
                  <div className="mt-0.5 text-[11px] text-muted-foreground">
                    {accessMode === 'read'
                      ? isZh
                        ? '工作区成员可查看此会话'
                        : 'Workspace members can view this session'
                      : isZh
                        ? '仅你自己可见'
                        : 'Only visible to you'}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-1 rounded-md bg-muted/60 p-0.5">
                  <button
                    type="button"
                    onClick={() => setAccessMode('private')}
                    className={cn(
                      'inline-flex items-center justify-center gap-1 rounded-xs px-2 py-1 text-[11px] font-medium transition-colors',
                      accessMode === 'private'
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <LockKeyhole className="h-3 w-3" aria-hidden="true" />
                    {isZh ? '私密' : 'Private'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setAccessMode('read')}
                    className={cn(
                      SPOTLIGHT_RING,
                      'inline-flex items-center justify-center gap-1 rounded-xs px-2 py-1 text-[11px] font-medium transition-colors',
                      accessMode === 'read'
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <Beacon step={2} />
                    <Eye className="h-3 w-3" aria-hidden="true" />
                    {isZh ? '团队只读' : 'Read'}
                  </button>
                </div>
                <div className="h-px bg-border" />
                <div className="space-y-1 text-muted-foreground">
                  <div className="flex items-center gap-2 rounded-md px-1.5 py-1">
                    <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{isZh ? '公开链接…' : 'Publish public link…'}</span>
                  </div>
                  <div className="flex items-center gap-2 rounded-md px-1.5 py-1">
                    <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{isZh ? '复制链接' : 'Copy link'}</span>
                  </div>
                </div>
              </div>
            </div>
          ) : null}
        </SiteViewsPreviewScope>
      </div>
    );
  }

  // Info-bar targets glued directly ABOVE the composer:
  // `browser` (emerald `MonitorPlay` preview ActionChip), `create-pr`, and `auto-delivery`.
  const hasPr = target === 'auto-delivery' || (target === 'create-pr' && activated);

  return (
    <div className="my-5">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background px-3.5 py-3 text-foreground shadow-sm"
      >
        {/* Popover anchored ABOVE the SessionInfoBar (`side="top"`), matching real product */}
        {target === 'auto-delivery' && menuOpen ? (
          <div className="mb-2 flex justify-end">
            <div className="w-60 rounded-lg border border-border bg-popover p-1 text-xs text-popover-foreground shadow-md">
              <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground">
                <GitCommitHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{isZh ? '提交并推送' : 'Commit & push'}</span>
              </div>
              <div className="my-1 h-px bg-border" />
              <button
                type="button"
                onClick={() => setActivated((v) => !v)}
                className={cn(
                  SPOTLIGHT_RING,
                  'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted/60'
                )}
              >
                <Beacon step={2} />
                <span className="flex items-center gap-2 font-medium text-foreground">
                  <Rocket
                    className={cn(
                      'h-3.5 w-3.5',
                      activated ? 'text-emerald-500' : 'text-muted-foreground'
                    )}
                    aria-hidden="true"
                  />
                  {activated
                    ? isZh
                      ? '自动交付'
                      : 'Auto delivery'
                    : isZh
                      ? '自动交付…'
                      : 'Auto delivery…'}
                </span>
                {activated ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    {isZh ? '运行中' : 'Active'}
                  </span>
                ) : null}
              </button>
            </div>
          </div>
        ) : null}

        {target === 'create-pr' && menuOpen ? (
          <div className="mb-2 flex justify-end">
            <div className="w-48 rounded-lg border border-border bg-popover p-1 text-xs text-popover-foreground shadow-md">
              <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-foreground">
                <GitPullRequestDraft className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{isZh ? '创建草稿 PR' : 'Create draft PR'}</span>
              </div>
              <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-foreground">
                <GitCommitHorizontal className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{isZh ? '提交并推送' : 'Commit & push'}</span>
              </div>
              <div className="my-1 h-px bg-border" />
              <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground">
                <Rocket className="h-3.5 w-3.5" />
                <span>{isZh ? '自动交付…' : 'Auto delivery…'}</span>
              </div>
            </div>
          </div>
        ) : null}

        {target === 'browser' && activated ? (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-muted-foreground">
                <Files className="h-3 w-3 opacity-70" />
                {isZh ? '文件' : 'Files'}
              </span>
              <span className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-muted-foreground">
                <FileDiff className="h-3 w-3 opacity-70" />
                {isZh ? '变更' : 'Changes'}
              </span>
              <span className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 font-medium text-foreground">
                <MonitorPlay className="h-3 w-3 text-emerald-500" />
                {isZh ? '浏览器' : 'Browser'}
              </span>
            </div>
            <span className="truncate font-mono text-[11px] text-muted-foreground">
              http://127.0.0.1:5173/
            </span>
          </div>
        ) : null}

        {/* Real `SessionInfoBar` pill (`session-info-bar.tsx` + `session-info-chips.tsx`) */}
        <div className="flex h-8 items-center gap-1.5 rounded-lg border border-foreground/10 bg-card px-2 text-xs dark:border-border/70 dark:bg-muted/35">
          {target === 'browser' ? (
            <>
              <span className={cn('relative inline-flex rounded-md', SPOTLIGHT_RING)}>
                <Beacon step={1} />
                <button
                  type="button"
                  aria-label={isZh ? '打开预览' : 'Open preview'}
                  onClick={() => setActivated((v) => !v)}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 font-medium text-emerald-600 transition-colors hover:bg-muted-foreground/10 dark:text-emerald-400"
                >
                  <MonitorPlay className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                </button>
              </span>
              <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-muted-foreground/25" />
            </>
          ) : null}

          {/* Context stage: PR/branch icon + repo + branch */}
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {hasPr ? (
              <>
                <span className="inline-flex shrink-0 items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
                  <GitPullRequest className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="tabular-nums">#2564</span>
                </span>
                <CircleCheck
                  className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                  aria-hidden="true"
                />
              </>
            ) : (
              <GitBranch
                className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            )}
            <span className="hidden truncate text-muted-foreground sm:inline">acme/web-app</span>
            <span className="truncate font-medium text-foreground">feat/health-endpoint</span>
          </div>

          {/* Trailing diffstat chip */}
          <span className="hidden h-5 shrink-0 items-center gap-1 rounded-md bg-foreground/[0.06] px-1.5 text-[11px] font-medium tabular-nums sm:inline-flex">
            <span className="text-emerald-600 dark:text-emerald-400">+142</span>
            <span className="text-rose-600 dark:text-rose-400">−18</span>
          </span>

          {/* Trailing `ContextChipActions` split control */}
          {target === 'create-pr' ? (
            <span className={cn('relative inline-flex rounded-md', SPOTLIGHT_RING)}>
              <Beacon step={1} />
              <span className="inline-flex items-center overflow-hidden rounded-md bg-foreground/[0.06] text-[11px] font-medium">
                <button
                  type="button"
                  onClick={() => setActivated((v) => !v)}
                  className="px-2 py-0.5 text-foreground/85 transition-colors hover:bg-foreground/10 hover:text-foreground"
                >
                  {activated ? 'PR #2564' : isZh ? '创建 PR' : 'Create PR'}
                </button>
                <button
                  type="button"
                  aria-label={isZh ? '更多操作' : 'More actions'}
                  onClick={() => setMenuOpen((v) => !v)}
                  className="flex h-5 w-5 items-center justify-center border-l border-foreground/10 text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                >
                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                </button>
              </span>
            </span>
          ) : target === 'auto-delivery' ? (
            <span className="inline-flex items-center text-[11px] font-medium">
              <span className="rounded-l-md bg-foreground/[0.06] px-2 py-0.5 text-foreground/80">
                {isZh ? '合并' : 'Merge'}
              </span>
              <span className={cn('relative inline-flex rounded-md', SPOTLIGHT_RING)}>
                <Beacon step={1} />
                <button
                  type="button"
                  aria-label={isZh ? '更多操作' : 'More actions'}
                  onClick={() => setMenuOpen((v) => !v)}
                  className="relative flex h-5 w-5 items-center justify-center rounded-r-md border-l border-foreground/10 bg-foreground/[0.06] text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                >
                  {activated ? (
                    <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  ) : null}
                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                </button>
              </span>
            </span>
          ) : null}
        </div>

        {/* Top edge of the composer directly beneath `SessionInfoBar` */}
        <div className="mt-2 rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-xs text-muted-foreground/75">
          {isZh ? '告诉 Agent 你需要什么...' : 'Ask the agent anything...'}
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}
