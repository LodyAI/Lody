import { useState } from 'react';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { atom, useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useLocation } from '@tanstack/react-router';
import { AlertDialog } from '@/ui/dialog';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import { useCloudAction, useCloudQuery } from '@lody/platform/react';
import { toast } from '@/lib/toast';
import { useIsMobile } from '@/hooks/use-mobile';
import { isNativeAppShell } from '@/lib/native-platform';
import { useAppCapability } from '@/lib/app-platform';

/**
 * Workspaces the user already dismissed the prompt for, per app load. Session
 * scoped on purpose: a pending checkout is a blocking state, so re-surfacing
 * it once per visit is the point — but it must not nag on every navigation.
 */
const dismissedCheckoutPendingWorkspacesAtom = atom<ReadonlySet<string>>(new Set<string>());

/**
 * A paid workspace created through `createPaidWorkspaceCheckout` stays locked
 * (`checkoutPending`) until Stripe checkout completes. If the user closed the
 * browser/app mid-checkout, this dialog greets them on their next visit with
 * a direct path back to checkout instead of letting them discover the lock
 * through failing sends.
 */
export function WorkspaceCheckoutPendingDialog() {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  // Already unmounted by the local `_auth` layout; the capability check is a
  // safety net so a stray mount can never query billing on the local platform.
  const billingAvailable = useAppCapability('billing');
  const hidesBillingUi = isMobile || isNativeAppShell() || !billingAvailable;
  const { workspaceId } = useResolvedWorkspaceScope();
  const location = useLocation();
  const { openSettings } = useOpenSettings();
  const [dismissed, setDismissed] = useAtom(dismissedCheckoutPendingWorkspacesAtom);
  const [cancelPending, setCancelPending] = useState(false);
  const cancelOpenCheckoutSession = useCloudAction(
    cloudOperations.billing.cancelOpenCheckoutSession
  );

  const entitlement = useCloudQuery(
    cloudOperations.billing.getWorkspaceBillingEntitlement,
    !hidesBillingUi && workspaceId ? { workspaceId } : 'skip'
  );
  // The billing page has its own pending-checkout UI; don't stack a dialog on it.
  const onSettingsSurface = location.pathname.includes('/settings');
  const checkoutPending = entitlement?.checkoutPending === true;
  // Only queried while relevant; tells us whether the viewer can pay at all.
  const overview = useCloudQuery(
    cloudOperations.billing.getBillingOverview,
    !hidesBillingUi && checkoutPending && workspaceId ? { workspaceId } : 'skip'
  );

  if (
    hidesBillingUi ||
    !workspaceId ||
    !checkoutPending ||
    onSettingsSurface ||
    dismissed.has(workspaceId)
  ) {
    return null;
  }

  const dismiss = () => {
    setDismissed(new Set([...dismissed, workspaceId]));
  };

  const handleCancelCheckout = async () => {
    if (cancelPending) return;
    setCancelPending(true);
    try {
      const result = await cancelOpenCheckoutSession({ workspaceId });
      if (result.status === 'already_completed') {
        toast.info(t('billing.checkoutProcessingError'));
      } else if (result.status === 'canceled') {
        toast.success(t('billing.checkoutCanceled'));
      }
      dismiss();
    } catch (error) {
      console.error('Failed to cancel pending workspace checkout:', error);
      toast.error(t('billing.checkoutCancelError'));
    } finally {
      setCancelPending(false);
    }
  };

  return (
    <WorkspaceCheckoutPendingDialogView
      canManageBilling={overview?.canManageBilling === true}
      hasOpenCheckout={overview?.hasOpenCheckout ?? overview?.canManageBilling === true}
      cancelPending={cancelPending}
      onDismiss={dismiss}
      onCancelCheckout={() => void handleCancelCheckout()}
      onGoToCheckout={() => {
        dismiss();
        openSettings('billing');
      }}
    />
  );
}

export interface WorkspaceCheckoutPendingDialogViewProps {
  canManageBilling: boolean;
  hasOpenCheckout?: boolean;
  cancelPending?: boolean;
  onDismiss: () => void;
  onCancelCheckout?: () => void;
  onGoToCheckout: () => void;
}

export function WorkspaceCheckoutPendingDialogView({
  canManageBilling,
  hasOpenCheckout = true,
  cancelPending = false,
  onDismiss,
  onCancelCheckout,
  onGoToCheckout,
}: WorkspaceCheckoutPendingDialogViewProps) {
  const { t } = useTranslation();
  return (
    <AlertDialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !cancelPending) onDismiss();
      }}
    >
      <AlertDialog.Content>
        <AlertDialog.Header>
          <AlertDialog.Title>{t('workspace.checkoutPendingDialog.title')}</AlertDialog.Title>
          <AlertDialog.Description>
            {canManageBilling
              ? t('workspace.checkoutPendingDialog.description')
              : t('workspace.checkoutPendingDialog.memberDescription')}
          </AlertDialog.Description>
        </AlertDialog.Header>
        <AlertDialog.Footer>
          <AlertDialog.Cancel disabled={cancelPending} onClick={onDismiss}>
            {t('workspace.checkoutPendingDialog.later')}
          </AlertDialog.Cancel>
          {canManageBilling && hasOpenCheckout && onCancelCheckout ? (
            <Button variant="secondary" disabled={cancelPending} onClick={onCancelCheckout}>
              {cancelPending ? <Spinner size="small" /> : null}
              {t('billing.cancelCheckout')}
            </Button>
          ) : null}
          {canManageBilling ? (
            <AlertDialog.Action disabled={cancelPending} onClick={onGoToCheckout}>
              {t('workspace.checkoutPendingDialog.goToCheckout')}
            </AlertDialog.Action>
          ) : null}
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog.Root>
  );
}
