import { lazy, useLayoutEffect, useState, type FunctionComponent } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { BootShell } from './boot-shell';

export function useWorkspaceLayoutReady(ready: boolean) {
  const startup = useRouter({ warn: false })?.options?.context?.startupAssets;
  useLayoutEffect(() => {
    if (ready) startup?.ready();
  }, [ready, startup]);
}

/** Only a mounted consumer can request recovery. An idle import, abandoned
 * render, or layout removed by navigation cannot reload an active document. */
function LayoutImportFailure({ error }: { error: unknown }) {
  const startup = useRouter({ warn: false })?.options?.context?.startupAssets;
  const [result, setResult] = useState<'failed' | 'offline'>();
  const { t } = useTranslation();
  useLayoutEffect(() => {
    if (!startup) return;
    const owner = new AbortController();
    void startup.recover(error, owner.signal).then((outcome) => {
      if (!owner.signal.aborted) setResult(outcome);
    });
    return () => owner.abort();
  }, [error, startup]);

  if (!startup || startup.signal.aborted || result === 'failed') throw error;
  if (result === 'offline') {
    return (
      <BootShell
        status={
          <div role="alert">
            {t('authRecovery.offlineTitle')}
            <button type="button" onClick={() => void startup.refreshAndReload()}>
              {t('errorBoundary.reload')}
            </button>
          </div>
        }
      />
    );
  }
  return <BootShell />;
}

export function lazyWorkspaceLayout<Props extends object>(
  load: () => Promise<{ default: FunctionComponent<Props> }>
) {
  return lazy(() =>
    load().catch((error: unknown) => ({
      default: () => <LayoutImportFailure error={error} />,
    }))
  );
}
