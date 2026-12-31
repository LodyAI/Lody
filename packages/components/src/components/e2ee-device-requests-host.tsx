import type { ReactNode } from 'react';
import { usePlatform, usePlatformWorkspaces } from '@lody/platform/react';
import { useEncryptedWorkspaceAccess } from '@/hooks/use-encrypted-workspace-access';
import { accountPairingHints } from '@/lib/e2ee-account-pairing-ipc';
import { E2eeAutomaticPairingInbox } from './pages/e2ee-device-approval';

/** The device request inbox, told which encrypted workspaces open here: only those can be
 * opened on another device from this one. */
export function E2eeDeviceRequestsHost({
  accountKey,
  email,
  children,
}: {
  accountKey: string;
  email?: string;
  children: ReactNode;
}) {
  const runtime = usePlatform().e2eeWorkspaces?.runtime;
  const encrypted = accountPairingHints(usePlatformWorkspaces());
  const { unopened } = useEncryptedWorkspaceAccess();
  const opens = encrypted.filter(
    ({ workspaceId }) => !unopened.some((item) => item.workspaceId === workspaceId)
  );
  return (
    <E2eeAutomaticPairingInbox
      accountKey={accountKey}
      runtime={runtime}
      email={email}
      opens={opens}
    >
      {children}
    </E2eeAutomaticPairingInbox>
  );
}
