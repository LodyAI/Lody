import { describe, expect, it } from 'vitest';
import type { SessionId, SessionMeta } from '@lody/shared';
import {
  archiveRowDataId,
  flattenVisibleArchiveRows,
  navArchiveRowToSessionMeta,
  projectCanonicalArchiveGroups,
  type ArchiveListGroupInput,
} from '../src/lib/archive-list-virtualization';
import { buildArchivedSessionTree } from '../src/lib/archived-session-tree';

describe('archive-list-virtualization', () => {
  function session(id: string, relations: Partial<SessionMeta> = {}): SessionMeta {
    return { id: id as SessionId, title: id, ...relations } as SessionMeta;
  }

  function group(
    key: string,
    sessions: SessionMeta[],
    extra: Partial<ArchiveListGroupInput> = {}
  ): ArchiveListGroupInput {
    return {
      key,
      kind: extra.kind ?? 'repo',
      collapsed: extra.collapsed ?? false,
      sessions,
    };
  }

  describe('archive list virtualization helpers', () => {
    it('flattens project groups into headers plus opened-by session rows', () => {
      const root = session('root');
      const opened = session('opened', { openedBySessionId: root.id });
      const rows = flattenVisibleArchiveRows(
        [
          group('acme/app', [opened, root, session('other')]),
          group('__chats__', [session('chat-1')], { kind: 'chat' }),
        ],
        { hideGroupHeader: false }
      );

      expect(rows.map((row) => ({ kind: row.kind, key: row.key, extra: rowExtra(row) }))).toEqual([
        { kind: 'header', key: 'header:acme/app', extra: { isFirst: true, isLastInGroup: false } },
        { kind: 'session', key: 'session:root', extra: { depth: 0, isLastInGroup: false } },
        { kind: 'session', key: 'session:opened', extra: { depth: 1, isLastInGroup: false } },
        { kind: 'session', key: 'session:other', extra: { depth: 0, isLastInGroup: true } },
        {
          kind: 'header',
          key: 'header:__chats__',
          extra: { isFirst: false, isLastInGroup: false },
        },
        { kind: 'session', key: 'session:chat-1', extra: { depth: 0, isLastInGroup: true } },
      ]);
      expect(archiveRowDataId(rows[0]!)).toBe('archive-group:acme/app');
      expect(archiveRowDataId(rows[1]!)).toBe('archive-session:root');
    });

    it('omits sessions of collapsed groups but keeps the header', () => {
      const rows = flattenVisibleArchiveRows(
        [
          group('acme/app', [session('a'), session('b')], { collapsed: true }),
          group('other/app', [session('c')]),
        ],
        { hideGroupHeader: false }
      );

      expect(rows.map((row) => row.key)).toEqual([
        'header:acme/app',
        'header:other/app',
        'session:c',
      ]);
      expect(rows[0]).toMatchObject({ kind: 'header', isFirst: true, isLastInGroup: true });
    });

    it('hides group headers in the flat list', () => {
      const rows = flattenVisibleArchiveRows(
        [group('__all__', [session('a'), session('b')], { kind: 'chat' })],
        { hideGroupHeader: true }
      );
      expect(rows).toEqual([
        expect.objectContaining({ kind: 'session', sessionId: 'a', isLastInGroup: false }),
        expect.objectContaining({ kind: 'session', sessionId: 'b', isLastInGroup: true }),
      ]);
    });
  });

  function rowExtra(row: ReturnType<typeof flattenVisibleArchiveRows>[number]) {
    if (row.kind === 'header') {
      return { isFirst: row.isFirst, isLastInGroup: row.isLastInGroup };
    }
    return { depth: row.depth, isLastInGroup: row.isLastInGroup };
  }
});

describe('archived-session-tree', () => {
  function session(id: string, relations: Partial<SessionMeta> = {}): SessionMeta {
    return { id: id as SessionId, ...relations } as SessionMeta;
  }

  describe('buildArchivedSessionTree', () => {
    it('keeps agent-opened sessions indented below their archived root', () => {
      const root = session('root');
      const opened = session('opened', { openedBySessionId: root.id });
      const openedFromTab = session('opened-from-tab', {
        openedBySessionId: 'tab' as SessionId,
        openedByRootSessionId: root.id,
      });

      expect(buildArchivedSessionTree([root, opened, openedFromTab, session('unrelated')])).toEqual(
        [
          expect.objectContaining({ id: 'root', depth: 0, childCount: 2 }),
          expect.objectContaining({ id: 'opened', depth: 1, openedById: 'root' }),
          expect.objectContaining({ id: 'opened-from-tab', depth: 1, openedById: 'root' }),
          expect.objectContaining({ id: 'unrelated', depth: 0 }),
        ]
      );
    });
  });

  describe('canonical archive projection', () => {
    it('hydrates agent icon fields, diffStats, pullRequestState, flattens flat mode, and enforces visibility', () => {
      const prUrl = 'https://github.com/acme/web/pull/99';
      const rowA = {
        id: 's-arch-a',
        kind: 'repo' as const,
        title: 'Beta task',
        machineId: 'm-1',
        repoFullName: 'acme/web',
        latestMessageAt: 1_000,
        diffStats: { addedLines: 14, deletedLines: 3 },
        pr: {
          url: prUrl,
          number: 99,
          status: 'open' as const,
          ciState: 's' as const,
          readiness: 'y' as const,
        },
        externalHistoryProvider: { agentConfigId: 'cfg-ext', cliType: 'codex', agentType: 'codex' },
        owner: { id: 'u-1', name: 'Alice', image: null },
      };
      const rowB = {
        id: 's-arch-b',
        kind: 'chat' as const,
        title: 'Alpha task',
        machineId: 'm-1',
        latestMessageAt: 2_000,
        owner: { id: 'u-1', name: 'Alice', image: null },
      };
      const rowHidden = {
        id: 's-arch-hidden',
        kind: 'local' as const,
        title: 'Teammate private local',
        machineId: 'm-teammate-unshared',
        localProjectId: 'lp-9',
        latestMessageAt: 3_000,
        owner: { id: 'u-2', name: 'Bob', image: null },
      };

      const cachedById = new Map<string, SessionMeta>([
        [
          's-arch-b',
          {
            id: 's-arch-b' as SessionId,
            title: 'Alpha task',
            agentConfigId: 'cfg-claude',
            cliType: 'builtin',
            agentType: 'claude',
            diffStats: { allChange: { add: 5, del: 1 } },
          } as unknown as SessionMeta,
        ],
      ]);

      const metaA = navArchiveRowToSessionMeta(rowA as never);
      expect(metaA.cliType).toBe('codex');
      expect(metaA.agentType).toBe('codex');
      expect(metaA.agentConfigId).toBe('cfg-ext');
      expect(metaA.diffStats?.allChange).toEqual({ add: 14, del: 3 });
      expect(metaA.pullRequestState).toEqual({ [prUrl]: { s: 's', m: 'c' } });

      const metaB = navArchiveRowToSessionMeta(rowB as never, cachedById.get('s-arch-b'));
      expect(metaB.agentConfigId).toBe('cfg-claude');
      expect(metaB.cliType).toBe('builtin');
      expect(metaB.agentType).toBe('claude');
      expect(metaB.diffStats?.allChange).toEqual({ add: 5, del: 1 });

      const projected = projectCanonicalArchiveGroups({
        groups: [
          { key: 'repo:acme/web', kind: 'repo', label: 'acme/web', count: 1, countKind: 'exact' },
          { key: 'chats', kind: 'chats', label: 'Chats', count: 1, countKind: 'exact' },
          {
            key: 'localProject:m-teammate-unshared:lp-9',
            kind: 'localProject',
            label: 'secret',
            count: 1,
            countKind: 'exact',
          },
        ],
        rootsByGroup: {
          'repo:acme/web': {
            layoutRevision: 1,
            items: [rowA as never],
            after: null,
            hasAfter: false,
            isLoadingMore: false,
          },
          chats: {
            layoutRevision: 1,
            items: [rowB as never],
            after: null,
            hasAfter: true,
            isLoadingMore: false,
          },
          'localProject:m-teammate-unshared:lp-9': {
            layoutRevision: 1,
            items: [rowHidden as never],
            after: null,
            hasAfter: false,
            isLoadingMore: false,
          },
        },
        layoutRevision: 1,
        collapsedState: {},
        groupMode: 'flat',
        sortMode: 'title',
        flatLabel: 'All sessions',
        cachedMetaById: cachedById,
        visibleSessionIds: new Set(['s-arch-a', 's-arch-b']),
      });

      expect(projected.sessions.map((s) => s.id)).toEqual(['s-arch-a', 's-arch-b']);
      expect(projected.groups).toHaveLength(1);
      expect(projected.groups[0]?.key).toBe('__all__');
      expect(projected.groups[0]?.sessions.map((s) => s.id)).toEqual(['s-arch-b', 's-arch-a']);
      expect(projected.hasMoreGroupKeys).toEqual(['chats']);
    });
  });
});
