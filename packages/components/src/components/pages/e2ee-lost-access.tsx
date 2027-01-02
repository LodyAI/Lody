import * as stylex from '@stylexjs/stylex';
import { FileKey, Fingerprint, KeyRound, LaptopMinimal, LifeBuoy, LockKeyhole } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { text as type } from '@lody/ui/tokens/scales.stylex';
import type { RecoveryUnlockMethod } from '@/components/settings/e2ee/recovery-port';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { useStepTrail } from '@/hooks/use-step-trail';
import { isElectronRenderer } from '@/lib/electron';
import { hasWorkspaceRole } from '@/lib/has-workspace-role';
import { getLodyOrigin } from '@/lib/lody-urls';
import { openExternalUrl } from '@/lib/native-browser';
import { E2eeGuideSteps } from '../e2ee/e2ee-guide-steps';
import { E2eePairingPage } from '../e2ee/e2ee-pairing-page';
import { E2eeProblemLine } from '../e2ee/e2ee-problem-line';
import { E2eeRecoveryChoice } from '../e2ee/e2ee-recovery-choice';
import { E2eeRestoredStep } from '../e2ee/e2ee-restored-step';
import { E2eeSetupList } from '../e2ee/e2ee-setup-list';
import { E2eeStep } from '../e2ee/e2ee-step';
import { E2eeTypeRecoveryStep } from '../e2ee/e2ee-type-recovery-step';
import { E2eeWaitingLine } from '../e2ee/e2ee-waiting-line';
import { E2eeWhoCanHelpStep } from '../e2ee/e2ee-who-can-help-step';
import { passkeyMayOpen, type E2eeDeviceRecovery } from './e2ee-device-recovery';
import { opensHere } from './e2ee-opens-here';
import { E2eeRemovalConfirm } from './e2ee-removal-confirm';
import { restoreFromBackup, type RestoreOutcome } from './e2ee-restore-from-backup';
import type { E2eeWorkspaceRemoval } from './e2ee-workspace-removal';

export interface E2eeLostAccessProps {
  workspaceId: string;
  workspaceName: string | undefined;
  /** The account role from the workspace list. It only chooses which path to show;
   * the server checks ownership and billing on submit. Undefined while unknown. */
  accountRole: string | undefined;
  /** Who is signed in here. */
  me?: { id: string; name?: string | null; email?: string };
  /** Present where this host can restore from a backup. */
  recovery?: E2eeDeviceRecovery;
  /** A browser whose host opens the person's recovery in a window of its own. Resolves to
   * whether that let this device in. */
  onBrowserRecovery?: () => Promise<boolean>;
  /** Absent on hosts without account workspaces (local-only). */
  removal?: E2eeWorkspaceRemoval;
  /** Leave the waiting page; the pending request and this device's keys stay. Absent where
   * no other workspace opens here. */
  onBackToWorkspaces?: () => void;
  onOpenWorkspace?: (workspaceId: string) => void;
  onCreateWorkspace?: () => void;
  /** The workspace is no longer on this account: go somewhere usable. */
  onRemoved: () => void;
}

type Step = 'ask' | 'typed' | 'browser' | 'restored' | 'help' | 'locked' | 'delete';
const styles = stylex.create({
  lead: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
  },
  // Room for what a restore says, so that the choices never move under the pointer.
  status: { minHeight: `calc(3 * ${type.subheadlineLeading})` },
});

/** No other device is at hand: one question finds what still helps. It names every recovery
 * method that may work here, and only the press on one starts it. Then come the people who
 * can help, and only an owner whom nobody can help is offered the ordinary deletion. Going
 * back changes nothing: the pending request, this device's keys and any recovery material
 * stay as they were. */
export function E2eeLostAccess({
  workspaceId,
  workspaceName,
  accountRole,
  me,
  recovery,
  onBrowserRecovery,
  removal,
  onOpenWorkspace,
  onCreateWorkspace,
  onRemoved,
  onBack,
  onBackToWorkspaces,
  restored,
  code,
}: E2eeLostAccessProps & {
  /** Back from the first step. */
  onBack: () => void;
  /** What a recovery that started on the page before came to so far. */
  restored?: RestoreOutcome;
  /** This device's own code, for a browser that asks for it. */
  code?: ReactNode;
}) {
  const { t } = useTranslation();
  const handheld = useIsHandheldScanner();
  const others = removal?.people?.(workspaceId).filter(({ userId }) => userId !== me?.id) ?? [];
  const listsPeople = Boolean(removal?.people?.(workspaceId).length);
  const isOwner = accountRole !== undefined && hasWorkspaceRole(accountRole, 'owner');
  const helpStep = isOwner && listsPeople && others.length === 0 ? 'locked' : 'help';
  const mayRecover = recovery ? recovery.plan?.hasVault !== false : Boolean(onBrowserRecovery);
  /** With a single answer left, there is nothing to ask. */
  const first = mayRecover || onBackToWorkspaces ? 'ask' : helpStep;
  const trail = useStepTrail<Step>(restored?.results ? 'restored' : restored ? 'ask' : first);
  /** The last recovery tried here; until then the one from the page before counts. */
  const [tried, setTried] = useState<{ outcome?: RestoreOutcome }>();
  /** Once this workspace opens here, nothing is left to try, or to go back to. */
  const opened = [tried?.outcome, restored].find((item) => opensHere(item, workspaceId));
  const outcome = opened ?? (tried ? tried.outcome : restored);
  const [opening, setOpening] = useState<RecoveryUnlockMethod | null>(null);
  const workspace = workspaceName || t('e2ee.join.unnamed');
  const email = me?.email || t('e2ee.letIn.sameAccount');
  const error = outcome && !outcome.results ? outcome.error : null;
  const device = handheld ? 'phone' : 'computer';

  /** A failure belongs to the step it happened at; what was restored stays true. */
  const forgetFailure = () => {
    if (!outcome?.results) setTried({});
  };
  const go = (step: Step, over?: Step) => {
    forgetFailure();
    trail.go(step, over);
  };
  const back = () => {
    forgetFailure();
    (trail.back ?? onBack)();
  };
  const restore = async (method: RecoveryUnlockMethod, password?: string) => {
    if (!recovery || opening) return;
    setOpening(method);
    setTried({});
    let shown = false;
    const next = await restoreFromBackup(recovery.restore, method, password, (soFar) => {
      setTried({ outcome: soFar });
      // Once: whoever goes back meanwhile stays there until all is done.
      if (!shown) trail.go('restored');
      shown = true;
    });
    setOpening(null);
    setTried({ outcome: next });
    if (next.results) trail.go('restored');
    // Whatever stopped a passkey or a file, the other ways on stand beside it.
    else trail.go(method === 'password' ? 'typed' : 'ask', 'restored');
  };
  const restoreInWindow = async () => {
    if (!(await onBrowserRecovery?.())) return;
    // Only the workspace itself can say how much that window opened.
    setTried({ outcome: { results: [], progress: 'running' } });
    trail.go('restored');
  };
  const methods = recovery?.plan?.methods;
  const here = recovery && passkeyMayOpen(recovery);
  // This app cannot use a passkey on Windows and Linux; a browser there can.
  const inBrowser = !here && methods?.hasPasskey !== false && isElectronRenderer() && code;
  const listed = methods && !here && !inBrowser;
  const onlyPassword = listed && methods.hasPassword && !methods.hasFile;
  const passwordMayOpen = recovery && mayRecover && methods?.hasPassword !== false;
  const fileMayOpen = recovery && mayRecover && methods?.hasFile !== false;
  /** The account's only method is a passkey, which nothing here can use. */
  const passkeyElsewhere =
    recovery && mayRecover && !here && !inBrowser && !passwordMayOpen && !fileMayOpen;
  const help = () => go(helpStep);

  const quiet = (label: string, onClick: () => void, testId?: string) => (
    <Button
      variant="ghost"
      size="small"
      data-testid={testId}
      disabled={opening !== null}
      onClick={onClick}
    >
      {t(label)}
    </Button>
  );

  // Restoring can still fail after its first results are here.
  const step = opened
    ? 'restored'
    : trail.step === 'restored' && !outcome?.results
      ? 'ask'
      : trail.step;
  const view = (): ReactNode => {
    switch (step) {
      case 'ask': {
        const passkey = mayRecover && (here || inBrowser) && (
          <E2eeRecoveryChoice
            icon={Fingerprint}
            title={t('e2ee.recovery.passkey')}
            text={!here && t('e2ee.away.recovery.inBrowser')}
            method={here ? 'passkey' : undefined}
            disabled={opening !== null}
            onClick={
              here
                ? () => void restore('passkey')
                : () => {
                    void openExternalUrl(`${getLodyOrigin()}/login`);
                    go('browser');
                  }
            }
          />
        );
        return (
          <E2eeStep testId="e2ee-lost-access-ask" title={t('e2ee.away.ask.title')}>
            <E2eeSetupList testId="e2ee-lost-access-choices">
              {/* That window names the methods itself. */}
              {!recovery && onBrowserRecovery && (
                <E2eeRecoveryChoice
                  icon={KeyRound}
                  title={t('e2ee.away.ask.recovery')}
                  text={t('e2ee.away.ask.recoveryHelp')}
                  disabled={opening !== null}
                  onClick={() => void restoreInWindow()}
                />
              )}
              {here && passkey}
              {passwordMayOpen && (
                <E2eeRecoveryChoice
                  icon={LockKeyhole}
                  title={t('e2ee.recovery.passwordLabel')}
                  method="password"
                  disabled={opening !== null}
                  onClick={() => go('typed')}
                />
              )}
              {fileMayOpen && (
                <E2eeRecoveryChoice
                  icon={FileKey}
                  title={t('e2ee.recovery.file')}
                  method="file"
                  disabled={opening !== null}
                  // The host's file chooser needs the press itself.
                  onClick={() => void restore('file')}
                />
              )}
              {!here && passkey}
              {/* The page before is where another device lets this one in. */}
              <E2eeRecoveryChoice
                icon={LaptopMinimal}
                title={t('e2ee.away.ask.device', { workspace })}
                text={t('e2ee.away.ask.deviceOpens', { workspace })}
                disabled={opening !== null}
                onClick={onBack}
              />
              <E2eeRecoveryChoice
                icon={LifeBuoy}
                title={t('e2ee.away.ask.none')}
                text={t(
                  helpStep === 'help' ? 'e2ee.away.ask.whoCanHelp' : 'e2ee.away.ask.noneHelp'
                )}
                disabled={opening !== null}
                onClick={help}
              />
            </E2eeSetupList>
            {mayRecover && (
              <div {...stylex.props(styles.status)}>
                {opening ? (
                  <E2eeWaitingLine>{t('e2ee.lostAll.unlocking')}</E2eeWaitingLine>
                ) : error ? (
                  <E2eeProblemLine>{t(error)}</E2eeProblemLine>
                ) : (
                  passkeyElsewhere && (
                    <p {...stylex.props(styles.lead)}>{t('e2ee.recovery.passkeyOnlyElsewhere')}</p>
                  )
                )}
              </div>
            )}
          </E2eeStep>
        );
      }
      case 'typed': {
        const useFile = listed && methods.hasFile;
        return (
          <E2eeTypeRecoveryStep
            workspaceName={workspace}
            busy={opening !== null}
            error={error}
            onPassword={(password) => void restore('password', password)}
            otherLabel={t(
              onlyPassword
                ? 'e2ee.away.ask.whoCanHelp'
                : useFile
                  ? 'e2ee.failure.action.recovery'
                  : 'e2ee.away.typed.other'
            )}
            onOther={onlyPassword ? help : useFile ? () => void restore('file') : () => go('ask')}
          />
        );
      }
      case 'browser':
        return (
          <E2eeStep
            testId="e2ee-lost-access-browser"
            title={t('e2ee.away.browser.title', { workspace })}
            note={t('e2ee.away.browser.note')}
            links={quiet('e2ee.away.browser.fails', () => go('ask'))}
          >
            <E2eeGuideSteps
              steps={[
                t('e2ee.away.browser.signIn', { email }),
                t('e2ee.away.browser.open', { workspace }),
                t('e2ee.away.browser.paste'),
              ]}
            />
            {code}
          </E2eeStep>
        );
      case 'restored':
        return (
          <E2eeRestoredStep
            results={outcome?.results ?? []}
            progress={outcome?.results && outcome.progress}
            workspaceId={workspaceId}
            workspaceName={workspace}
            busy={recovery?.checking}
            onOpen={(open) => recovery?.onRecovered(open)}
            onOpenOther={onOpenWorkspace}
            onCheck={() => recovery?.onCheck?.()}
            onAgain={() => go('ask', 'restored')}
            onHelp={help}
          />
        );
      case 'help':
        if (accountRole === undefined)
          return (
            <E2eeStep
              testId="e2ee-who-can-help"
              title={t('e2ee.away.unknownRole.title')}
              text={t('e2ee.away.unknownRole.text', { workspace })}
              actions={
                <Button
                  size="large"
                  data-testid="e2ee-lost-access-check-again"
                  onClick={() => {
                    removal?.refresh();
                    recovery?.onCheck?.();
                  }}
                >
                  {t('e2ee.lostAccess.retry')}
                </Button>
              }
            />
          );
        return (
          <E2eeWhoCanHelpStep
            workspaceName={workspace}
            role={accountRole}
            me={me?.name || email}
            others={others}
            handheld={handheld}
            onNobody={() => go('locked')}
          />
        );
      case 'locked':
        return (
          <E2eeStep
            testId="e2ee-lost-access-lost"
            title={t('e2ee.away.locked.title', { workspace })}
            text={t(`e2ee.away.locked.text.${device}`)}
            note={t('e2ee.away.locked.note')}
            actions={
              <>
                {onCreateWorkspace && (
                  <Button size="large" onClick={onCreateWorkspace}>
                    {t('e2ee.away.locked.create')}
                  </Button>
                )}
                {onBackToWorkspaces && (
                  <Button
                    size="large"
                    variant={onCreateWorkspace ? 'secondary' : 'primary'}
                    onClick={onBackToWorkspaces}
                  >
                    {t('e2ee.away.locked.later')}
                  </Button>
                )}
              </>
            }
            links={
              removal &&
              quiet('e2ee.lostAccess.delete', () => go('delete'), 'e2ee-lost-access-delete')
            }
          />
        );
      case 'delete':
        return (
          removal && (
            <E2eeRemovalConfirm
              workspaceId={workspaceId}
              workspaceName={workspaceName ?? ''}
              removal={removal}
              onCancel={() => go('locked')}
              onRemoved={onRemoved}
            />
          )
        );
    }
  };
  return (
    <E2eePairingPage step={step} onBack={opened ? undefined : back}>
      {view()}
    </E2eePairingPage>
  );
}
