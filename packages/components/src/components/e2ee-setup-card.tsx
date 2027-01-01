import * as stylex from '@stylexjs/stylex';
import { Download, Laptop, ShieldCheck, Smartphone, UserPlus } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { E2eeManagementState } from '@lody/platform';
import { Button } from '@lody/ui/button';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { safeStorage } from '@/lib/e2ee-actionable-failure';
import { hideE2eeSetup, isE2eeSetupHidden, readE2eeSetup } from '@/lib/e2ee-setup-state';
import { isAndroidRuntimeEnvironment } from '@/lib/native-platform';
import { thisDevice } from '@/lib/this-device';
import { E2eeDownloadLink } from './e2ee/e2ee-download-link';
import { useWaitsForFirstAnswer } from './e2ee/e2ee-first-answer-context';
import { E2eeFirstAnswerSettled } from './e2ee/e2ee-first-answer-settled';
import { E2eeRouteButton } from './e2ee/e2ee-route-button';
import { E2eeSetupList } from './e2ee/e2ee-setup-list';
import { E2eeSetupRow } from './e2ee/e2ee-setup-row';
import { E2eeSetupSeen } from './e2ee/e2ee-setup-seen';
import { useE2eeDeviceRequests } from './pages/e2ee-device-requests';
import { isWebE2eeShell } from './pages/e2ee-pairing-shared';
import { useWorkspaceRecoveryReady } from './settings/e2ee/recovery-vault-section';

const styles = stylex.create({
  route: { marginInline: `calc(-1 * ${space[2]})` },
});

/**
 * What is still open in an encrypted workspace, for a device that just came into it. Every
 * line is read from the host, never from what was clicked. A device that was there before
 * only gets the recovery reminder. Key it by account and workspace.
 */
export function E2eeSetupCard({
  workspaceId,
  workspaceName,
  accountId,
  devices,
  role,
  agents,
  agentsOn,
  agentsNeeded,
  onSetUpRecovery,
}: {
  workspaceId: string;
  workspaceName: string;
  accountId: string;
  /** From the verified ledger: `undefined` until it is read, `null` where it cannot be. */
  devices: E2eeManagementState['devices'] | null | undefined;
  /** From the verified ledger; `null` until it is read. */
  role: 'owner' | 'admin' | 'member' | 'guest' | null;
  /** The offer of `E2eeLocalAgentApproval`. */
  agents: ReactNode;
  /** Its line once agents run here. Like the other finished lines, it opens no card. */
  agentsOn: ReactNode;
  /** Something waits for agents on this computer: offer them even after Hide. */
  agentsNeeded: boolean;
  onSetUpRecovery: () => void;
}) {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const handheld = useIsHandheldScanner();
  const requests = useE2eeDeviceRequests();
  const waits = useWaitsForFirstAnswer();
  const [setup, setSetup] = useState(() => readE2eeSetup(safeStorage(), accountId, workspaceId));

  const { arrival, remindsRecovery } = setup;
  const ledger = devices ?? [];
  const me = ledger.find((device) => device.self)?.cryptoUserId;
  const mine = ledger.filter((device) => me !== undefined && device.cryptoUserId === me);
  const recovery = useWorkspaceRecoveryReady(workspaceId, accountId, devices);
  // Wait for every first answer, so no line moves under the person's finger.
  if (waits && (recovery === 'loading' || agents === undefined)) return null;

  const onlyMember = mine.length > 0 && mine.length === ledger.length;
  const onlyDevice = mine.filter((device) => device.kind === 'personal').length === 1;
  const atRisk = recovery === 'missing' && onlyDevice;

  // Another device let this one in, so its card is about this device alone.
  const starts = arrival !== undefined && arrival !== 'linked';
  const addDevice = handheld ? requests?.addComputer : requests?.addPhone;
  const offerDevice = starts && addDevice && onlyDevice;
  const movesToApp = arrival !== undefined && isWebE2eeShell() && !isAndroidRuntimeEnvironment();
  const mayInvite = starts && (role === 'owner' || role === 'admin') && mine.length > 0;
  const open =
    movesToApp ||
    recovery === 'missing' ||
    Boolean(agents) ||
    offerDevice ||
    (mayInvite && onlyMember);
  const wanted = arrival !== undefined || (recovery === 'missing' && remindsRecovery);
  const hidden = isE2eeSetupHidden(setup, { atRisk, now: Date.now() });
  if (!open || !wanted || hidden)
    return (
      <>
        <E2eeFirstAnswerSettled />
        {agents && (agentsNeeded || !hidden) ? (
          <E2eeSetupList testId="e2ee-agents-offer">{agents}</E2eeSetupList>
        ) : null}
      </>
    );

  const appRow = movesToApp && (
    <E2eeSetupRow
      icon={Download}
      title={t('e2ee.setup.app')}
      text={t('e2ee.setup.appHelp')}
      action={
        <Button
          size="small"
          variant="secondary"
          data-testid="e2ee-setup-app"
          {...(requests?.moveToApp
            ? { onClick: requests.moveToApp }
            : { nativeButton: false, render: <E2eeDownloadLink /> })}
        >
          {t(handheld ? 'e2ee.setup.getApp' : 'e2ee.team.downloadDesktop')}
        </Button>
      }
    />
  );
  const recoveryRow =
    recovery === 'missing' ? (
      atRisk && (onlyMember || role === 'owner') ? (
        <E2eeSetupRow
          icon={ShieldCheck}
          title={t('e2ee.setup.recovery')}
          text={t(`e2ee.setup.${onlyMember ? 'stake' : 'ownerStake'}.${thisDevice(handheld)}`, {
            workspace: workspaceName,
          })}
          action={
            <Button
              size="small"
              variant="secondary"
              data-testid="e2ee-setup-recovery"
              onClick={onSetUpRecovery}
            >
              {t('e2ee.recovery.setUpShort')}
            </Button>
          }
        />
      ) : (
        <li {...stylex.props(styles.route)}>
          <E2eeRouteButton
            icon={ShieldCheck}
            testId="e2ee-setup-recovery"
            onClick={onSetUpRecovery}
          >
            {t('e2ee.recoverySetup.titleNew')}
          </E2eeRouteButton>
        </li>
      )
    ) : (
      starts &&
      recovery === 'tested' && (
        <E2eeSetupRow
          icon={ShieldCheck}
          title={t('e2ee.setup.recovery')}
          text={t('e2ee.setup.recoveryDone')}
          done
        />
      )
    );
  const deviceRow =
    starts &&
    addDevice &&
    mine.length > 0 &&
    (onlyDevice ? (
      <li {...stylex.props(styles.route)}>
        <E2eeRouteButton
          icon={handheld ? Laptop : Smartphone}
          note={t('e2ee.setup.optional')}
          testId="e2ee-setup-device"
          onClick={addDevice}
        >
          {t(handheld ? 'e2ee.setup.addComputer' : 'e2ee.addPhone.action')}
        </E2eeRouteButton>
      </li>
    ) : (
      <E2eeSetupRow
        icon={handheld ? Laptop : Smartphone}
        title={t('e2ee.setup.onAnotherDevice', { workspace: workspaceName })}
        done
      />
    ));
  return (
    <>
      <E2eeFirstAnswerSettled />
      <E2eeSetupSeen accountId={accountId} workspaceId={workspaceId} />
      <E2eeSetupList
        testId="e2ee-setup-card"
        startsExpanded={!setup.seen}
        title={
          arrival === 'linked' && !handheld
            ? t('e2ee.setup.titleComputer')
            : t('e2ee.setup.title', { workspace: workspaceName })
        }
        onHide={() =>
          setSetup(hideE2eeSetup(safeStorage(), accountId, workspaceId, setup, Date.now()))
        }
      >
        {appRow}
        {recoveryRow}
        {agents ?? (arrival !== undefined && agentsOn)}
        {deviceRow}
        {/* Whoever joined found others here, which is no line of theirs to tick. */}
        {mayInvite &&
          (onlyMember ? (
            <li {...stylex.props(styles.route)}>
              <E2eeRouteButton
                icon={UserPlus}
                note={t('e2ee.setup.optional')}
                testId="e2ee-setup-team"
                onClick={() => openSettings('people')}
              >
                {t('organization.inviteMembers')}
              </E2eeRouteButton>
            </li>
          ) : (
            arrival === 'created' && (
              <E2eeSetupRow icon={UserPlus} title={t('e2ee.setup.team')} done />
            )
          ))}
      </E2eeSetupList>
    </>
  );
}
