import { useState, type ReactNode } from 'react';
import { usePlatform, usePlatformWorkspaces } from '@lody/platform/react';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { accountPairingHints } from '@/lib/e2ee-account-pairing-ipc';
import { canScanToJoin, E2eeScanToJoinDialog } from './pages/e2ee-scan-to-join';

/** The home screen's scan action on a phone whose account has an encrypted workspace. */
export function useScanToJoinEntry(): { open?: () => void; dialog: ReactNode } {
  const runtime = usePlatform().e2eeWorkspaces?.runtime;
  const workspaces = usePlatformWorkspaces();
  const handheld = useIsHandheldScanner();
  const [open, setOpen] = useState(false);
  const encrypted = accountPairingHints(workspaces).map((hint) => hint.workspaceId);
  if (!handheld || !runtime || !canScanToJoin(runtime) || (encrypted.length === 0 && !open))
    return { dialog: null };
  return {
    open: () => setOpen(true),
    dialog: (
      <E2eeScanToJoinDialog
        open={open}
        onOpenChange={setOpen}
        runtime={runtime}
        workspaceIds={encrypted}
      />
    ),
  };
}
