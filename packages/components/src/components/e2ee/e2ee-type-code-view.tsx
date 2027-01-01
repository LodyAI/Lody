import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { E2eeCodeEntry } from './e2ee-code-entry';
import { E2eeStep } from './e2ee-step';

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
