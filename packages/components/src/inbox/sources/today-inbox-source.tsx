import {
  getTodayDocId,
  renderTodayRichText,
  type TodayDate,
  type TodayMentionTarget,
  type TodayNodeView,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceSlugAtom, userAtom } from '@/atoms';
import { runtimeAtom } from '@/atoms/runtime';
import { useOpenToday } from '@/components/today/use-open-today';
import { useTodayClock } from '@/components/today/use-today-clock';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import { useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import type { TodayPageStore } from '@/lib/today/today-page-store';
import { useRegisterInboxSource } from '../inbox-context';
import type { InboxItem } from '../types';

const MAX_TODAY_TODO_ITEMS = 30;

/**
 * Workspace-level Inbox source for Today's open to-do items.
 * Strictly obeys Today invariants:
 * - Only acquires today's page if it is already registered or loaded in cache
 *   (never creates or registers an empty day remotely).
 * - Toggles to-do state solely via `store.undo.structural(() => store.outline.setTodo(...))`.
 * - Renders inline `@session` and `@member` mentions with `renderTodayRichText`.
 */
export function TodayInboxSource() {
  const { t } = useTranslation();
  const scope = useResolvedWorkspaceScope({ docMetaRequired: false });
  const activeRuntime = useAtomValue(runtimeAtom);
  const runtime =
    scope.enabled && activeRuntime && scope.workspaceId === activeRuntime.workspaceId
      ? activeRuntime
      : null;
  const userId = useAtomValue(userAtom)?.id ?? null;
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const today = useTodayClock();
  const openToday = useOpenToday();
  const { allActiveSessions } = useVisibleSessionMetas();
  const { members } = useWorkspaceMembers();

  const [registeredDates, setRegisteredDates] = useState<readonly TodayDate[]>([]);
  const [store, setStore] = useState<TodayPageStore | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    setRegisteredDates([]);
    if (!runtime || !userId) return undefined;
    return runtime.todayPages.observeDates(userId, setRegisteredDates);
  }, [runtime, userId]);

  const docId = userId ? getTodayDocId(userId, today) : null;
  const shouldAcquire = Boolean(
    runtime &&
    docId &&
    (registeredDates.includes(today) || runtime.todayPages.peek(docId) !== undefined)
  );

  useEffect(() => {
    if (!runtime || !docId || !shouldAcquire) {
      setStore(null);
      return undefined;
    }
    let cancelled = false;
    let acquired = false;
    let unsubscribe: (() => void) | null = null;

    void runtime.todayPages
      .acquire(docId)
      .then((pageStore) => {
        if (cancelled) {
          runtime.todayPages.releaseRef(docId);
          return;
        }
        acquired = true;
        setStore(pageStore);
        setRevision((prev) => prev + 1);
        unsubscribe = pageStore.subscribe(() => {
          setRevision((prev) => prev + 1);
        });
      })
      .catch(() => {
        if (!cancelled) setStore(null);
      });

    return () => {
      cancelled = true;
      unsubscribe?.();
      setStore(null);
      if (acquired) {
        runtime.todayPages.releaseRef(docId);
      }
    };
  }, [docId, runtime, shouldAcquire]);

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of allActiveSessions) {
      if (session.title?.trim()) map.set(session.id, session.title.trim());
    }
    return map;
  }, [allActiveSessions]);

  const memberNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of members) {
      const label = member.name?.trim() || member.email?.trim();
      if (label) map.set(member.userId, label);
    }
    return map;
  }, [members]);

  const items = useMemo<InboxItem[]>(() => {
    void revision;
    if (!store || !workspaceSlug) return [];

    const openTodos: TodayNodeView[] = store.outline
      .getAllNodes()
      .filter((node) => node.todo === 'todo')
      .slice(0, MAX_TODAY_TODO_ITEMS);

    if (openTodos.length === 0) return [];

    const formatMention = (mention: TodayMentionTarget): string => {
      if (mention.kind === 'session') {
        const title = sessionTitleById.get(mention.id);
        return title ? `@${title}` : t('sessions.untitled', 'Untitled session');
      }
      if (mention.kind === 'member') {
        const name = memberNameById.get(mention.id);
        return name ? `@${name}` : '@member';
      }
      return '';
    };

    const dayAnchorMs = Date.parse(`${today}T00:00:00`) || Date.now();
    const eyebrow = t('inbox.today.todoEyebrow', 'Today · To-do');
    const doneLabel = t('inbox.today.markDone', 'Done');

    return openTodos.map((node, index) => {
      const renderedText = renderTodayRichText(node, formatMention).trim();
      const title = renderedText || t('inbox.today.untitledTodo', 'Untitled to-do');
      return {
        id: `today-todo:${today}:${node.id}`,
        sourceId: 'today:todos',
        category: 'today',
        urgency: 'notice',
        eyebrow,
        title,
        // Preserve Today's top-to-bottom outline order when sorted descending.
        timestamp: dayAnchorMs - index,
        visual: {
          kind: 'icon',
          icon: 'check_square',
          tone: 'success',
        },
        actions: [
          {
            id: 'complete',
            label: doneLabel,
            tone: 'secondary',
            onExecute: () => {
              store.undo.structural(() => {
                store.outline.setTodo([node.id], 'done');
              });
            },
          },
        ],
        onOpen: () => {
          openToday({
            workspaceSlug,
            sameWorkspace: true,
            date: today,
            focus: node.id,
          });
        },
      };
    });
  }, [memberNameById, openToday, revision, sessionTitleById, store, t, today, workspaceSlug]);

  useRegisterInboxSource('today:todos', items, { ready: true });
  return null;
}
