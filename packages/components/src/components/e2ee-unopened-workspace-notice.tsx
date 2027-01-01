import { useNavigate } from '@tanstack/react-router';
import { useAtom } from 'jotai';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { hiddenUnopenedWorkspacesAtom } from '@/atoms/hidden-unopened-workspaces';
import { useAllowedMemberJoin } from '@/hooks/use-allowed-member-join';
import { useEncryptedWorkspaceAccess } from '@/hooks/use-encrypted-workspace-access';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { memberJoinPath } from '@/lib/e2ee-member-offer';
import { useWaitsForFirstAnswer } from './e2ee/e2ee-first-answer-context';
import { E2eeFirstAnswerSettled } from './e2ee/e2ee-first-answer-settled';
import { E2eeNamedButton } from './e2ee/e2ee-named-button';
import { E2eeNoticeCard } from './e2ee/e2ee-notice-card';

/** Home reminder for an encrypted workspace of this account that this device cannot open
 * yet, one at a time: another device has to let this one in, unless it was allowed to join
 * and only has to finish. `children` is the next prompt, shown only while this one has
 * nothing to say. */
export function E2eeUnopenedWorkspaceNotice({ children }: { children?: ReactNode }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const device = useIsHandheldScanner() ? 'phone' : 'computer';
  const { accountId, unopened, reading } = useEncryptedWorkspaceAccess();
  const waits = useWaitsForFirstAnswer();
  const [hidden, setHidden] = useAtom(hiddenUnopenedWorkspacesAtom);
  const next = unopened.find(({ workspaceId }) => !hidden.includes(`${accountId}:${workspaceId}`));
  const invitation = useAllowedMemberJoin(next?.workspaceId);
  // Wait for the answer: the next prompt must not appear and then be replaced by this one.
  if (waits && (reading || invitation === undefined)) return null;
  if (!next) return <>{children}</>;
  const { workspaceId, name: workspace } = next;
  return (
    <>
      <E2eeFirstAnswerSettled />
      <E2eeNoticeCard
        testId="e2ee-unopened-notice"
        title={t(invitation ? 'e2ee.team.ready' : `e2ee.unopened.title.${device}`, { workspace })}
        text={t(invitation ? 'e2ee.unopened.allowed' : 'e2ee.unopened.text', { workspace })}
        actions={
          <>
            <E2eeNamedButton
              size="small"
              variant="secondary"
              data-testid="e2ee-unopened-notice-open"
              onClick={() =>
                void (invitation
                  ? navigate({ href: memberJoinPath(invitation) })
                  : navigate({ to: '/workspace/e2ee/$workspaceId', params: { workspaceId } }))
              }
            >
              {t('e2ee.team.openWorkspace', { workspace })}
            </E2eeNamedButton>
            <Button
              size="small"
              variant="ghost"
              data-testid="e2ee-unopened-notice-hide"
              onClick={() => setHidden([...hidden, `${accountId}:${workspaceId}`])}
            >
              {t('e2ee.setup.hide')}
            </Button>
          </>
        }
      />
    </>
  );
}
