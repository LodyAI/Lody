import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { E2eeCameraScanView } from './e2ee-camera-scan-view';
import { useCodeCamera } from './use-code-camera';

/** The code “Add a phone” shows first, for a phone that has no Lody yet. */
const installsLody = (text: string) => /^https?:\/\/.+\/download\/?$/i.test(text.trim());

/** Points this new phone's camera at the code another device shows. A wrong code is answered
 * here, with the camera still on. */
export function E2eeScanCodeStep({
  onCode,
  onType,
  onStuck,
  busy,
  error,
  onAgain,
}: {
  onCode: (code: string) => void;
  onType: () => void;
  /** The other device shows no code. */
  onStuck: () => void;
  busy: boolean;
  /** What the host answered about the last code, already translated. */
  error?: string;
  /** The last code may still be right: only the answer did not arrive. */
  onAgain?: () => void;
}) {
  const { t } = useTranslation();
  const camera = useCodeCamera(true, busy, onCode);
  const { unknown } = camera;
  const problem = unknown
    ? t(installsLody(unknown) ? 'e2ee.openHere.code.install' : 'e2ee.letIn.notLody.computer')
    : error;
  return (
    <E2eeCameraScanView
      camera={camera}
      busy={busy}
      problem={problem}
      onType={onType}
      typeTestId="e2ee-scan-join-type"
      onAgain={unknown ? undefined : onAgain}
      againTestId="e2ee-scan-join-retry"
      trailingLinks={
        <Button variant="ghost" size="medium" data-testid="e2ee-scan-join-stuck" onClick={onStuck}>
          {t('e2ee.openHere.noCode')}
        </Button>
      }
    />
  );
}
