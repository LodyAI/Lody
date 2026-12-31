import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { control } from '@lody/ui/tokens/scales.stylex';
import { E2eeCodeEntry } from './e2ee-code-entry';
import { E2eeStep } from './e2ee-step';

const styles = stylex.create({
  again: { width: '100%' },
  later: { height: control.large },
});

/** Shared typed-code entry step used on full pages and inside approval dialogs. */
export function E2eeTypeCodeView({
  dialog = false,
  autoFocus = true,
  title,
  text,
  codeTestId,
  defaultValue,
  onEdit,
  onCode,
  busy,
  error,
  before,
  guide,
  actions,
  links,
  footer,
  onScan,
  scanTestId,
}: {
  dialog?: boolean;
  autoFocus?: boolean;
  title: string;
  text?: string;
  codeTestId: string;
  defaultValue?: string;
  onEdit: (text: string) => void;
  onCode: (code: string) => void;
  busy: boolean;
  error?: string | null;
  before?: ReactNode;
  guide?: ReactNode;
  actions?: ReactNode;
  links?: ReactNode;
  footer?: ReactNode;
  onScan?: () => void;
  scanTestId?: string;
}) {
  const { t } = useTranslation();
  return (
    <E2eeStep
      dialog={dialog}
      typing
      title={title}
      text={text}
      actions={actions}
      footer={footer}
      links={
        (links || onScan) && (
          <>
            {links}
            {onScan && (
              <Button variant="ghost" size="small" data-testid={scanTestId} onClick={onScan}>
                {t('e2ee.letIn.scan')}
              </Button>
            )}
          </>
        )
      }
    >
      {before}
      <E2eeCodeEntry
        testId={codeTestId}
        defaultValue={defaultValue}
        onEdit={onEdit}
        onCode={onCode}
        busy={busy}
        error={error}
        autoFocus={autoFocus}
      />
      {guide}
    </E2eeStep>
  );
}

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
