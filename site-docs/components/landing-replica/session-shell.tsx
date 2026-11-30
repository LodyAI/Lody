import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ChevronDown,
  Ellipsis,
  FileDiff,
  Files,
  GitBranch,
  GitPullRequest,
  MonitorPlay,
  PanelRight,
  Plus,
  SquareTerminal,
  X,
} from 'lucide-react';
import { Button } from './button';
import { AgentIcon, WorktreeIcon } from './icons';
import { REPLICA_PR_STATUS_TEXT, ReplicaPrIcon } from './sidebar';
import type { ReplicaAgent, ReplicaLocale, ReplicaPrStatus } from './types';
import { cn } from './utils';

/* Display-only replicas of the desktop session shell (`sessions/`): the merged
   top row (`SessionTabBar variant="session"` + toolbar), the resizable
   chat/right-panel split (`DesktopSessionDetailLayout`), the right panel's tab
   strip (`SessionSidePanelTabBar`) and the composer info bar (`SessionInfoBar`). */

const SHELL_COPY: Record<
  ReplicaLocale,
  {
    newTab: string;
    sessionTabs: string;
    openInEditor: string;
    moreActions: string;
    showPanel: string;
    hidePanel: string;
    addPanel: string;
    closeTab: (label: string) => string;
    browser: string;
    allChanges: string;
  }
> = {
  en: {
    newTab: 'New tab',
    sessionTabs: 'Session tabs',
    openInEditor: 'Open in editor',
    moreActions: 'More actions',
    showPanel: 'Show sidebar',
    hidePanel: 'Hide sidebar',
    addPanel: 'Add panel',
    closeTab: (label) => `Close ${label}`,
    browser: 'Browser',
    allChanges: 'All Changes',
  },
  zh: {
    newTab: '新标签页',
    sessionTabs: '会话标签页',
    openInEditor: '在编辑器中打开',
    moreActions: '更多操作',
    showPanel: '显示侧边栏',
    hidePanel: '隐藏侧边栏',
    addPanel: '添加面板',
    closeTab: (label) => `关闭 ${label}`,
    browser: '浏览器',
    allChanges: '全部变更',
  },
  'zh-hant': {
    newTab: '新分頁',
    sessionTabs: '工作階段分頁',
    openInEditor: '在編輯器中開啟',
    moreActions: '更多操作',
    showPanel: '顯示側邊欄',
    hidePanel: '隱藏側邊欄',
    addPanel: '新增面板',
    closeTab: (label) => `關閉 ${label}`,
    browser: '瀏覽器',
    allChanges: '全部變更',
  },
  ja: {
    newTab: '新しいタブ',
    sessionTabs: 'セッションタブ',
    openInEditor: 'エディターで開く',
    moreActions: 'その他の操作',
    showPanel: 'サイドバーを表示',
    hidePanel: 'サイドバーを非表示',
    addPanel: 'パネルを追加',
    closeTab: (label) => `${label} を閉じる`,
    browser: 'ブラウザー',
    allChanges: 'すべての変更',
  },
  ko: {
    newTab: '새 탭',
    sessionTabs: '세션 탭',
    openInEditor: '에디터에서 열기',
    moreActions: '더 많은 작업',
    showPanel: '사이드바 표시',
    hidePanel: '사이드바 숨기기',
    addPanel: '패널 추가',
    closeTab: (label) => `${label} 닫기`,
    browser: '브라우저',
    allChanges: '모든 변경 사항',
  },
  es: {
    newTab: 'Nueva pestaña',
    sessionTabs: 'Pestañas de sesión',
    openInEditor: 'Abrir en el editor',
    moreActions: 'Más acciones',
    showPanel: 'Mostrar barra lateral',
    hidePanel: 'Ocultar barra lateral',
    addPanel: 'Añadir panel',
    closeTab: (label) => `Cerrar ${label}`,
    browser: 'Navegador',
    allChanges: 'Todos los cambios',
  },
  fr: {
    newTab: 'Nouvel onglet',
    sessionTabs: 'Onglets de session',
    openInEditor: "Ouvrir dans l'éditeur",
    moreActions: "Plus d'actions",
    showPanel: 'Afficher le panneau latéral',
    hidePanel: 'Masquer le panneau latéral',
    addPanel: 'Ajouter un panneau',
    closeTab: (label) => `Fermer ${label}`,
    browser: 'Navigateur',
    allChanges: 'Toutes les modifications',
  },
  ru: {
    newTab: 'Новая вкладка',
    sessionTabs: 'Вкладки сессий',
    openInEditor: 'Открыть в редакторе',
    moreActions: 'Другие действия',
    showPanel: 'Показать боковую панель',
    hidePanel: 'Скрыть боковую панель',
    addPanel: 'Добавить панель',
    closeTab: (label) => `Закрыть ${label}`,
    browser: 'Браузер',
    allChanges: 'Все изменения',
  },
};

// Shared by the session tabs and the right-panel tabs (`TAB_PILL_*_CLASS`).
const TAB_PILL_ACTIVE_CLASS = 'bg-foreground/[0.08] text-tab-active-foreground';
const TAB_PILL_INACTIVE_CLASS = 'bg-foreground/[0.035] text-tab-inactive-foreground';
const TAB_BAR_ACTION_CLASS =
  'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors';

// ---- Session tab bar ---------------------------------------------------------

export type ReplicaSessionTab = { id: string; title: string; agent: ReplicaAgent };

export function ReplicaSessionTabBar({
  tabs,
  activeTabId,
  rightSlot,
  locale = 'en',
}: {
  tabs: ReplicaSessionTab[];
  activeTabId: string;
  rightSlot?: ReactNode;
  locale?: ReplicaLocale;
}) {
  const copy = SHELL_COPY[locale];
  // A lone tab spans the whole row, so it drops the active fill.
  const solo = tabs.length === 1;
  return (
    <div className="@container/session-page flex h-11 min-w-0 items-center bg-background">
      <div
        className={cn('min-w-0 flex-1 overflow-hidden', tabs.length > 1 && '@container')}
        data-adaptive-tab-strip-viewport=""
      >
        <div
          role="tablist"
          aria-label={copy.sessionTabs}
          className="flex h-11 max-h-full w-full items-center"
          style={{ boxSizing: 'border-box', paddingLeft: 8, paddingRight: 8 }}
        >
          {tabs.map((tab, index) => {
            const active = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                className={cn(
                  'min-w-0 overflow-hidden',
                  active && !solo && '@[366px]:min-w-(--tab-active-min-width)'
                )}
                style={{
                  flex: '1 1 0',
                  marginRight: index === tabs.length - 1 ? 0 : 6,
                  ...(active ? { ['--tab-active-min-width' as string]: '180px' } : null),
                }}
              >
                <div
                  role="tab"
                  aria-selected={active}
                  aria-label={tab.title}
                  className={cn(
                    'group relative flex h-8 w-full min-w-0 cursor-default items-center gap-1.5 overflow-hidden rounded-md border border-transparent px-3 text-[0.9em] transition-colors',
                    solo
                      ? 'text-tab-active-foreground'
                      : active
                        ? TAB_PILL_ACTIVE_CLASS
                        : TAB_PILL_INACTIVE_CLASS
                  )}
                >
                  <span className="inline-flex h-3 w-3 shrink-0 items-center justify-center">
                    <AgentIcon agent={tab.agent} className="h-3 w-3 opacity-60" />
                  </span>
                  <span className="truncate">{tab.title}</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <div className="flex shrink-0 items-center">
        <button
          type="button"
          tabIndex={-1}
          className={TAB_BAR_ACTION_CLASS}
          aria-label={copy.newTab}
        >
          <Plus className="h-4 w-4" />
        </button>
        {rightSlot}
      </div>
    </div>
  );
}

// ---- Toolbar + panel toggle ----------------------------------------------------

/** `session-detail.tsx`'s `sidebarToggleButton`; also the right panel tab bar's end slot. */
export function ReplicaPanelToggle({
  locale,
  panelOpen,
  onToggle,
}: {
  locale: ReplicaLocale;
  panelOpen: boolean;
  onToggle?: () => void;
}) {
  const copy = SHELL_COPY[locale];
  return (
    <Button
      variant="ghost"
      size="icon"
      tabIndex={onToggle ? undefined : -1}
      onClick={onToggle}
      data-interactive={onToggle ? '' : undefined}
      data-demo="toggle-panel"
      aria-label={panelOpen ? copy.hidePanel : copy.showPanel}
      className={cn('h-7 w-7 shrink-0 text-muted-foreground', !panelOpen && 'mr-[9px]')}
    >
      <PanelRight className="h-4 w-4" />
    </Button>
  );
}

/** Right-side controls of the merged top row (`headerVariant="toolbar"`). */
export function ReplicaSessionToolbar({
  locale,
  panelOpen,
  onTogglePanel,
}: {
  locale: ReplicaLocale;
  panelOpen: boolean;
  onTogglePanel?: () => void;
}) {
  const copy = SHELL_COPY[locale];
  return (
    <div className="flex h-full shrink-0 items-center gap-1 pl-1 pr-2">
      <Button
        variant="ghost"
        size="icon"
        tabIndex={-1}
        className="h-7 w-7 shrink-0 text-muted-foreground"
        aria-label={copy.openInEditor}
      >
        <SquareTerminal className="h-4 w-4" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        tabIndex={-1}
        className="h-7 w-7 shrink-0 text-muted-foreground"
        aria-label={copy.moreActions}
      >
        <Ellipsis className="h-4 w-4" />
      </Button>
      {panelOpen ? null : (
        <ReplicaPanelToggle locale={locale} panelOpen={false} onToggle={onTogglePanel} />
      )}
    </div>
  );
}

// ---- Resizable chat / right-panel split ---------------------------------------

const PANEL_MIN_WIDTH_PX = 280;
const CHAT_MIN_WIDTH_PX = 280;
const PANEL_MIN_PERCENT = 10;
const CHAT_MIN_PERCENT = 15;
// react-resizable-panels' fine-pointer hit margin around the handle.
const HANDLE_HIT_MARGIN_PX = 12;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * `DesktopSessionDetailLayout` without react-resizable-panels. A drag starts on
 * a primary `pointerdown` within the handle's hit margin and follows
 * `pointermove`/`pointerup` on `window`. Sizes are percentages of the group,
 * like the library's, and the layout is not persisted.
 */
export function ReplicaSessionLayout({
  topBar,
  chat,
  panel,
  panelOpen,
  defaultPanelPercent = 25,
}: {
  topBar: ReactNode;
  chat: ReactNode;
  /** Right-panel content (tab bar + body); wrapped in the bordered panel column here. */
  panel: ReactNode;
  panelOpen: boolean;
  defaultPanelPercent?: number;
}) {
  const groupRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const [panelPercent, setPanelPercent] = useState(defaultPanelPercent);
  const percentRef = useRef(panelPercent);
  percentRef.current = panelPercent;
  const openRef = useRef(panelOpen);
  openRef.current = panelOpen;
  const [handleState, setHandleState] = useState<'inactive' | 'hover' | 'drag'>('inactive');

  useEffect(() => {
    const handle = handleRef.current;
    const group = groupRef.current;
    if (!handle || !group) return undefined;
    let drag: { startX: number; startPercent: number; groupWidth: number } | null = null;

    const isOverHandle = (event: PointerEvent) => {
      const rect = handle.getBoundingClientRect();
      return (
        event.clientX >= rect.left - HANDLE_HIT_MARGIN_PX &&
        event.clientX <= rect.right + HANDLE_HIT_MARGIN_PX &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      );
    };
    // Hover is only resolved while the pointer is over the split, so the
    // page-wide listener costs no layout read elsewhere on the landing.
    const syncHover = (event: PointerEvent) => {
      const inside = event.target instanceof Node && group.contains(event.target);
      const next = inside && openRef.current && isOverHandle(event) ? 'hover' : 'inactive';
      setHandleState((current) => (current === next ? current : next));
    };
    const onHandleDown = (event: PointerEvent) => {
      if (!openRef.current || !event.isPrimary || (event.buttons & 1) === 0) return;
      if (!isOverHandle(event)) return;
      event.preventDefault();
      event.stopPropagation();
      // Screen-space width: the landing stage is CSS-scaled, and clientX deltas
      // are in the same scaled space.
      drag = {
        startX: event.clientX,
        startPercent: percentRef.current,
        groupWidth: group.getBoundingClientRect().width || 1,
      };
      setHandleState('drag');
    };
    const onMove = (event: PointerEvent) => {
      if (!drag) {
        syncHover(event);
        return;
      }
      // Pixel minimums are layout px, so they convert against the unscaled width.
      const layoutWidth = group.offsetWidth || 1;
      const min = Math.max(PANEL_MIN_PERCENT, (PANEL_MIN_WIDTH_PX / layoutWidth) * 100);
      const max = 100 - Math.max(CHAT_MIN_PERCENT, (CHAT_MIN_WIDTH_PX / layoutWidth) * 100);
      const delta = ((event.clientX - drag.startX) / drag.groupWidth) * 100;
      const next = clamp(drag.startPercent - delta, min, Math.max(min, max));
      percentRef.current = next;
      setPanelPercent(next);
    };
    const onUp = (event: PointerEvent) => {
      drag = null;
      syncHover(event);
    };
    const onDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !group.contains(event.target)) return;
      onHandleDown(event);
      if (!drag) syncHover(event);
    };

    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, []);

  useEffect(() => {
    if (!panelOpen) setHandleState('inactive');
  }, [panelOpen]);

  const isDragging = handleState === 'drag';
  const size = panelOpen ? panelPercent : 0;

  return (
    <div className="relative h-full w-full">
      <div
        ref={groupRef}
        data-slot="resizable-panel-group"
        data-panel-group-direction="horizontal"
        className={cn(
          'flex h-full w-full',
          handleState !== 'inactive' && 'cursor-col-resize select-none'
        )}
      >
        <div
          data-slot="resizable-panel"
          className="min-w-[280px] overflow-hidden"
          style={{ flex: `${100 - size} 1 0px` }}
        >
          <div className="group/close-scope flex h-full flex-col bg-background">
            {topBar}
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="min-h-0 flex-1 overflow-hidden">{chat}</div>
            </div>
          </div>
        </div>

        <div
          ref={handleRef}
          data-slot="resizable-handle"
          data-panel-group-direction="horizontal"
          data-resize-handle-state={handleState}
          aria-hidden="true"
          className={cn(
            'relative flex w-px items-center justify-center bg-transparent transition-opacity',
            'after:absolute after:inset-y-0 after:left-0 after:w-[2px] after:translate-x-0',
            'after:transition-colors after:duration-150',
            'data-[resize-handle-state=hover]:after:bg-sidebar-ring/50',
            'data-[resize-handle-state=hover]:after:delay-150',
            'data-[resize-handle-state=drag]:after:bg-sidebar-ring/70',
            panelOpen ? 'opacity-100' : 'pointer-events-none opacity-0'
          )}
          style={{ transitionDuration: '220ms' }}
        />

        <div
          data-slot="resizable-panel"
          className={cn(
            'overflow-hidden bg-background motion-reduce:transition-none',
            !isDragging && 'transition-[flex-grow,min-width]'
          )}
          style={{
            flex: `${size} 1 0px`,
            minWidth: panelOpen ? PANEL_MIN_WIDTH_PX : 0,
            transitionDuration: isDragging ? '0ms' : '220ms',
            transitionTimingFunction: 'cubic-bezier(0.32, 0.72, 0, 1)',
          }}
        >
          <div
            aria-hidden={!panelOpen}
            className={cn(
              'h-full transition-transform duration-[220ms] ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none',
              !panelOpen && 'pointer-events-none invisible translate-x-full'
            )}
          >
            <div className="group/close-scope flex h-full min-w-0 flex-col overflow-hidden border-l border-border/70 bg-background">
              {panel}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---- Right-panel tab strip -----------------------------------------------------

export type ReplicaSidePanelTab = {
  id: string;
  label: string;
  kind: 'files' | 'changes' | 'pr' | 'browser' | 'diff';
  closeable?: boolean;
  /** The host renders a body for this tab, so it may be clicked. */
  selectable?: boolean;
};

function SidePanelTabIcon({ kind }: { kind: ReplicaSidePanelTab['kind'] }) {
  switch (kind) {
    case 'files':
      return <Files className="h-3.5 w-3.5 opacity-70" />;
    case 'changes':
    case 'diff':
      return <FileDiff className="h-3.5 w-3.5 opacity-70" />;
    case 'pr':
      return <GitPullRequest className="h-3.5 w-3.5 opacity-70" />;
    case 'browser':
      return <MonitorPlay className="h-3.5 w-3.5 opacity-70" />;
    default:
      return null;
  }
}

export function ReplicaSidePanelTabBar({
  tabs,
  activeTabId,
  endSlot,
  locale,
  onSelectTab,
  onCloseTab,
}: {
  tabs: ReplicaSidePanelTab[];
  activeTabId: string | null;
  endSlot?: ReactNode;
  locale: ReplicaLocale;
  /** Tabs flagged `selectable` switch the panel body when clicked. */
  onSelectTab?: (id: string) => void;
  onCloseTab?: (id: string) => void;
}) {
  const copy = SHELL_COPY[locale];
  return (
    <div className="@container/side-tabs flex h-11 min-w-0 items-center gap-1 border-b border-border/50 bg-background px-2">
      <div className="min-w-0 flex-1 overflow-hidden">
        <div role="tablist" className="flex h-10 w-max min-w-full items-center gap-1.5">
          {tabs.map((tab) => {
            const active = tab.id === activeTabId;
            const selectable = Boolean(onSelectTab && tab.selectable && !active);
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={active}
                tabIndex={selectable ? 0 : undefined}
                data-interactive={selectable ? '' : undefined}
                onClick={selectable ? () => onSelectTab?.(tab.id) : undefined}
                onKeyDown={
                  selectable
                    ? (event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onSelectTab?.(tab.id);
                        }
                      }
                    : undefined
                }
                className={cn(
                  'group relative flex h-7 max-w-[180px] shrink-0 items-center gap-1.5 rounded-md text-[0.9em] transition-colors @max-[420px]/side-tabs:max-w-[175px]',
                  selectable ? 'cursor-pointer hover:bg-foreground/[0.06]' : 'cursor-default',
                  tab.closeable ? 'px-3' : 'px-2',
                  active ? TAB_PILL_ACTIVE_CLASS : TAB_PILL_INACTIVE_CLASS
                )}
              >
                <span className="shrink-0">
                  <SidePanelTabIcon kind={tab.kind} />
                </span>
                <span
                  className={cn('truncate', tab.closeable && tab.kind === 'diff' && 'font-mono')}
                >
                  {tab.label}
                </span>
                {tab.closeable ? (
                  <button
                    type="button"
                    tabIndex={onCloseTab ? undefined : -1}
                    data-interactive={onCloseTab ? '' : undefined}
                    onClick={
                      onCloseTab
                        ? (event) => {
                            event.stopPropagation();
                            onCloseTab(tab.id);
                          }
                        : undefined
                    }
                    aria-label={copy.closeTab(tab.label)}
                    className={cn(
                      'ml-auto shrink-0 rounded-sm p-0.5 transition-[opacity,background-color,color]',
                      active ? 'opacity-100' : 'opacity-0'
                    )}
                  >
                    <X className="h-3 w-3" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
      {/* The landing keeps every core panel pinned open, so "+" has nothing to add. */}
      <button
        type="button"
        disabled
        aria-label={copy.addPanel}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors disabled:cursor-default disabled:opacity-35"
      >
        <Plus className="h-4 w-4" />
      </button>
      {endSlot ? <div className="flex shrink-0 items-center">{endSlot}</div> : null}
    </div>
  );
}

// ---- Composer info bar --------------------------------------------------------

export type ReplicaInfoBarAction = { id: string; label: string };

const CHIP_BUTTON_CLASS =
  'flex h-6 shrink-0 select-none items-center gap-1 rounded-md px-1 text-xs transition-colors';

function InfoBarActions({
  actions,
  moreActionsLabel,
}: {
  actions: ReplicaInfoBarAction[];
  moreActionsLabel: string;
}) {
  const [primary, ...overflow] = actions;
  if (!primary) return null;
  return (
    <div className="flex shrink-0 items-center overflow-hidden rounded-md border border-foreground/[0.08] bg-foreground/[0.03] dark:border-transparent dark:bg-muted-foreground/[0.08]">
      <button
        type="button"
        tabIndex={-1}
        title={primary.label}
        className="flex shrink-0 select-none items-center px-1.5 py-0.5 text-xs font-medium text-muted-foreground outline-none transition-colors dark:text-muted-foreground/80"
      >
        <span className="truncate">{primary.label}</span>
      </button>
      {overflow.length > 0 ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label={moreActionsLabel}
          title={moreActionsLabel}
          className="relative flex w-5 shrink-0 items-center justify-center self-stretch text-muted-foreground/75 outline-none transition-colors before:absolute before:left-0 before:h-3 before:w-px before:bg-foreground/10 dark:before:bg-muted-foreground/15"
        >
          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export type ReplicaSessionInfoBarProps = {
  projectName: string | null;
  /** `chat` sessions carry no project identity; `local` + `worktree` shows the worktree glyph. */
  projectKind: 'github' | 'local' | 'chat';
  branch: string | null;
  worktree: boolean;
  pr: { number: number; status: ReplicaPrStatus } | null;
  diffStat: { add: number; del: number } | null;
  actions: ReplicaInfoBarAction[];
  /** Emerald Browser chip (a dev server reported a preview candidate). */
  showBrowserAction: boolean;
  locale: ReplicaLocale;
  /** `mobile` = `MobileSessionView`'s bar: lifted over the drawer's edge-back strip, no PR/diff controls. */
  variant: 'desktop' | 'mobile';
  onOpenBrowser?: () => void;
  /** The ±diff summary opens the Changes panel. */
  onOpenChanges?: () => void;
};

/**
 * `SessionInfoBar` with only the context item staged (the landing never has a
 * status/goal/schedule item): `[Browser?] │ [PR|location] project · branch ±diff [actions]`.
 */
export function ReplicaSessionInfoBar({
  projectName,
  projectKind,
  branch,
  worktree,
  pr,
  diffStat,
  actions,
  showBrowserAction,
  locale,
  variant,
  onOpenBrowser,
  onOpenChanges,
}: ReplicaSessionInfoBarProps) {
  const copy = SHELL_COPY[locale];
  const isDesktop = variant === 'desktop';
  const project = projectKind === 'chat' ? null : projectName;
  // Mobile drops the branch (`MobileSessionView` passes `branch={null}`).
  const trimmedBranch = isDesktop ? branch?.trim() || '' : '';
  const hasDiff = diffStat != null && diffStat.add + diffStat.del > 0;
  const hasContext = !!pr || !!project || !!trimmedBranch || hasDiff || actions.length > 0;

  // No items and no standalone action: the bar hides and keeps a 4px gap.
  if (!hasContext && !showBrowserAction) {
    return <div aria-hidden="true" className="h-1 w-full shrink-0" />;
  }

  const locationGlyph =
    projectKind === 'local' && worktree ? (
      <span className="flex h-6 shrink-0 select-none items-center px-1 text-muted-foreground">
        <WorktreeIcon className="h-3.5 w-3.5 shrink-0" />
      </span>
    ) : null;

  const prFace = pr ? (
    <>
      <ReplicaPrIcon status={pr.status} />
      <span className="hidden shrink-0 tabular-nums @[420px]:inline">#{pr.number}</span>
    </>
  ) : null;
  const prControl = pr ? (
    isDesktop ? (
      <button
        type="button"
        tabIndex={-1}
        className={cn(
          'flex h-6 shrink-0 select-none items-center gap-1 rounded-md px-1 text-xs font-semibold transition-colors',
          REPLICA_PR_STATUS_TEXT[pr.status]
        )}
      >
        {prFace}
      </button>
    ) : (
      <span
        className={cn(
          'flex h-6 shrink-0 items-center gap-1 px-1 font-semibold',
          REPLICA_PR_STATUS_TEXT[pr.status]
        )}
      >
        {prFace}
      </span>
    )
  ) : null;

  const iconBadge = prControl ?? locationGlyph ?? (
    <span className="flex h-6 shrink-0 select-none items-center gap-1 px-1 text-xs text-muted-foreground">
      <GitBranch className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    </span>
  );

  const summary = (
    <span className="flex min-w-0 items-center gap-2 font-normal">
      {project ? (
        <span className="min-w-0 shrink-[2] truncate text-muted-foreground">{project}</span>
      ) : null}
      {trimmedBranch ? (
        <button
          type="button"
          tabIndex={-1}
          className="-mx-1 flex h-6 min-w-0 shrink items-center rounded-md px-1 text-foreground/85 transition-colors"
        >
          <span className="truncate">{trimmedBranch}</span>
        </button>
      ) : null}
      {hasDiff ? (
        <button
          type="button"
          tabIndex={onOpenChanges ? undefined : -1}
          disabled={!isDesktop}
          onClick={onOpenChanges}
          data-interactive={onOpenChanges ? '' : undefined}
          aria-label={copy.allChanges}
          className="-mx-1 flex h-6 shrink-0 items-center gap-1 rounded-md px-1 tabular-nums transition-colors hover:bg-foreground/[0.06] disabled:pointer-events-none"
        >
          <span className="text-code-added">+{diffStat.add}</span>
          <span className="text-code-removed">−{diffStat.del}</span>
        </button>
      ) : null}
    </span>
  );

  return (
    <div className={cn('w-full shrink-0 bg-background pb-2', !isDesktop && 'relative z-40')}>
      <div className="mx-auto w-full max-w-[46rem] px-[14px] sm:px-[18px]">
        <div className="@container flex h-8 w-full min-w-0 select-none items-center gap-1.5 rounded-lg border-[0.5px] border-foreground/[0.10] bg-[hsl(var(--composer))] px-2.5 text-xs shadow-[0_0.5px_1px_1px_rgba(0,0,0,0.04)] dark:border-input-border/45 dark:bg-input/70 dark:shadow-none">
          {showBrowserAction ? (
            <button
              type="button"
              tabIndex={onOpenBrowser ? undefined : -1}
              onClick={onOpenBrowser}
              data-interactive={onOpenBrowser ? '' : undefined}
              aria-label={copy.browser}
              title={copy.browser}
              className={cn(
                CHIP_BUTTON_CLASS,
                'text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400'
              )}
            >
              <MonitorPlay className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </button>
          ) : null}
          {hasContext && showBrowserAction ? (
            <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-muted-foreground/25" />
          ) : null}
          {hasContext ? (
            <div className="flex min-w-0 flex-1 items-center">
              <div className="flex min-w-0 flex-1 items-center gap-1">
                {iconBadge}
                {pr ? locationGlyph : null}
                <span className="flex h-6 min-w-0 flex-1 items-center gap-1 rounded-md px-1 text-xs text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate text-left">{summary}</span>
                </span>
                {actions.length ? (
                  <InfoBarActions actions={actions} moreActionsLabel={copy.moreActions} />
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
