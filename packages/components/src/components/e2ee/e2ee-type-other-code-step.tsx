import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { control } from '@lody/ui/tokens/scales.stylex';
import { E2eeTypeCodeView } from './e2ee-type-code-view';

const styles = stylex.create({
  again: { width: '100%' },
  later: { height: control.large },
});

/** Takes the text version of the other screen's QR code. */
export function E2eeTypeOtherCodeStep({
  onCode,
  onEdit,
  onScan,
  onAgain,
  busy,
  error,
}: {
  onCode: (code: string) => void;
  /** The last answer no longer applies. */
  onEdit: () => void;
  onScan: () => void;
  /** The last code may still be right: only the answer did not arrive. */
  onAgain?: () => void;
  busy: boolean;
  /** What the host answered about the last code, already translated. */
  error?: string;
}) {
  const { t } = useTranslation();
  return (
    <E2eeTypeCodeView
      title={t('e2ee.openHere.type.title')}
      text={t('e2ee.openHere.type.text', { action: t('e2ee.pairCode.showText') })}
      codeTestId="e2ee-scan-join-code"
      onCode={onCode}
      onEdit={onEdit}
      busy={busy}
      error={error}
      onScan={onScan}
      scanTestId="e2ee-scan-join-camera"
      // Last and with its room kept, so it moves nothing that was already there.
      footer={
        onAgain ? (
          <Button
            size="large"
            xstyle={styles.again}
            data-testid="e2ee-scan-join-retry"
            onClick={onAgain}
          >
            {t('e2ee.letIn.partial.again')}
          </Button>
        ) : (
          <div {...stylex.props(styles.later)} />
        )
      }
    />
  );
}
