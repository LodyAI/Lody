import type { MachineId, SessionId, SessionMeta } from '@lody/shared';
import type { NavGroupRow, NavSessionRow, NavSliceState } from '@/hooks/use-navigation-view';
import { buildArchivedSessionTree } from './archived-session-tree';

export const ARCHIVE_LIST_VIRTUALIZE_THRESHOLD = 50;
export const ARCHIVE_HEADER_ROW_ESTIMATE_PX = 36;
export const ARCHIVE_LOCAL_HEADER_ROW_ESTIMATE_PX = 40;
export const ARCHIVE_DESKTOP_SESSION_ROW_ESTIMATE_PX = 36;
export const ARCHIVE_MOBILE_SESSION_ROW_ESTIMATE_PX = 56;
export const ARCHIVE_GROUP_GAP_PX = 16;
export const ARCHIVE_LIST_OVERSCAN = 12;

export type ArchiveListGroupInput = {
  key: string;
  kind: 'repo' | 'chat' | 'local';
  collapsed: boolean;
  sessions: readonly SessionMeta[];
};

export type ArchiveVirtualRow =
  | {
      kind: 'header';
      key: string;
      groupKey: string;
      isFirst: boolean;
      isLastInGroup: boolean;
      local: boolean;
    }
  | {
      kind: 'session';
      key: string;
      groupKey: string;
      sessionId: SessionId;
      depth: 0 | 1;
      isLastInGroup: boolean;
    };

/**
 * Whether the flattened visible row list is long enough to virtualize.
 *
 * This is the SINGLE virtualization gate for the archive page. It counts
 * VISIBLE rows (headers plus sessions in expanded groups). Counting every
 * archived session including collapsed groups would swap renderers when the
 * user folds a large project, which is the same thrash the file tree already
 * rejected.
 */
export function shouldVirtualizeVisibleArchiveRows(
  rowCount: number,
  threshold = ARCHIVE_LIST_VIRTUALIZE_THRESHOLD
): boolean {
  return rowCount > threshold;
}

export function flattenVisibleArchiveRows(
  groups: readonly ArchiveListGroupInput[],
  options: { hideGroupHeader: boolean }
): ArchiveVirtualRow[] {
  const rows: ArchiveVirtualRow[] = [];
  let isFirstHeader = true;

  for (const group of groups) {
    const showHeader = !options.hideGroupHeader;
    const showSessions = options.hideGroupHeader || !group.collapsed;
    if (showHeader) {
      rows.push({
        kind: 'header',
        key: `header:${group.key}`,
        groupKey: group.key,
        isFirst: isFirstHeader,
        isLastInGroup: !showSessions,
        local: group.kind === 'local',
      });
      isFirstHeader = false;
    }
    if (!showSessions) continue;

    const tree = buildArchivedSessionTree(group.sessions);
    tree.forEach((node, index) => {
      rows.push({
        kind: 'session',
        key: `session:${node.item.id}`,
        groupKey: group.key,
        sessionId: node.item.id,
        depth: node.depth,
        isLastInGroup: index === tree.length - 1,
      });
    });
  }

  return rows;
}

export function archiveRowDataId(row: ArchiveVirtualRow): string {
  return row.kind === 'header'
    ? `archive-group:${row.groupKey}`
    : `archive-session:${row.sessionId}`;
}

export function estimateArchiveRowSize(
  row: ArchiveVirtualRow | undefined,
  options: { isMobile: boolean }
): number {
  if (!row) return ARCHIVE_DESKTOP_SESSION_ROW_ESTIMATE_PX;
  if (row.kind === 'header') {
    const base = row.local ? ARCHIVE_LOCAL_HEADER_ROW_ESTIMATE_PX : ARCHIVE_HEADER_ROW_ESTIMATE_PX;
    return (
      base +
      (row.isFirst ? 0 : ARCHIVE_GROUP_GAP_PX) +
      (row.isLastInGroup ? ARCHIVE_GROUP_GAP_PX : 0)
    );
  }
  const base = options.isMobile
    ? ARCHIVE_MOBILE_SESSION_ROW_ESTIMATE_PX
    : ARCHIVE_DESKTOP_SESSION_ROW_ESTIMATE_PX;
  return base + (row.isLastInGroup ? ARCHIVE_GROUP_GAP_PX : 0);
}

export function navArchiveRowToSessionMeta(
  row: NavSessionRow,
  cachedMeta?: SessionMeta | null
): SessionMeta {
  const project =
    row.kind === 'local' && row.localProjectId
      ? { kind: 'local' as const, localProjectId: row.localProjectId as never }
      : row.repoFullName
        ? {
            kind: (row.repoProvider ?? 'github') as 'github' | 'gitlab',
            repoFullName: row.repoFullName,
          }
        : cachedMeta?.project;
  const pullRequests = row.pr?.url
    ? [
        {
          url: row.pr.url,
          ...(row.pr.number != null ? { number: row.pr.number } : {}),
          status: row.pr.status === 'queued' ? 'open' : (row.pr.status ?? undefined),
        },
      ]
    : cachedMeta?.pullRequests;
  const prMergeCode =
    row.pr?.status === 'queued'
      ? 'q'
      : row.pr?.readiness === 'y'
        ? 'c'
        : row.pr?.readiness === 'n'
          ? 'b'
          : undefined;
  const pullRequestState =
    row.pr?.url && (row.pr.ciState || prMergeCode)
      ? {
          [row.pr.url]: {
            ...(row.pr.ciState ? { s: row.pr.ciState } : {}),
            ...(prMergeCode ? { m: prMergeCode } : {}),
          },
        }
      : cachedMeta?.pullRequestState;
  const diffStats =
    cachedMeta?.diffStats ??
    (row.diffStats
      ? {
          allChange: {
            add: row.diffStats.addedLines,
            del: row.diffStats.deletedLines,
          },
        }
      : undefined);
  const agentConfigId =
    cachedMeta?.agentConfigId ?? row.externalHistoryProvider?.agentConfigId ?? undefined;
  const cliType = cachedMeta?.cliType || row.externalHistoryProvider?.cliType || '';
  const agentType = cachedMeta?.agentType || row.externalHistoryProvider?.agentType || '';
  return {
    ...(cachedMeta ?? {}),
    id: row.id as SessionId,
    title: row.title,
    createdAt: cachedMeta?.createdAt ?? row.latestMessageAt,
    lastMessageAt: row.latestMessageAt,
    archived: true,
    isArchived: true,
    userId: row.owner?.id ?? cachedMeta?.userId ?? '',
    machineId: (row.machineId ?? cachedMeta?.machineId ?? '') as MachineId,
    cliType,
    agentType,
    ...(agentConfigId ? { agentConfigId } : {}),
    ...(row.historyBackend ? { historyBackend: row.historyBackend } : {}),
    ...(row.repoFullName ? { repoFullName: row.repoFullName } : {}),
    ...(row.branchName ? { branchName: row.branchName } : {}),
    ...(row.openedBySessionId ? { openedBySessionId: row.openedBySessionId as SessionId } : {}),
    ...(row.openerRootSessionId
      ? { openedByRootSessionId: row.openerRootSessionId as SessionId }
      : {}),
    ...(row.externalHistoryProvider
      ? { externalHistoryProvider: row.externalHistoryProvider }
      : {}),
    ...(diffStats ? { diffStats } : {}),
    ...(pullRequests ? { pullRequests } : {}),
    ...(pullRequestState ? { pullRequestState } : {}),
    ...(project ? { project } : {}),
  } as unknown as SessionMeta;
}

export interface CanonicalArchiveGroup {
  key: string;
  kind: 'repo' | 'chat' | 'local';
  label: string;
  sessions: SessionMeta[];
  collapsed: boolean;
}

function compareArchiveSessions(
  a: SessionMeta,
  b: SessionMeta,
  sortMode: 'newest' | 'oldest' | 'title'
): number {
  if (sortMode === 'title') {
    const titleDiff = (a.title || '').localeCompare(b.title || '');
    if (titleDiff !== 0) return titleDiff;
  }
  const aMs =
    typeof a.lastMessageAt === 'number'
      ? a.lastMessageAt
      : Date.parse(String(a.lastMessageAt ?? 0)) || 0;
  const bMs =
    typeof b.lastMessageAt === 'number'
      ? b.lastMessageAt
      : Date.parse(String(b.lastMessageAt ?? 0)) || 0;
  if (sortMode === 'oldest') return aMs - bMs || a.id.localeCompare(b.id);
  return bMs - aMs || a.id.localeCompare(b.id);
}

export function projectCanonicalArchiveGroups(args: {
  readonly groups: readonly NavGroupRow[];
  readonly rootsByGroup: Readonly<Record<string, NavSliceState<NavSessionRow>>>;
  readonly layoutRevision: number | null;
  readonly collapsedState: Readonly<Record<string, boolean>>;
  readonly groupMode: 'flat' | 'project';
  readonly sortMode: 'newest' | 'oldest' | 'title';
  readonly flatLabel: string;
  readonly cachedMetaById?: ReadonlyMap<string, SessionMeta>;
  readonly visibleSessionIds?: ReadonlySet<string> | null;
}): {
  groups: CanonicalArchiveGroup[];
  sessions: SessionMeta[];
  hasMoreGroupKeys: string[];
} {
  const groups: CanonicalArchiveGroup[] = [];
  const sessions: SessionMeta[] = [];
  const hasMoreGroupKeys: string[] = [];

  for (const group of args.groups) {
    const rootsSlice = args.rootsByGroup[group.key];
    const validSlice =
      rootsSlice &&
      (args.layoutRevision === null || rootsSlice.layoutRevision === args.layoutRevision)
        ? rootsSlice
        : null;
    const groupSessions = (validSlice?.items ?? [])
      .filter(
        (row) =>
          row.placeholderForId == null &&
          (!args.visibleSessionIds || args.visibleSessionIds.has(row.id))
      )
      .map((row) => navArchiveRowToSessionMeta(row, args.cachedMetaById?.get(row.id)));
    for (const s of groupSessions) sessions.push(s);
    if (validSlice?.hasAfter) hasMoreGroupKeys.push(group.key);
    if (
      groupSessions.length === 0 &&
      args.visibleSessionIds &&
      (validSlice?.items.length ?? 0) > 0
    ) {
      continue;
    }
    groups.push({
      key: group.key,
      kind: group.kind === 'localProject' ? 'local' : group.kind === 'chats' ? 'chat' : 'repo',
      label: group.label,
      sessions: groupSessions,
      collapsed: args.collapsedState[group.key] ?? false,
    });
  }

  if (args.groupMode === 'flat') {
    const sorted = [...sessions].sort((a, b) => compareArchiveSessions(a, b, args.sortMode));
    return {
      groups:
        sorted.length > 0
          ? [
              {
                key: '__all__',
                kind: 'chat',
                label: args.flatLabel,
                sessions: sorted,
                collapsed: false,
              },
            ]
          : [],
      sessions,
      hasMoreGroupKeys,
    };
  }

  return { groups, sessions, hasMoreGroupKeys };
}
