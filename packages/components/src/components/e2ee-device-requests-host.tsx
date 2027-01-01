import type { ReactNode } from 'react';
import { usePlatform } from '@lody/platform/react';
import { useEncryptedWorkspaceAccess } from '@/hooks/use-encrypted-workspace-access';
import { E2eeAutomaticPairingInbox } from './pages/e2ee-automatic-pairing-inbox';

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
  const { opened } = useEncryptedWorkspaceAccess();
  return (
    <E2eeAutomaticPairingInbox
      accountKey={accountKey}
      runtime={runtime}
      email={email}
      opens={opened}
    >
      {children}
    </E2eeAutomaticPairingInbox>
  );
}
