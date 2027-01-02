import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { useElectronUpdater } from '@/hooks/use-electron-updater-state';
import { getDownloadPageUrl } from '@/lib/lody-urls';
import { openExternalUrl } from '@/lib/native-browser';
import { toast } from '@/lib/toast';
import { isWebE2eeShell } from '../pages/e2ee-pairing-shared';
import { E2eeProblemLine } from './e2ee-problem-line';
import { E2eeStep } from './e2ee-step';
import { E2eeWaitingLine } from './e2ee-waiting-line';

/** This Lody is too old to be let in. A browser loads the new one again, the desktop app
 * fetches and starts it from here, and any other app gets it where it came from. */
export function E2eeUpdateLodyStep({
  workspaceName: workspace,
  otherWays,
}: {
  workspaceName: string;
  otherWays?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const { state, isInstalling, checkForUpdates, quitAndInstall } = useElectronUpdater();
  const install = async () => {
    const result = await quitAndInstall();
    if (!result.ok) toast.error(t('sidebar.updateReady.installFailed'));
  };
  if (isWebE2eeShell())
    return (
      <E2eeStep
        testId="e2ee-update-lody"
        title={t('e2ee.web.refreshTitle')}
        text={t('e2ee.openHere.update.textWeb')}
        actions={
          <Button size="large" onClick={() => window.location.reload()}>
            {t('common.refresh')}
          </Button>
        }
        links={otherWays}
      />
    );
  const updater = state?.phase === 'disabled' ? null : state;
  const checking = updater?.phase === 'checking';
  return (
    <E2eeStep
      testId="e2ee-update-lody"
      title={t('e2ee.team.updateClient')}
      text={t('e2ee.openHere.update.text', { workspace })}
      note={updater?.phase === 'up_to_date' && t('settings.about.upToDate')}
      actions={
        !updater ? (
          <Button
            size="large"
            onClick={() => void openExternalUrl(getDownloadPageUrl(i18n?.resolvedLanguage))}
          >
            {t('e2ee.team.downloadDesktop')}
          </Button>
        ) : updater.phase === 'downloaded' ? (
          <Button size="large" disabled={isInstalling} onClick={() => void install()}>
            {isInstalling && <Spinner size="small" label={null} />}
            {t('settings.about.updateAndRestart')}
          </Button>
        ) : (
          updater.phase !== 'downloading' && (
            <Button size="large" disabled={checking} onClick={() => void checkForUpdates()}>
              {checking && <Spinner size="small" label={null} />}
              {t('settings.about.checkForUpdates')}
            </Button>
          )
        )
      }
      links={otherWays}
    >
      {updater?.phase === 'downloading' && (
        <E2eeWaitingLine>
          {t('settings.about.downloading', { percent: String(Math.round(updater.percent ?? 0)) })}
        </E2eeWaitingLine>
      )}
      {updater?.phase === 'error' && (
        <E2eeProblemLine>{t('settings.about.updateError')}</E2eeProblemLine>
      )}
    </E2eeStep>
  );
}
