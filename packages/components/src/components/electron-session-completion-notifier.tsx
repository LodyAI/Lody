import { LegacyElectronSessionNotifier } from './legacy-electron-session-notifier';
import { activeWorkspaceRuntimeAtom, type SessionDocStore } from '@/atoms/runtime';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { createTerminalNotificationConsumer } from '@/lib/terminal-notification-consumer';
import { getServerNow } from '@lody/shared';
import { WorkspaceWindowOwnerContext } from '@/lib/desktop-window';
import { useContext, useEffect, useRef } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  currentWorkspaceSlugAtom,
  electronSessionCompletionNotificationsEnabledAtom,
  userAtom,
} from '@/atoms';
import { useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { isAppForeground } from '@/lib/session-completion-notification';
import { getIpcServices, onIpcEvent } from '@/lib/electron-ipc-client';

function isNonEmptyString(value: string | undefined | null): value is string {
  return value != null && value !== '';
}

function hasNotificationId(value: unknown, expectedId: string): boolean {
  return (
    typeof value === 'object' && value !== null && (value as { id?: unknown }).id === expectedId
  );
}

/**
 * Reads a terminal notification projection for `expectedNotificationId`.
 * DocMeta (`notificationId`) and the session control document sync on
 * independent rooms: if the store is already synced with stale state when
 * DocMeta arrives, hold the sync lease and wait event-driven on `subscribe`
 * until the matching projection lands or `signal` aborts.
 */
async function readTerminalNotificationFromStore(
  store: Pick<SessionDocStore, 'acquireSync' | 'waitUntilSynced' | 'getState' | 'subscribe'>,
  expectedNotificationId: string,
  signal: AbortSignal
): Promise<unknown> {
  signal.throwIfAborted();
  const initial = store.getState().notification;
  if (hasNotificationId(initial, expectedNotificationId)) {
    return initial;
  }

  const releaseSync = store.acquireSync();
  try {
    await store.waitUntilSynced(signal);
    if (signal.aborted) {
      return undefined;
    }

    const afterSync = store.getState().notification;
    if (hasNotificationId(afterSync, expectedNotificationId)) {
      return afterSync;
    }

    return await new Promise<unknown>((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | undefined;
      const finish = (value: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        unsubscribe?.();
        resolve(value);
      };
      const onAbort = () => finish(store.getState().notification);

      const unsub = store.subscribe((state) => {
        if (hasNotificationId(state.notification, expectedNotificationId)) {
          finish(state.notification);
        }
      });
      if (settled) {
        unsub();
        return;
      }
      unsubscribe = unsub;
      signal.addEventListener('abort', onAbort, { once: true });

      const latest = store.getState().notification;
      if (hasNotificationId(latest, expectedNotificationId) || signal.aborted) {
        finish(latest);
      }
    });
  } finally {
    releaseSync();
  }
}

export function ElectronSessionCompletionNotifier() {
  const owner = useContext(WorkspaceWindowOwnerContext);
  const router = useRouter();
  const { t } = useTranslation();
  const { sessions, allActiveSessions, isLoading } = useVisibleSessionMetas();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const machines = useAtomValue(machineMetaCacheAtom);
  const user = useAtomValue(userAtom);
  const currentUserId = typeof user?.id === 'string' ? user.id.trim() : '';
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const enabled = useAtomValue(electronSessionCompletionNotificationsEnabledAtom);
  const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  const terminalConsumerRef = useRef<ReturnType<typeof createTerminalNotificationConsumer> | null>(
    null
  );
  const latestRef = useRef({
    allActiveSessions,
    enabled,
    currentUserId,
    workspaceSlug,
    runtime,
    isLoading,
    router,
    t,
  });
  latestRef.current = {
    allActiveSessions,
    enabled,
    currentUserId,
    workspaceSlug,
    runtime,
    isLoading,
    router,
    t,
  };

  // Terminal notifications travel over DocMeta (`notificationId`) and the
  // session control doc, not cloud presence. Keep the consumer lifecycle bound
  // only to real ownership/scope boundaries so local-only sessions, cloud
  // presence reconnects, and transient loading/router/i18n churn never tear
  // down in-flight reads or drop transitions.
  useEffect(() => {
    if (!owner || !isElectron || !runtime || !currentUserId) return undefined;
    const consumer = createTerminalNotificationConsumer({
      recipientId: currentUserId,
      now: getServerNow,
      read: (sessionId, expectedNotificationId, signal) =>
        runtime.withSessionStore(sessionId, (store) =>
          readTerminalNotificationFromStore(store, expectedNotificationId, signal)
        ),
      show: async (sessionId, notification) => {
        const latest = latestRef.current;
        const session = latest.allActiveSessions.find((s) => s.id === sessionId && !s.isArchived);
        if (
          !latest.enabled ||
          latest.runtime !== runtime ||
          latest.currentUserId !== currentUserId ||
          !session
        )
          return;
        const route = `/${encodeURIComponent(latest.workspaceSlug ?? '')}/sessions/${encodeURIComponent(sessionId)}`;
        if (isAppForeground() && latest.router.state.location.pathname === route) return;
        await getIpcServices()?.notifications.showSessionCompletion({
          sessionId,
          workspaceSlug: latest.workspaceSlug ?? undefined,
          // Notification formatting pulls the session PR/schema helpers, which
          // reach loro-mirror through @lody/shared/schema. Load it on the show
          // path so the boot chunk stays free of the loro graph.
          ...(await import('@lody/shared/notifications').then(
            ({ formatNotification, resolveNotificationPresentation }) =>
              formatNotification(
                notification.outcome,
                notification.presentation ?? resolveNotificationPresentation(session, []),
                (key) => latest.t(key)
              )
          )),
          allowWhileForeground: true,
        });
      },
      onError: () => console.debug('[notifications] Terminal notification attempt failed'),
    });
    terminalConsumerRef.current = consumer;
    if (!latestRef.current.isLoading) {
      // Establish a baseline before reacting to any later index change.
      void consumer.observe(latestRef.current.allActiveSessions);
    }
    return () => {
      consumer.dispose();
      terminalConsumerRef.current = null;
    };
  }, [owner, isElectron, runtime, currentUserId]);

  useEffect(() => {
    if (isLoading) return;
    void terminalConsumerRef.current?.observe(allActiveSessions);
  }, [allActiveSessions, isLoading]);

  useEffect(() => {
    if (!isElectron || typeof window === 'undefined') {
      return undefined;
    }
    return onIpcEvent('app.sessionCompletionClick', (payload) => {
      const sessionId = payload?.sessionId?.trim();
      if (!isNonEmptyString(sessionId)) {
        return;
      }

      const targetWorkspaceSlug =
        typeof payload.workspaceSlug === 'string' && payload.workspaceSlug.trim() !== ''
          ? payload.workspaceSlug.trim()
          : workspaceSlug;
      if (!isNonEmptyString(targetWorkspaceSlug)) {
        return;
      }

      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: {
          workspaceName: targetWorkspaceSlug,
          sessionId,
        },
      });
    });
  }, [isElectron, router, workspaceSlug]);

  return (
    <LegacyElectronSessionNotifier
      sessions={sessions}
      machines={machines}
      runtime={runtime}
      currentUserId={currentUserId}
      workspaceSlug={workspaceSlug ?? null}
      enabled={enabled}
    />
  );
}
