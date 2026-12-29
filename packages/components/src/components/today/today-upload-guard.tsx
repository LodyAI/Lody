import { useBlocker, useRouter } from '@tanstack/react-router';
import { useContext, useEffect, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { TodayEditorContext } from './editor/today-editor-context';

const NO_UPLOADS = () => () => {};
const ZERO = () => 0;

/**
 * Asks before the window closes, reloads or navigates away while images are
 * still on their way into Today: they live only in this surface until stored.
 */
export function TodayUploadGuard() {
  const { t } = useTranslation();
  const controller = useContext(TodayEditorContext);
  const uploads = controller?.uploads;
  const pending = useSyncExternalStore(
    uploads?.subscribe ?? NO_UPLOADS,
    uploads ? () => uploads.count : ZERO
  );
  useEffect(() => {
    if (pending === 0) return undefined;
    const confirmLeave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', confirmLeave);
    return () => window.removeEventListener('beforeunload', confirmLeave);
  }, [pending]);
  // Surfaces without a router (stories, the standalone window's tests) keep the unload guard only.
  const router = useRouter({ warn: false });
  return router && pending > 0 ? (
    <TodayUploadNavigationBlock
      message={t(
        'today.upload.leave',
        'Images are still uploading and will be lost if you leave. Leave anyway?'
      )}
    />
  ) : null;
}

function TodayUploadNavigationBlock(props: { message: string }) {
  useBlocker({
    shouldBlockFn: () => !window.confirm(props.message),
    enableBeforeUnload: false,
  });
  return null;
}
