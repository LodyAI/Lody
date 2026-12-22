import type { SessionMeta } from '@lody/shared';
import type {
  NotificationCopyKey,
  NotificationEvent,
  NotificationPresentation,
} from '@lody/shared/notifications';
import { getIpcServices } from '@/lib/electron-ipc-client';

export function isAppForeground(): boolean {
  return (
    typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus()
  );
}

export type SessionCompletionNotificationStatus =
  | 'running'
  | 'initializing'
  | 'requestPermission'
  | 'idle';

export type ShouldNotifySessionCompletionInput = {
  initialized: boolean;
  supportsTerminalNotifications?: boolean;
  enabled: boolean;
  previousStatusType: SessionCompletionNotificationStatus | undefined;
  currentStatusType: SessionCompletionNotificationStatus;
};

export function shouldNotifySessionCompletion({
  initialized,
  supportsTerminalNotifications,
  enabled,
  previousStatusType,
  currentStatusType,
}: ShouldNotifySessionCompletionInput): boolean {
  return (
    !supportsTerminalNotifications &&
    initialized &&
    enabled &&
    previousStatusType !== undefined &&
    previousStatusType !== 'idle' &&
    currentStatusType === 'idle'
  );
}

/**
 * Formats and dispatches a desktop session notification via Electron IPC.
 *
 * Invariant: `@lody/shared/notifications` is loaded dynamically on the show path
 * because formatting pulls session PR/schema helpers that reach `loro-mirror`;
 * keeping the import lazy keeps the renderer boot chunk free of the Loro graph.
 */
export async function showDesktopSessionNotification(input: {
  readonly session: Pick<SessionMeta, 'id' | 'title' | 'project' | 'repoFullName' | 'pullRequests'>;
  readonly outcome: NotificationEvent;
  readonly presentation?: NotificationPresentation;
  readonly workspaceSlug: string | null | undefined;
  readonly translate: (key: NotificationCopyKey) => string;
  readonly allowWhileForeground?: boolean;
}): Promise<void> {
  const { formatNotification, resolveNotificationPresentation } =
    await import('@lody/shared/notifications');
  const { title, body } = formatNotification(
    input.outcome,
    input.presentation ?? resolveNotificationPresentation(input.session, []),
    input.translate
  );
  await getIpcServices()?.notifications.showSessionCompletion({
    sessionId: input.session.id,
    workspaceSlug: input.workspaceSlug ?? undefined,
    title,
    body,
    ...(input.allowWhileForeground ? { allowWhileForeground: true } : {}),
  });
}
