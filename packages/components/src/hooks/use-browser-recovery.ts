import { useTranslation } from 'react-i18next';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { pairingFailureKey } from '@/lib/e2ee-pairing-failure-key';
import { toast } from '@/lib/toast';

/** Opens the person's recovery in the window a browser host has for it, and resolves to
 * whether that let this device in. Undefined where the host has none. */
export function useBrowserRecovery(
  runtime: E2eeWorkspaceRuntime | undefined,
  workspaceId: string,
  /** It opened this workspace here. */
  onOpened: () => void
) {
  const { t } = useTranslation();
  if (!runtime?.openBrowserRecovery) return undefined;
  return async () => {
    try {
      // Closed without opening anything, so another device may still answer.
      if (!(await runtime.openBrowserRecovery!(workspaceId))) return false;
    } catch (cause) {
      toast.error(t(pairingFailureKey(cause)));
      return false;
    }
    void runtime.cancelAutomaticPairing?.(workspaceId).catch(() => undefined);
    onOpened();
    return true;
  };
}
