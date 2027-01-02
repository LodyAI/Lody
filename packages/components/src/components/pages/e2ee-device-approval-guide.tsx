import { useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { E2eeBrowserConsent } from '../e2ee/e2ee-browser-consent';
import { E2eeGuideSteps } from '../e2ee/e2ee-guide-steps';
import { E2eePairingPage } from '../e2ee/e2ee-pairing-page';
import { E2eeStep } from '../e2ee/e2ee-step';
import { E2eeLostAccess } from './e2ee-lost-access';

export interface E2eeDeviceApprovalGuideProps {
  workspaceName?: string;
  /** Why approval is needed: a new device, or one whose earlier identity was revoked. */
  reason?: 'new' | 'revoked';
  /** A browser that nobody asked yet whether it is the person's own. */
  asksFirst?: boolean;
  /** Re-reads this device's approval state; the page never approves anything itself. */
  onRefresh: () => void;
  /** Opens the full ledger and diagnostics view. */
  onShowDetails: () => void;
  /** Leaves for the other workspaces. Absent where no other one opens here. */
  onBack?: () => void;
  refreshing?: boolean;
  /** The way out when no other device can approve. */
  lostAccess?: Omit<ComponentProps<typeof E2eeLostAccess>, 'onBack'>;
  startInRecovery?: boolean;
}

/**
 * Lets this device in by hand, on a host that can approve other devices but not ask to be let
 * in. It only explains the next step; approval still comes from an already approved personal
 * device, and ledger details live behind "Details".
 */
export function E2eeDeviceApprovalGuide({
  workspaceName,
  reason = 'new',
  asksFirst = false,
  onRefresh,
  onShowDetails,
  onBack,
  refreshing = false,
  lostAccess,
  startInRecovery = false,
}: E2eeDeviceApprovalGuideProps) {
  const { t } = useTranslation();
  const form = useIsHandheldScanner() ? 'phone' : 'computer';
  const workspace = workspaceName || t('e2ee.join.unnamed');
  const [isOwn, setIsOwn] = useState(false);
  const [away, setAway] = useState(startInRecovery);
  const asks = asksFirst && !isOwn;
  if (!asks && lostAccess && away)
    return <E2eeLostAccess {...lostAccess} onBack={() => setAway(false)} />;
  return (
    <E2eePairingPage
      step={asks ? 'consent' : 'guide'}
      onBack={onBack}
      backLabel={t('e2ee.control.back')}
      markers={{
        'data-testid': 'e2ee-device-approval-guide',
        'data-control-state': 'approval-required',
      }}
    >
      {asks ? (
        <E2eeBrowserConsent workspaceName={workspace} onConfirm={() => setIsOwn(true)} />
      ) : (
        <E2eeStep
          title={t('e2ee.approvalGuide.title')}
          text={t(reason === 'revoked' ? 'e2ee.approvalGuide.revoked' : 'e2ee.approvalGuide.lead', {
            workspace,
          })}
          links={
            <>
              <Button
                variant="ghost"
                size="small"
                disabled={refreshing}
                aria-busy={refreshing || undefined}
                onClick={onRefresh}
              >
                {refreshing && <Spinner size="small" label={null} />}
                {t('e2ee.approvalGuide.refresh')}
              </Button>
              <Button variant="ghost" size="small" onClick={onShowDetails}>
                {t('e2ee.approvalGuide.details')}
              </Button>
              {lostAccess && (
                <Button
                  variant="ghost"
                  size="small"
                  data-testid="e2ee-lost-access-entry"
                  onClick={() => setAway(true)}
                >
                  {t('e2ee.openHere.away')}
                </Button>
              )}
            </>
          }
        >
          <E2eeGuideSteps
            steps={[
              t('e2ee.approvalGuide.stepOpen', { workspace }),
              t(`e2ee.openHere.guide.add.${form}`),
              t('e2ee.approvalGuide.allow'),
            ]}
          />
        </E2eeStep>
      )}
    </E2eePairingPage>
  );
}
