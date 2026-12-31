import type { ReactNode } from 'react';
import { Navigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { useAllowedMemberJoin } from '@/hooks/use-allowed-member-join';
import { memberJoinPath } from '@/lib/e2ee-member-offer';
import { E2eePairingPage } from './e2ee-pairing-page';
import { E2eeWaitingLine } from './e2ee-waiting-line';

/** Leads a new member who was allowed after leaving the invitation back to it, where this
 * device finishes joining. `children` is the way in through another device, which they may
 * not have. */
export function E2eeFinishJoining({
  workspaceId,
  children,
}: {
  /** Undefined where no invitation leads in, and `children` shows at once. */
  workspaceId: string | undefined;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const offer = useAllowedMemberJoin(workspaceId);
  if (offer) {
    const [, hash] = memberJoinPath(offer).split('#');
    return <Navigate to="/join/$token" params={{ token: offer.token }} hash={hash} replace />;
  }
  // `children` may ask other devices for help as soon as it shows.
  if (offer === undefined)
    return (
      <E2eePairingPage private={false}>
        <E2eeWaitingLine>{t('common.loading')}</E2eeWaitingLine>
      </E2eePairingPage>
    );
  return children;
}
