import { LegacyElectronSessionNotifier } from './legacy-electron-session-notifier';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { createTerminalNotificationConsumer } from '@/lib/terminal-notification-consumer';
import { getServerNow, readSessionBotId } from '@lody/shared';
import { WorkspaceWindowOwnerContext } from '@/lib/desktop-window';
import { useContext, useEffect, useRef } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  botModeFeatureEnabledAtom,
  currentWorkspaceSlugAtom,
  electronSessionCompletionNotificationsEnabledAtom,
  userAtom,
} from '@/atoms';
import { useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { isElectronRenderer } from '@/lib/electron';
import {
  isAppForeground,
  showDesktopSessionNotification,
} from '@/lib/session-completion-notification';
import { onIpcEvent } from '@/lib/electron-ipc-client';

function isNonEmptyString(value: string | undefined | null): value is string {
  return value != null && value !== '';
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
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const isElectron = isElectronRenderer();
  const terminalConsumerRef = useRef<ReturnType<typeof createTerminalNotificationConsumer> | null>(
    null
  );
  const latestRef = useRef({
    allActiveSessions,
    enabled,
    botModeEnabled,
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
    botModeEnabled,
    currentUserId,
    workspaceSlug,
    runtime,
    isLoading,
    router,
    t,
  };

  // Terminal notifications travel over DocMeta (`notificationId`) and the
  // session control doc, not cloud presence. Bind consumer lifecycle only to
  // ownership/scope boundaries so local-only sessions, cloud presence
  // reconnects, and transient loading/router/i18n churn never dispose
  // in-flight reads or reset the baseline.
  useEffect(() => {
    if (!owner || !isElectron || !runtime || !currentUserId) return undefined;
    const consumer = createTerminalNotificationConsumer({
      recipientId: currentUserId,
      now: getServerNow,
      withStore: (sessionId, fn) => runtime.withSessionStore(sessionId, fn),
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
        const sessionRoute = `/${encodeURIComponent(latest.workspaceSlug ?? '')}/sessions/${encodeURIComponent(sessionId)}`;
        const botId = readSessionBotId(session);
        if (botId && !latest.botModeEnabled) {
          return;
        }
        const botRoute = botId
          ? `/${encodeURIComponent(latest.workspaceSlug ?? '')}/bots/${encodeURIComponent(botId)}`
          : null;
        if (
          isAppForeground() &&
          (latest.router.state.location.pathname === sessionRoute ||
            (botRoute !== null && latest.router.state.location.pathname === botRoute))
        ) {
          return;
        }
        await showDesktopSessionNotification({
          session,
          outcome: notification.outcome,
          presentation: notification.presentation,
          workspaceSlug: latest.workspaceSlug,
          translate: (key) => latest.t(key),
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
    if (!isElectron) {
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

      const matchedSession = latestRef.current.allActiveSessions.find((s) => s.id === sessionId);
      const botId = matchedSession ? readSessionBotId(matchedSession) : null;
      if (botId) {
        if (!latestRef.current.botModeEnabled) {
          return;
        }
        void router.navigate({
          to: '/$workspaceName/bots/$botId',
          params: {
            workspaceName: targetWorkspaceSlug,
            botId,
          },
        });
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
