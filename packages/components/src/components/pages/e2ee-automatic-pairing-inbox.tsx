import { useState, type ReactNode } from 'react';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { E2eeAutomaticPairingInboxHost, type NamedWorkspace } from './e2ee-device-approval';
import { E2eeDeviceRequestsContext, type E2eeDeviceRequestsUi } from './e2ee-device-requests';

const NO_DEVICE_REQUESTS: E2eeDeviceRequestsUi = { count: 0, review: () => {} };
const NO_WORKSPACES: readonly NamedWorkspace[] = [];

/** One account's application-level inbox, shared by desktop and mobile chrome. */
export function E2eeAutomaticPairingInbox({
  accountKey,
  runtime,
  email,
  opens = NO_WORKSPACES,
  children,
}: {
  /** Resets inbox polling and dialog state on account transitions without remounting `children`. */
  accountKey?: string;
  runtime?: E2eeWorkspaceRuntime;
  /** Who is signed in here: the other device has to be, too. */
  email?: string;
  /** The encrypted workspaces this device opens, so that it can let others in. */
  opens?: readonly NamedWorkspace[];
  children?: ReactNode;
}) {
  const resolvedAccountKey = accountKey ?? 'default';
  const [requestsUi, setRequestsUi] = useState(NO_DEVICE_REQUESTS);

  return (
    <E2eeDeviceRequestsContext.Provider value={requestsUi}>
      {children}
      <E2eeAutomaticPairingInboxHost
        key={resolvedAccountKey}
        accountKey={resolvedAccountKey}
        runtime={runtime}
        email={email}
        opens={opens}
        onRequestsUiChange={setRequestsUi}
      />
    </E2eeDeviceRequestsContext.Provider>
  );
}
