/**
 * Interactive reference previews for Keyboard Shortcuts and ACP Feature Support:
 *
 * - `KeyboardShortcutsPreview` → macOS / Windows+Linux toggle + category filter + full cheat-sheet
 * - `AcpSupportMatrixPreview`  → Interactive provider comparison matrix replacing the 20-col scroll table
 */

import { useState } from 'react';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { cn } from '@lody/views/lib/cn';
import { Check, Command, Laptop, Minus, Search } from 'lucide-react';
import { SiteViewsPreviewScope } from '../views-preview-scope';

type PreviewProps = { locale?: SiteLocale };

// ---------------------------------------------------------------------------
// 1. KeyboardShortcutsPreview — Verified against packages/components/src/lib/commands/shortcuts.ts
// ---------------------------------------------------------------------------

type ShortcutCategory = 'all' | 'navigation' | 'sessions' | 'composer' | 'global';

type ShortcutRow = {
  id: string;
  category: Exclude<ShortcutCategory, 'all'>;
  en: string;
  zh: string;
  mac: string;
  win: string;
  scopeEn?: string;
  scopeZh?: string;
};

const SHORTCUT_ROWS: readonly ShortcutRow[] = [
  {
    id: 'palette',
    category: 'navigation',
    en: 'Open Command Palette',
    zh: '打开命令面板',
    mac: '⌘K / ⌘⇧P',
    win: 'Ctrl+K / Ctrl+Shift+P',
  },
  {
    id: 'today',
    category: 'navigation',
    en: 'Open Today',
    zh: '打开 Today 每日笔记',
    mac: '⌘⇧D',
    win: 'Ctrl+Shift+D',
  },
  {
    id: 'settings',
    category: 'navigation',
    en: 'Open Settings',
    zh: '打开设置',
    mac: '⌘,',
    win: 'Ctrl+,',
  },
  {
    id: 'sidebar',
    category: 'navigation',
    en: 'Toggle left sidebar',
    zh: '显示 / 隐藏左侧边栏',
    mac: '⌘B',
    win: 'Ctrl+B',
  },
  {
    id: 'explorer',
    category: 'navigation',
    en: 'Toggle Files / Changes sidebar',
    zh: '显示 / 隐藏文件与变更侧栏',
    mac: '⌘⌥B',
    win: 'Ctrl+Alt+B',
  },
  {
    id: 'zen',
    category: 'navigation',
    en: 'Toggle Zen Mode',
    zh: '切换专注模式（Zen Mode）',
    mac: '⌘.',
    win: 'Ctrl+.',
  },
  {
    id: 'back-fwd',
    category: 'navigation',
    en: 'Navigate Back / Forward',
    zh: '后退 / 前进',
    mac: '⌘[ / ⌘]',
    win: 'Ctrl+[ / Ctrl+]',
    scopeEn: 'Desktop',
    scopeZh: '桌面端',
  },

  {
    id: 'new-sess',
    category: 'sessions',
    en: 'New session',
    zh: '新建会话',
    mac: '⌘N (Web: ⌘⌥N)',
    win: 'Ctrl+N (Web: Ctrl+Alt+N)',
  },
  {
    id: 'jump-1-9',
    category: 'sessions',
    en: 'Jump to visible sidebar session 1–9',
    zh: '切换到侧边栏前 9 个可见会话',
    mac: '⌘1 – ⌘9',
    win: 'Ctrl+1 – Ctrl+9',
    scopeEn: 'Desktop',
    scopeZh: '桌面端',
  },
  {
    id: 'prev-next-sess',
    category: 'sessions',
    en: 'Previous / Next visible session',
    zh: '上一个 / 下一个会话',
    mac: '⌘⇧[ / ⌘⇧]',
    win: 'Ctrl+Shift+[ / Ctrl+Shift+]',
    scopeEn: 'Desktop',
    scopeZh: '桌面端',
  },
  {
    id: 'prev-next-tab',
    category: 'sessions',
    en: 'Previous / Next session tab',
    zh: '上一个 / 下一个会话标签页',
    mac: '⌘⇧, / ⌘⇧.',
    win: 'Ctrl+Shift+, / Ctrl+Shift+.',
    scopeEn: 'Desktop',
    scopeZh: '桌面端',
  },
  {
    id: 'new-tab',
    category: 'sessions',
    en: 'New tab (or terminal when focused)',
    zh: '新建标签页（聚焦终端时新建终端）',
    mac: '⌥N / ⌘T',
    win: 'Alt+N / Ctrl+T',
  },
  {
    id: 'archive',
    category: 'sessions',
    en: 'Archive current session',
    zh: '归档当前会话',
    mac: '⌘⌥A',
    win: 'Ctrl+Alt+A',
  },
  {
    id: 'pin',
    category: 'sessions',
    en: 'Pin / Unpin current session',
    zh: '置顶 / 取消置顶当前会话',
    mac: '⌘⌥P',
    win: 'Ctrl+Alt+P',
  },
  {
    id: 'rename',
    category: 'sessions',
    en: 'Rename current session',
    zh: '重命名当前会话',
    mac: 'F2',
    win: 'F2',
  },
  {
    id: 'copy-branch',
    category: 'sessions',
    en: 'Copy current branch name',
    zh: '复制当前分支名',
    mac: '⌥⇧B',
    win: 'Alt+Shift+B',
  },
  {
    id: 'copy-url',
    category: 'sessions',
    en: 'Copy session URL',
    zh: '复制会话链接',
    mac: '⌥⇧C',
    win: 'Alt+Shift+C',
  },

  {
    id: 'focus',
    category: 'composer',
    en: 'Focus composer',
    zh: '聚焦输入框',
    mac: '⌘L',
    win: 'Ctrl+L',
    scopeEn: 'Desktop',
    scopeZh: '桌面端',
  },
  {
    id: 'slash',
    category: 'composer',
    en: 'Open Slash Command Hub',
    zh: '打开 Slash Command Hub',
    mac: '/ (or 、)',
    win: '/ (或 、)',
  },
  {
    id: 'mode',
    category: 'composer',
    en: 'Cycle agent mode',
    zh: '切换 Agent 模式',
    mac: '⇧Tab',
    win: 'Shift+Tab',
    scopeEn: 'In composer',
    scopeZh: '输入框内',
  },
  {
    id: 'plan',
    category: 'composer',
    en: 'Toggle Plan mode',
    zh: '切换 Plan 模式',
    mac: '⌥⇧P',
    win: 'Alt+Shift+P',
    scopeEn: 'In composer',
    scopeZh: '输入框内',
  },
  {
    id: 'history',
    category: 'composer',
    en: 'Recall previously sent messages',
    zh: '上下翻找已发送消息',
    mac: '↑ / ↓',
    win: '↑ / ↓',
    scopeEn: 'Empty composer',
    scopeZh: '空输入框',
  },
  {
    id: 'find',
    category: 'composer',
    en: 'Find in session',
    zh: '在会话中查找',
    mac: '⌘F (Web: ⌘⌥F)',
    win: 'Ctrl+F (Web: Ctrl+Alt+F)',
  },
  {
    id: 'terminal',
    category: 'composer',
    en: 'Toggle embedded terminal',
    zh: '打开 / 收起内嵌终端',
    mac: 'Ctrl+` / ⌘J',
    win: 'Ctrl+` / Ctrl+J',
    scopeEn: 'Desktop',
    scopeZh: '桌面端',
  },
  {
    id: 'save',
    category: 'composer',
    en: 'Save open file',
    zh: '保存当前文件',
    mac: '⌘S',
    win: 'Ctrl+S',
  },

  {
    id: 'global-focus',
    category: 'global',
    en: 'Bring Lody to Front',
    zh: '将 Lody 窗口置顶',
    mac: '⌘⇧L',
    win: 'Ctrl+Shift+L',
    scopeEn: 'Global OS',
    scopeZh: '桌面全局',
  },
  {
    id: 'global-today',
    category: 'global',
    en: 'Toggle Today Window',
    zh: '显示 / 隐藏 Today 独立窗口',
    mac: '⌥⇧N',
    win: 'Alt+Shift+N',
    scopeEn: 'Global OS',
    scopeZh: '桌面全局',
  },
];

export function KeyboardShortcutsPreview({ locale = 'en' }: PreviewProps) {
  const isZh = locale === 'zh' || locale === 'zh-hant';
  const [os, setOs] = useState<'mac' | 'win'>('mac');
  const [category, setCategory] = useState<ShortcutCategory>('all');
  const [query, setQuery] = useState('');

  const categories: Array<{ id: ShortcutCategory; label: string }> = [
    { id: 'all', label: isZh ? '全部' : 'All' },
    { id: 'navigation', label: isZh ? '导航与界面' : 'Navigation' },
    { id: 'sessions', label: isZh ? '会话与标签' : 'Sessions & Tabs' },
    { id: 'composer', label: isZh ? '输入与终端' : 'Composer & Tools' },
    { id: 'global', label: isZh ? '系统全局' : 'Global OS' },
  ];

  const q = query.trim().toLowerCase();
  const visible = SHORTCUT_ROWS.filter((row) => {
    if (category !== 'all' && row.category !== category) return false;
    if (!q) return true;
    const text = `${row.en} ${row.zh} ${row.mac} ${row.win}`.toLowerCase();
    return text.includes(q);
  });

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1">
            {categories.map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setCategory(cat.id)}
                className={cn(
                  'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                  category === cat.id
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-muted/60 text-muted-foreground hover:text-foreground'
                )}
              >
                {cat.label}
              </button>
            ))}
          </div>
          <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setOs('mac')}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors',
                os === 'mac'
                  ? 'bg-background font-medium text-foreground shadow-xs'
                  : 'text-muted-foreground'
              )}
            >
              <Command className="h-3 w-3" />
              macOS
            </button>
            <button
              type="button"
              onClick={() => setOs('win')}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors',
                os === 'win'
                  ? 'bg-background font-medium text-foreground shadow-xs'
                  : 'text-muted-foreground'
              )}
            >
              <Laptop className="h-3 w-3" />
              Win / Linux
            </button>
          </div>
        </div>

        <div className="mt-3 flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-2.5 py-1.5 text-xs">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              isZh
                ? '搜索快捷键或动作（如 终端、Today、置顶）…'
                : 'Filter shortcuts (e.g. terminal, Today, pin)…'
            }
            className="w-full bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>

        <div className="mt-3 max-h-[380px] divide-y divide-border/60 overflow-y-auto rounded-lg border border-border">
          {visible.map((row) => {
            const scope = isZh ? row.scopeZh : row.scopeEn;
            return (
              <div
                key={row.id}
                className="flex items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-muted/30"
              >
                <div className="min-w-0 flex-1">
                  <span className="font-medium text-foreground">{isZh ? row.zh : row.en}</span>
                  {scope ? (
                    <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {scope}
                    </span>
                  ) : null}
                </div>
                <kbd className="shrink-0 rounded border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium text-foreground">
                  {os === 'mac' ? row.mac : row.win}
                </kbd>
              </div>
            );
          })}
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. AcpSupportMatrixPreview — Interactive Provider Comparison Matrix
// ---------------------------------------------------------------------------

type CapValue = 'yes' | 'partial' | 'no' | 'http' | 'http-sse';

type ProviderRow = {
  id: string;
  name: string;
  defaultSelected?: boolean;
  caps: Record<string, CapValue>;
};

const PROVIDERS: readonly ProviderRow[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    defaultSelected: true,
    caps: {
      image: 'yes',
      context: 'yes',
      load: 'yes',
      resume: 'yes',
      fork: 'yes',
      extraDirs: 'yes',
      mcp: 'http-sse',
      elicitation: 'yes',
      steering: 'yes',
      forkTurn: 'yes',
      usage: 'yes',
      rateLimits: 'yes',
      tasks: 'yes',
      subagents: 'partial',
      goal: 'yes',
      compaction: 'yes',
    },
  },
  {
    id: 'codex',
    name: 'Codex',
    defaultSelected: true,
    caps: {
      image: 'yes',
      context: 'yes',
      load: 'yes',
      resume: 'yes',
      fork: 'yes',
      extraDirs: 'yes',
      mcp: 'http',
      elicitation: 'yes',
      steering: 'yes',
      forkTurn: 'yes',
      usage: 'yes',
      rateLimits: 'yes',
      tasks: 'yes',
      subagents: 'partial',
      goal: 'yes',
      compaction: 'yes',
    },
  },
  {
    id: 'kimi',
    name: 'Kimi Code',
    defaultSelected: true,
    caps: {
      image: 'yes',
      context: 'yes',
      load: 'yes',
      resume: 'yes',
      fork: 'yes',
      extraDirs: 'yes',
      mcp: 'http-sse',
      elicitation: 'yes',
      steering: 'no',
      forkTurn: 'yes',
      usage: 'yes',
      rateLimits: 'yes',
      tasks: 'yes',
      subagents: 'yes',
      goal: 'no',
      compaction: 'yes',
    },
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    defaultSelected: true,
    caps: {
      image: 'partial',
      context: 'no',
      load: 'yes',
      resume: 'yes',
      fork: 'yes',
      extraDirs: 'no',
      mcp: 'http',
      elicitation: 'yes',
      steering: 'yes',
      forkTurn: 'yes',
      usage: 'yes',
      rateLimits: 'no',
      tasks: 'yes',
      subagents: 'yes',
      goal: 'yes',
      compaction: 'yes',
    },
  },
  {
    id: 'grok',
    name: 'Grok',
    caps: {
      image: 'no',
      context: 'yes',
      load: 'yes',
      resume: 'yes',
      fork: 'yes',
      extraDirs: 'no',
      mcp: 'http-sse',
      elicitation: 'yes',
      steering: 'no',
      forkTurn: 'yes',
      usage: 'yes',
      rateLimits: 'yes',
      tasks: 'partial',
      subagents: 'no',
      goal: 'no',
      compaction: 'no',
    },
  },
  {
    id: 'pi',
    name: 'Pi',
    caps: {
      image: 'yes',
      context: 'yes',
      load: 'yes',
      resume: 'yes',
      fork: 'no',
      extraDirs: 'no',
      mcp: 'http',
      elicitation: 'yes',
      steering: 'yes',
      forkTurn: 'no',
      usage: 'yes',
      rateLimits: 'no',
      tasks: 'no',
      subagents: 'yes',
      goal: 'no',
      compaction: 'yes',
    },
  },
  {
    id: 'devin',
    name: 'Devin',
    caps: {
      image: 'yes',
      context: 'yes',
      load: 'yes',
      resume: 'no',
      fork: 'no',
      extraDirs: 'yes',
      mcp: 'http-sse',
      elicitation: 'yes',
      steering: 'no',
      forkTurn: 'no',
      usage: 'no',
      rateLimits: 'no',
      tasks: 'no',
      subagents: 'no',
      goal: 'no',
      compaction: 'yes',
    },
  },
  {
    id: 'omp',
    name: 'Oh My Pi (OMP)',
    caps: {
      image: 'yes',
      context: 'no',
      load: 'no',
      resume: 'yes',
      fork: 'yes',
      extraDirs: 'no',
      mcp: 'no',
      elicitation: 'yes',
      steering: 'yes',
      forkTurn: 'partial',
      usage: 'yes',
      rateLimits: 'yes',
      tasks: 'yes',
      subagents: 'yes',
      goal: 'yes',
      compaction: 'yes',
    },
  },
  {
    id: 'dimcode',
    name: 'Dimcode',
    caps: {
      image: 'yes',
      context: 'yes',
      load: 'yes',
      resume: 'yes',
      fork: 'yes',
      extraDirs: 'no',
      mcp: 'http-sse',
      elicitation: 'yes',
      steering: 'yes',
      forkTurn: 'yes',
      usage: 'yes',
      rateLimits: 'yes',
      tasks: 'yes',
      subagents: 'yes',
      goal: 'yes',
      compaction: 'yes',
    },
  },
  {
    id: 'minimax',
    name: 'MiniMax Code',
    caps: {
      image: 'yes',
      context: 'no',
      load: 'yes',
      resume: 'yes',
      fork: 'yes',
      extraDirs: 'no',
      mcp: 'http-sse',
      elicitation: 'yes',
      steering: 'yes',
      forkTurn: 'no',
      usage: 'yes',
      rateLimits: 'no',
      tasks: 'no',
      subagents: 'yes',
      goal: 'yes',
      compaction: 'no',
    },
  },
  {
    id: 'bub',
    name: 'Bub',
    caps: {
      image: 'no',
      context: 'no',
      load: 'yes',
      resume: 'yes',
      fork: 'no',
      extraDirs: 'no',
      mcp: 'http-sse',
      elicitation: 'yes',
      steering: 'yes',
      forkTurn: 'no',
      usage: 'no',
      rateLimits: 'no',
      tasks: 'no',
      subagents: 'no',
      goal: 'no',
      compaction: 'no',
    },
  },
];

type FeatureMeta = {
  id: string;
  group: 'acp' | 'lody';
  en: string;
  zh: string;
  tipEn: string;
  tipZh: string;
};

const FEATURES: readonly FeatureMeta[] = [
  {
    id: 'image',
    group: 'acp',
    en: 'Image input',
    zh: '图像输入',
    tipEn: 'Attach screenshots/images in prompts (DeepSeek depends on selected model)',
    tipZh: '在消息中发送图片（DeepSeek 取决于所选模型）',
  },
  {
    id: 'context',
    group: 'acp',
    en: 'Embedded context',
    zh: '内嵌上下文',
    tipEn: 'Send rich file/mention context blocks over ACP',
    tipZh: '通过 ACP 传递文件与提及上下文块',
  },
  {
    id: 'fork',
    group: 'acp',
    en: 'Native Fork / Side Chat',
    zh: '原生 Fork / 侧边对话',
    tipEn: 'Branch a session cleanly or open Side Chat',
    tipZh: '支持原生分叉会话与右侧栏侧边对话',
  },
  {
    id: 'extraDirs',
    group: 'acp',
    en: 'Extra directories',
    zh: '额外目录',
    tipEn: 'Grant access to directories outside the primary project',
    tipZh: '允许访问主项目之外的额外目录',
  },
  {
    id: 'mcp',
    group: 'acp',
    en: 'Remote MCP transport',
    zh: '远程 MCP 传输',
    tipEn: 'Streamable HTTP or SSE for remote MCP servers',
    tipZh: '远程 MCP 服务器的 Streamable HTTP 或 SSE 传输方式',
  },
  {
    id: 'elicitation',
    group: 'acp',
    en: 'AskUserQuestion',
    zh: '结构化提问',
    tipEn: 'Interactive single/multi-select questions mid-turn',
    tipZh: '运行中弹出单选/多选/自由回答卡片',
  },
  {
    id: 'steering',
    group: 'lody',
    en: 'Live Steering',
    zh: '运行中引导（Steer）',
    tipEn: 'Guide an active turn without cancelling it',
    tipZh: '不中断当前轮次直接发送引导消息',
  },
  {
    id: 'forkTurn',
    group: 'lody',
    en: 'Fork from earlier turn',
    zh: '从历史轮次 Fork',
    tipEn: 'Fork from any earlier completed response, not just the latest',
    tipZh: '支持从更早的任意已完成回复处分叉',
  },
  {
    id: 'usage',
    group: 'lody',
    en: 'Token & context usage',
    zh: 'Token 与上下文用量',
    tipEn: 'Reports context window meter and per-model token totals',
    tipZh: '上报上下文窗口余量与按模型 Token 统计',
  },
  {
    id: 'rateLimits',
    group: 'lody',
    en: 'Subscription quotas',
    zh: '订阅额度窗口',
    tipEn: '5h / 7d rate-limit telemetry in Settings and composer',
    tipZh: '在设置与输入框双环指示器中展示订阅配额',
  },
  {
    id: 'tasks',
    group: 'lody',
    en: 'Background / scheduled tasks',
    zh: '后台任务 / 定时汇报',
    tipEn:
      'OMP reports both. Claude, Codex, Kimi and DeepSeek report background tasks. Grok reports scheduled tasks.',
    tipZh:
      'OMP 同时支持两类任务。Claude、Codex、Kimi 和 DeepSeek 支持后台任务，Grok 支持定时任务。',
  },
  {
    id: 'subagents',
    group: 'lody',
    en: 'Subagent controls',
    zh: '子 Agent 控制',
    tipEn: 'Full list/cancel/output vs lifecycle-only (◐)',
    tipZh: '完整查看与取消子 Agent（◐ 为仅生命周期汇报）',
  },
  {
    id: 'goal',
    group: 'lody',
    en: 'Durable Goal mode',
    zh: '持久目标（Goal）',
    tipEn: 'Pause, resume, and track multi-turn session goals',
    tipZh: '支持跨轮次目标追踪、暂停、继续与清除',
  },
  {
    id: 'compaction',
    group: 'lody',
    en: 'Context compaction UI',
    zh: '上下文压缩提示',
    tipEn: 'Shows inline compaction progress & completion state',
    tipZh: '对话内实时展示上下文压缩中与完成状态',
  },
];

export function AcpSupportMatrixPreview({ locale = 'en' }: PreviewProps) {
  const isZh = locale === 'zh' || locale === 'zh-hant';
  const [selectedIds, setSelectedIds] = useState<string[]>(['claude', 'codex', 'kimi', 'dsh']);
  const [group, setGroup] = useState<'all' | 'acp' | 'lody'>('all');

  const toggleProvider = (id: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) {
        return prev.length > 1 ? prev.filter((item) => item !== id) : prev;
      }
      return [...prev, id];
    });
  };

  const selectedProviders = PROVIDERS.filter((p) => selectedIds.includes(p.id));
  const visibleFeatures = FEATURES.filter((f) => group === 'all' || f.group === group);

  const renderCell = (val: CapValue) => {
    if (val === 'yes') {
      return (
        <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
          <Check className="h-3.5 w-3.5" strokeWidth={2.5} />
        </span>
      );
    }
    if (val === 'partial') {
      return (
        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-600 dark:text-amber-400">
          ◐
        </span>
      );
    }
    if (val === 'http' || val === 'http-sse') {
      return (
        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">
          {val === 'http-sse' ? 'HTTP+SSE' : 'HTTP'}
        </span>
      );
    }
    return <Minus className="mx-auto h-3.5 w-3.5 text-muted-foreground/50" />;
  };

  return (
    <div className="my-6">
      <SiteViewsPreviewScope
        locale={locale}
        className="overflow-hidden rounded-xl border border-border bg-background p-4 text-foreground shadow-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1.5">
            {PROVIDERS.map((p) => {
              const active = selectedIds.includes(p.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => toggleProvider(p.id)}
                  className={cn(
                    'rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                    active
                      ? 'border-primary bg-primary/10 text-foreground'
                      : 'border-border bg-card text-muted-foreground hover:text-foreground'
                  )}
                >
                  {p.name}
                </button>
              );
            })}
          </div>
          <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
            {(
              [
                ['all', isZh ? '全部' : 'All'],
                ['acp', 'ACP'],
                ['lody', isZh ? 'Lody 扩展' : 'Lody Ext'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setGroup(key)}
                className={cn(
                  'rounded-md px-2 py-1 transition-colors',
                  group === key
                    ? 'bg-background font-medium text-foreground shadow-xs'
                    : 'text-muted-foreground'
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-3 overflow-x-auto rounded-lg border border-border">
          <table className="m-0 w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-border bg-muted/40">
                <th className="px-3 py-2 text-left font-semibold">
                  {isZh ? '能力' : 'Capability'}
                </th>
                {selectedProviders.map((p) => (
                  <th key={p.id} className="whitespace-nowrap px-3 py-2 text-center font-semibold">
                    {p.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {visibleFeatures.map((feat) => (
                <tr key={feat.id} className="hover:bg-muted/20">
                  <td className="px-3 py-2" title={isZh ? feat.tipZh : feat.tipEn}>
                    <div className="font-medium text-foreground">{isZh ? feat.zh : feat.en}</div>
                    <div className="text-[11px] text-muted-foreground">
                      {isZh ? feat.tipZh : feat.tipEn}
                    </div>
                  </td>
                  {selectedProviders.map((p) => (
                    <td key={p.id} className="px-3 py-2 text-center">
                      {renderCell(p.caps[feat.id] ?? 'no')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SiteViewsPreviewScope>
    </div>
  );
}
