import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import type { SessionId } from '@lody/shared';
import {
  clearCommandPaletteReturnFocus,
  commands,
  getCommandPaletteReturnFocus,
  useCommandPaletteState,
  useCommands,
  type Command,
  type CommandCategory,
} from '@/lib/commands';
import {
  conversationSearchJumpTargetAtom,
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
} from '@/atoms';
import { useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { useVisibleLocalProjects } from '@/hooks/use-visible-local-projects';
import { useStableNow } from '@/hooks/use-stable-now';
import type { SessionListEntry } from '@/lib/session-visibility';
import type { VisibleLocalProjectEntry } from '@/lib/visible-local-project-index';
import type { ConversationSearchStatus } from '@/lib/conversation-search-native';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import {
  CommandPaletteView,
  type ConversationSearchDisplayGroup,
  type ConversationSearchViewProps,
  type PaletteResult,
} from './command-palette-view';
import { COMMAND_ICONS } from './command-icons';
import {
  getSessionPaletteSubtitle,
  resolveSessionProjectLabel,
} from './command-palette-session-result';
import { fuzzyMatch } from './fuzzy-match';
import { useConversationSearch, type FlatConversationSearchHit } from './use-conversation-search';

// Default ordering for the no-query view: surface high-frequency session, navigation,
// workspace, and view actions right below Recent chats.
const CATEGORY_ORDER: CommandCategory[] = [
  'Session',
  'Navigation',
  'Workspace',
  'View',
  'Editor',
  'Help',
  'Other',
];

// Within each category, lift flagship everyday actions above alphabetical order.
const DEFAULT_COMMAND_PRIORITY: Partial<Record<string, number>> = {
  'session.new': 10,
  'session.searchCurrent': 20,
  'session.renameCurrent': 30,
  'session.toggleCurrentPinned': 40,
  'session.newTabOrTerminal': 50,
  'session.togglePlan': 60,
  'session.copyCurrentBranch': 70,
  'session.copyUrl': 80,
  'session.archiveCurrent': 90,
  'today.open': 10,
  'nav.back': 20,
  'nav.forward': 30,
  'session.nextTab': 40,
  'session.previousTab': 50,
  'session.previousVisible': 60,
  'session.nextVisible': 70,
  'schedules.open': 10,
  'schedules.new': 20,
  'workspace.openSettings': 30,
  'schedules.pause': 40,
  'sidebar.toggle': 10,
  'session.toggleExplorerSidebar': 20,
  'session.toggleTerminal': 30,
  'layout.toggleZenMode': 40,
  'app.cycleTheme': 50,
  'session.focusInput': 10,
  'session.openSlashHub': 20,
  'session.saveCurrentFile': 30,
};

const MAX_DEFAULT_RECENT_SESSIONS = 4;
const MAX_SESSION_RESULTS = 8;

function sessionActivityMs(session: SessionListEntry): number {
  const raw = session.lastMessageAt ?? session.createdAt;
  if (raw == null) return 0;
  const ms = typeof raw === 'number' ? raw : new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function commandPriority(id: string): number {
  return DEFAULT_COMMAND_PRIORITY[id] ?? 1000;
}

export function buildCommandPaletteResults({
  query,
  commands: availableCommands,
  sessions,
  localProjects,
  recentSessionsHeading,
  resolveLabel,
  toCommandResult,
  toSessionResult,
  skipAvailabilityCheck = false,
}: {
  query: string;
  commands: readonly Command[];
  sessions: readonly SessionListEntry[];
  localProjects: Map<string, VisibleLocalProjectEntry>;
  recentSessionsHeading: string;
  resolveLabel: (cmd: Command) => string;
  toCommandResult: (cmd: Command, grouped?: boolean) => PaletteResult;
  toSessionResult: (session: SessionListEntry, group?: string) => PaletteResult;
  /** True when the caller already snapshotted `isCommandAvailable` at palette open time. */
  skipAvailabilityCheck?: boolean;
}): PaletteResult[] {
  const trimmedQuery = query.trim();
  const visibleCommands = availableCommands.filter(
    (cmd) =>
      !cmd.hidden &&
      cmd.paletteVisibility !== 'never' &&
      (skipAvailabilityCheck || isCommandAvailable(cmd))
  );

  if (trimmedQuery.length === 0) {
    const recentSessionResults = sessions
      .filter((session) => !session.parentSessionId)
      .sort((a, b) => sessionActivityMs(b) - sessionActivityMs(a))
      .slice(0, MAX_DEFAULT_RECENT_SESSIONS)
      .map((session) => toSessionResult(session, recentSessionsHeading));

    const rankCategory = (c?: CommandCategory) => {
      const i = CATEGORY_ORDER.indexOf(c ?? 'Other');
      return i === -1 ? CATEGORY_ORDER.length : i;
    };
    const defaultCommands = visibleCommands
      .filter((cmd) => cmd.paletteVisibility !== 'searchOnly')
      .sort(
        (a, b) =>
          rankCategory(a.category) - rankCategory(b.category) ||
          commandPriority(a.id) - commandPriority(b.id) ||
          resolveLabel(a).localeCompare(resolveLabel(b))
      )
      .map((cmd) => toCommandResult(cmd, true));

    return [...recentSessionResults, ...defaultCommands];
  }

  const scored: Array<{ result: PaletteResult; score: number }> = [];
  for (const cmd of visibleCommands) {
    const score = fuzzyMatch(trimmedQuery, `${resolveLabel(cmd)} ${cmd.id}`);
    if (score !== null) scored.push({ result: toCommandResult(cmd), score });
  }

  const sessionScored: Array<{ result: PaletteResult; score: number }> = [];
  for (const session of sessions) {
    let best: number | null = null;
    // Match the displayed project/repo label too (covers local project names, not
    // just `repoFullName`), so a session is findable by what the row shows.
    const projectLabel = resolveSessionProjectLabel(session, localProjects) ?? '';
    for (const text of [session.title ?? '', projectLabel, session.branchName ?? '']) {
      if (!text) continue;
      const score = fuzzyMatch(trimmedQuery, text);
      if (score !== null && (best === null || score > best)) best = score;
    }
    if (best !== null) sessionScored.push({ result: toSessionResult(session), score: best });
  }
  sessionScored.sort((a, b) => b.score - a.score);

  return [...scored, ...sessionScored.slice(0, MAX_SESSION_RESULTS)]
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.result);
}

export function formatSearchCoverage(
  t: TFunction,
  language: string,
  status: Pick<
    ConversationSearchStatus,
    'indexedSessions' | 'totalReadableSessions' | 'coveredSince'
  >
) {
  const counts = { indexed: status.indexedSessions, total: status.totalReadableSessions };
  if (status.coveredSince == null) {
    return t('commands.palette.conversationSearch.coverage', {
      ...counts,
      defaultValue: '{{indexed}} of {{total}} sessions indexed',
    });
  }
  const since = new Intl.DateTimeFormat(toIntlLocaleOrEn(language), {
    month: 'short',
    day: 'numeric',
  }).format(status.coveredSince);
  return t('commands.palette.conversationSearch.coverageSince', {
    ...counts,
    since,
    defaultValue: '{{indexed}} of {{total}} sessions indexed · since {{since}}',
  });
}

export function CommandPalette() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const setJumpTarget = useSetAtom(conversationSearchJumpTargetAtom);
  const [open, setOpen] = useCommandPaletteState();
  const [query, setQuery] = useState('');
  const pendingRunFrameRef = useRef<number | null>(null);
  const all = useCommands();
  const { sessions } = useVisibleSessionMetas();
  const { projects: localProjects } = useVisibleLocalProjects({ syncMachineFlock: false });
  // Stable clock for the compact last-activity labels (updates ~once a minute).
  const now = useStableNow();

  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;

  // Reset search input on any close path (Esc, backdrop click, or ⌘K toggle-close).
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  useEffect(
    () => () => {
      if (pendingRunFrameRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingRunFrameRef.current);
        pendingRunFrameRef.current = null;
      }
    },
    []
  );

  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      if (!next) setQuery('');
    },
    [setOpen]
  );

  const runCommand = useCallback(
    (id: string) => {
      if (id === 'nav.back' || id === 'nav.forward') {
        // Navigation checks the visible overlay after the palette gives up focus.
        flushSync(() => handleOpenChange(false));
      } else {
        handleOpenChange(false);
      }
      if (pendingRunFrameRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingRunFrameRef.current);
        pendingRunFrameRef.current = null;
      }
      const cmd = commands.get(id);
      if (!cmd) return;
      // Commands whose `when()` gates on `!isPopupOpen()` (e.g. session slot jumps) cannot
      // pass while the palette dialog is still in the DOM; defer them one frame instead of
      // retrying commands whose `run()` threw synchronously.
      if (cmd.when && !isCommandAvailable(cmd)) {
        if (typeof requestAnimationFrame === 'function') {
          pendingRunFrameRef.current = requestAnimationFrame(() => {
            pendingRunFrameRef.current = null;
            commands.execute(id);
          });
        }
        return;
      }
      commands.execute(id);
    },
    [handleOpenChange]
  );

  const openSession = useCallback(
    (sessionId: SessionId) => {
      if (!workspaceSlug) return;
      setJumpTarget(null);
      handleOpenChange(false);
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId },
      });
    },
    [handleOpenChange, router, setJumpTarget, workspaceSlug]
  );

  // Clicking a content hit opens that Session at the matched message while
  // keeping the search panel open so the user can step across matches.
  const handleNavigateContentHit = useCallback(
    (hit: FlatConversationSearchHit) => {
      if (!workspaceSlug) return;
      setJumpTarget({
        sessionId: hit.sessionId,
        messageId: hit.messageId,
        query: trimmedQuery,
        nonce: Date.now(),
      });
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: hit.sessionId },
      });
    },
    [router, setJumpTarget, trimmedQuery, workspaceSlug]
  );

  const contentSearch = useConversationSearch({
    open,
    workspaceId,
    query,
    onNavigateHit: handleNavigateContentHit,
  });

  const sessionsById = useMemo(
    () => new Map(sessions.map((session) => [session.id, session])),
    [sessions]
  );

  const resolveLabel = useCallback(
    (cmd: Command) => (cmd.titleKey ? t(cmd.titleKey, { defaultValue: cmd.title }) : cmd.title),
    [t]
  );

  const toCommandResult = useCallback(
    (cmd: Command, grouped = false): PaletteResult => ({
      kind: 'command',
      key: `command:${cmd.id}`,
      title: resolveLabel(cmd),
      subtitle: null,
      shortcut: commands.getKeybindingsFor(cmd.id)[0] ?? null,
      icon: COMMAND_ICONS[cmd.id],
      group: grouped
        ? t(`settings.keyboardShortcuts.category.${cmd.category ?? 'Other'}`, {
            defaultValue: cmd.category ?? 'Other',
          })
        : undefined,
      run: () => runCommand(cmd.id),
    }),
    [resolveLabel, runCommand, t]
  );

  const toSessionResult = useCallback(
    (session: SessionListEntry, group?: string): PaletteResult => {
      const lastActivityValue = session.lastMessageAt ?? session.createdAt ?? null;
      return {
        kind: 'session',
        key: `session:${session.id}`,
        title: session.title?.trim() || t('sessions.untitled', 'Untitled session'),
        subtitle: getSessionPaletteSubtitle(session, localProjects),
        shortcut: null,
        trailing:
          lastActivityValue != null ? formatCompactRelativeTime(lastActivityValue, now) : null,
        group,
        run: () => openSession(session.id),
      };
    },
    [localProjects, now, openSession, t]
  );

  // Snapshot availability once when the palette opens (before Dialog mounts into the DOM
  // and makes `isPopupOpen()` return true), so `searchOnly` slot jumps and session nav
  // commands stay findable even if unrelated commands register/unregister while open.
  const openSnapshotIdsRef = useRef<Set<string> | null>(null);
  const wasOpenForSnapshotRef = useRef(false);
  if (open && !wasOpenForSnapshotRef.current) {
    openSnapshotIdsRef.current = new Set(all.filter(isCommandAvailable).map((cmd) => cmd.id));
  } else if (!open && wasOpenForSnapshotRef.current) {
    openSnapshotIdsRef.current = null;
  }
  wasOpenForSnapshotRef.current = open;

  const availableCommands = useMemo(() => {
    if (!open) return [];
    const snapshotIds = openSnapshotIdsRef.current;
    return all.filter((cmd) => snapshotIds?.has(cmd.id) || isCommandAvailable(cmd));
  }, [all, open]);

  const results = useMemo<PaletteResult[]>(() => {
    if (!open) return [];
    return buildCommandPaletteResults({
      query: trimmedQuery,
      commands: availableCommands,
      sessions,
      localProjects,
      recentSessionsHeading: t('commands.palette.recentSessions', {
        defaultValue: 'Recent chats',
      }),
      resolveLabel,
      toCommandResult,
      toSessionResult,
      skipAvailabilityCheck: true,
    });
  }, [
    availableCommands,
    localProjects,
    open,
    resolveLabel,
    sessions,
    t,
    toCommandResult,
    toSessionResult,
    trimmedQuery,
  ]);

  const contentGroups = useMemo<ConversationSearchDisplayGroup[]>(
    () =>
      contentSearch.groups.map((group) => {
        const meta = sessionsById.get(group.sessionId as SessionId);
        return {
          sessionId: group.sessionId,
          title: meta?.title?.trim() || t('sessions.untitled', 'Untitled session'),
          latestHitTimeLabel:
            group.latestHitTime > 0 ? formatCompactRelativeTime(group.latestHitTime, now) : null,
          hitCount: group.hitCount,
          hitCountCapped: group.hitCountCapped,
          hits: group.hits,
        };
      }),
    [contentSearch.groups, now, sessionsById, t]
  );

  const conversationSearchView = useMemo<ConversationSearchViewProps | undefined>(() => {
    if (!contentSearch.available) return undefined;
    return {
      enabled: contentSearch.enabled,
      isSearching,
      order: contentSearch.order,
      onOrderChange: contentSearch.setOrder,
      status: contentSearch.status,
      loading: contentSearch.loading,
      loadingMore: contentSearch.loadingMore,
      hasMore: contentSearch.hasMore,
      onLoadMore: contentSearch.loadMore,
      groups: contentGroups,
      activeHit: contentSearch.activeHit,
      activeHitPosition:
        contentSearch.flatHits.length > 0
          ? {
              current: contentSearch.activeHitIndex + 1,
              total: contentSearch.flatHits.length,
            }
          : null,
      onSelectHit: contentSearch.selectHit,
      onStepPrev: contentSearch.stepPrev,
      onStepNext: contentSearch.stepNext,
      labels: {
        sectionHeading: t('commands.palette.conversationSearch.sectionHeading', {
          defaultValue: 'Messages',
        }),
        orderRecent: t('commands.palette.conversationSearch.orderRecent', {
          defaultValue: 'Recent',
        }),
        orderRelevant: t('commands.palette.conversationSearch.orderRelevant', {
          defaultValue: 'Most relevant',
        }),
        sourceUser: t('commands.palette.conversationSearch.sourceUser', {
          defaultValue: 'User',
        }),
        sourceAssistant: t('commands.palette.conversationSearch.sourceAssistant', {
          defaultValue: 'AI',
        }),
        sourcePlan: t('commands.palette.conversationSearch.sourcePlan', {
          defaultValue: 'Plan',
        }),
        matchCount: (count, capped) =>
          capped
            ? t('commands.palette.conversationSearch.matchCountCapped', {
                count,
                defaultValue: '{{count}}+ matches',
              })
            : t('commands.palette.conversationSearch.matchCount', {
                count,
                defaultValue: '{{count}} matches',
              }),
        previousMatch: t('commands.palette.conversationSearch.previousMatch', {
          defaultValue: 'Previous match',
        }),
        nextMatch: t('commands.palette.conversationSearch.nextMatch', {
          defaultValue: 'Next match',
        }),
        searching: t('commands.palette.conversationSearch.searching', {
          defaultValue: 'Searching...',
        }),
        loadMore: t('commands.palette.conversationSearch.loadMore', {
          defaultValue: 'Load more results',
        }),
        coverage: (status) => formatSearchCoverage(t, i18n.language, status),
        indexingNewContent: t('commands.palette.conversationSearch.indexingNewContent', {
          defaultValue: 'Indexing new content...',
        }),
        unsyncedSessions: (count) =>
          t('commands.palette.conversationSearch.unsyncedSessions', {
            count,
            defaultValue: '{{count}} not yet synced to this device',
          }),
      },
    };
  }, [contentGroups, contentSearch, i18n.language, isSearching, t]);

  const labels = useMemo(
    () => ({
      placeholder: t('commands.palette.placeholder', {
        defaultValue: 'Search commands and chats...',
      }),
      empty: t('commands.palette.empty', { defaultValue: 'No results found.' }),
      emptyTitle: t('commands.palette.emptyTitle', { defaultValue: 'No matching results' }),
      emptyForQuery: (searchQuery: string) =>
        t('commands.palette.emptyForQuery', {
          query: searchQuery,
          defaultValue: 'No commands or chats match “{{query}}”.',
        }),
      clearSearch: t('commands.palette.clearSearch', { defaultValue: 'Clear search' }),
      navigate: t('commands.palette.hintNavigate', { defaultValue: 'Navigate' }),
      select: t('commands.palette.hintSelect', { defaultValue: 'Select' }),
      close: t('commands.palette.hintClose', { defaultValue: 'Close' }),
    }),
    [t]
  );

  return (
    <CommandPaletteView
      open={open}
      onOpenChange={handleOpenChange}
      query={query}
      onQueryChange={setQuery}
      results={results}
      labels={labels}
      conversationSearch={conversationSearchView}
      getReturnFocusElement={getCommandPaletteReturnFocus}
      onReturnFocusHandled={clearCommandPaletteReturnFocus}
    />
  );
}

/**
 * Whether a command is actionable right now. Commands with no `when` are always available;
 * otherwise the predicate decides. A throwing predicate is treated as unavailable rather than
 * crashing the palette (matches the registry's defensive dispatch).
 */
function isCommandAvailable(cmd: Command): boolean {
  if (!cmd.when) return true;
  try {
    return cmd.when();
  } catch {
    return false;
  }
}
