import { useEffect, useState } from 'react';
import { getSessionIdFromRoomId, type SessionId, type SessionMeta } from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { readColdSidebarSessionCandidates } from '@/lib/doc-meta-batch';
import {
  readSidebarSession,
  readSidebarSessionIndex,
  SIDEBAR_SESSION_PAGE_SIZE,
} from '@/lib/sidebar-session-index';

type SidebarSessionPreview = {
  runtime: WorkspaceRuntime;
  sessions: SessionMeta[];
  loading: boolean;
  hasMore: boolean;
  loadMore: () => void;
};

export function useSidebarSessionPreview(runtime: WorkspaceRuntime | null) {
  const [current, setCurrent] = useState<SidebarSessionPreview | null>(null);
  useEffect(() => {
    if (!runtime) {
      setCurrent(null);
      return;
    }

    const controller = new AbortController();
    let ids = readSidebarSessionIndex(runtime);
    const requested = new Map<SessionId, number>();
    const rows = new Map<SessionId, SessionMeta>();
    let offset = 0;
    let loading = false;
    let discovering = ids.length === 0;
    let closed = false;

    const publish = () => {
      if (closed) return;
      const indexed: Array<{ row: SessionMeta; index: number }> = [];
      for (let i = 0; i < offset; i++) {
        const row = rows.get(ids[i]!);
        if (row) indexed.push({ row, index: i });
      }
      indexed.sort(
        (a, b) =>
          Number(Boolean(b.row.isPinned)) - Number(Boolean(a.row.isPinned)) || a.index - b.index
      );
      const sessions = indexed.map(({ row }) => row);
      setCurrent({
        runtime,
        sessions,
        loading: loading || discovering,
        hasMore: offset < ids.length,
        loadMore,
      });
    };

    const read = async (id: SessionId) => {
      const version = (requested.get(id) ?? 0) + 1;
      requested.set(id, version);
      const row = await readSidebarSession(runtime, id).catch(() => undefined);
      if (closed || requested.get(id) !== version) return;
      if (row) rows.set(id, row);
      else rows.delete(id);
    };

    const loadMore = () => {
      if (closed || loading || discovering || offset >= ids.length) return;
      loading = true;
      let next = offset;
      offset = Math.min(offset + SIDEBAR_SESSION_PAGE_SIZE, ids.length);
      for (let i = next; i < offset; i++) requested.set(ids[i]!, 0);
      publish();
      void (async () => {
        while (!closed && next < offset) {
          const end = Math.min(next + 5, offset);
          const chunk = ids.slice(next, end);
          await Promise.all(chunk.filter((id) => requested.get(id) === 0).map(read));
          next = end;
          if (!closed && next < offset) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          }
        }
        loading = false;
        publish();
      })();
    };

    const watch = runtime.repo.watch(
      (event) => {
        if (event.kind !== 'doc-metadata' && event.kind !== 'doc-existence-changed') return;
        const id = getSessionIdFromRoomId(event.docId);
        if (!id || closed) return;
        if (!requested.has(id)) return;
        // Revalidate changed rows before showing them again, including ACL-relevant fields.
        if (rows.delete(id)) publish();
        void read(id).then(publish);
      },
      { kinds: ['doc-metadata', 'doc-existence-changed'] }
    );

    if (ids.length > 0) {
      loadMore();
    } else {
      void readColdSidebarSessionCandidates(runtime.repo, controller.signal)
        .then((discovered) => {
          if (closed) return;
          discovering = false;
          ids = discovered;
          if (ids.length > 0) loadMore();
          else publish();
        })
        .catch(() => {
          if (closed) return;
          discovering = false;
          publish();
        });
    }

    return () => {
      closed = true;
      controller.abort();
      watch.unsubscribe();
    };
  }, [runtime]);

  return current?.runtime === runtime ? current : null;
}
