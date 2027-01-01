import { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Smartphone } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import type { LocalWorkspace } from '@lody/shared/local-workspaces';
import { useLocalWorkspaceListing } from '../../providers/local-platform-provider';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useElectronCliDaemon } from '@/hooks/use-electron-cli-daemon';
import { localAgentRunsWorkspace } from '@/lib/local-agent-runs-workspace';
import { localWorkspaceErrorText } from './local-workspace-error';
import { readMoveToStart, startLocalWorkspaceMove } from './start-move';
import { NoticeCard } from './notice-card';

const PHONE_CARD_DISMISSED_KEY = 'lody:localWorkspacePhoneCardDismissed';

function phoneCardDismissed(): boolean {
  try {
    return localStorage.getItem(PHONE_CARD_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

/** Tells the user of a local workspace how it gets to their phone. The workspace menu keeps
 * the same action after this card is closed. */
export function LocalWorkspacePhoneCard({ onMove }: { onMove: () => void }) {
  const { t } = useTranslation();
  const [dismissed, setDismissed] = useState(phoneCardDismissed);
  if (dismissed) return null;
  return (
    <NoticeCard
      testId="local-workspace-phone-card"
      icon={<Smartphone size={16} aria-hidden="true" />}
      title={t('localWorkspace.phoneCard.title')}
      message={t('localWorkspace.phoneCard.message')}
      action={{ label: t('localWorkspace.phoneCard.action'), onClick: onMove }}
      onDismiss={() => {
        try {
          localStorage.setItem(PHONE_CARD_DISMISSED_KEY, '1');
        } catch {
          // It comes back with the next window.
        }
        setDismissed(true);
      }}
    />
  );
}

/** Whether a local workspace is moving into this one. */
export function useIsMoveTarget(workspaceId: string | null): boolean {
  return (
    useLocalWorkspaceListing()?.some((item) => item.move?.targetWorkspaceId === workspaceId) ===
    true
  );
}

/**
 * Shows in a cloud workspace how far the move into it is. The daemon stops listing the local
 * workspace once everything has moved, so its last known row names the folder that stays.
 */
export function LocalWorkspaceMoveCard({ workspaceId }: { workspaceId: string }) {
  const { t } = useTranslation();
  const listing = useLocalWorkspaceListing();
  const moving = listing?.find((item) => item.move?.targetWorkspaceId === workspaceId);
  const encrypted = useAtomValue(activeWorkspaceRuntimeAtom)?.contentMode === 'e2ee';
  const { state: daemon } = useElectronCliDaemon();
  const needsAccess = encrypted && localAgentRunsWorkspace(daemon, workspaceId) === false;
  const [toStart, setToStart] = useState(() => readMoveToStart(workspaceId));
  const [failure, setFailure] = useState<string | null>(null);
  const [seen, setSeen] = useState<LocalWorkspace | null>(null);
  useEffect(() => {
    if (!moving) return;
    setSeen((previous) =>
      previous?.workspaceId === moving.workspaceId && !moving.directory && previous.directory
        ? { ...moving, directory: previous.directory }
        : moving
    );
  }, [moving]);

  if (moving) {
    return (
      <NoticeCard
        testId="local-workspace-moving"
        icon={<Spinner size="small" />}
        title={t('localWorkspace.moving.title', { name: moving.name })}
        message={
          needsAccess
            ? t('localWorkspace.moving.needsAccess')
            : moving.move?.error
              ? t('localWorkspace.moving.retrying')
              : t('localWorkspace.moving.message', { count: moving.move?.uploaded ?? 0 })
        }
      />
    );
  }
  if (toStart) {
    return (
      <NoticeCard
        testId="local-workspace-move-not-started"
        title={t('localWorkspace.moving.notStarted')}
        message={failure ?? t('localWorkspace.moving.notStartedMessage')}
        action={{
          label: t('common.retry'),
          onClick: () => {
            startLocalWorkspaceMove(toStart, workspaceId).then(
              () => setToStart(null),
              (error: unknown) => {
                console.error('Failed to start moving the local workspace', error);
                setFailure(localWorkspaceErrorText(error, t));
              }
            );
          },
        }}
      />
    );
  }
  if (!seen) return null;
  return (
    <NoticeCard
      testId="local-workspace-moved"
      title={t('localWorkspace.moved.title', { name: seen.name })}
      message={
        seen.directory
          ? t('localWorkspace.moved.folder', { directory: seen.directory })
          : t('localWorkspace.moved.message')
      }
      onDismiss={() => setSeen(null)}
    />
  );
}
