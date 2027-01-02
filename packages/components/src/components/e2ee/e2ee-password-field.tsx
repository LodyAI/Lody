import * as stylex from '@stylexjs/stylex';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { Field } from '@lody/ui/field';
import { PasswordInput } from '@lody/ui/password-input';

const styles = stylex.create({
  notes: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' },
  note: { gridArea: '1 / 1' },
  replaced: { visibility: 'hidden' },
});

/** A recovery password, with what is wrong with it in place of its hint. */
export function E2eePasswordField({
  label,
  hint,
  problem,
  ...input
}: ComponentProps<typeof PasswordInput> & {
  label: string;
  hint?: string;
  problem?: string;
}) {
  const { t } = useTranslation();
  return (
    <Field.Root invalid={problem !== undefined}>
      <Field.Label>{label}</Field.Label>
      <PasswordInput
        size="large"
        labels={{ show: t('e2ee.recovery.passwordShow'), hide: t('e2ee.recovery.passwordHide') }}
        {...input}
      />
      {(hint || problem) && (
        <div {...stylex.props(styles.notes)}>
          {/* A longer hint keeps its room under the problem, so nothing below moves. */}
          {hint && hint !== problem && (
            <div {...stylex.props(styles.note, Boolean(problem) && styles.replaced)}>
              <Field.Description>{hint}</Field.Description>
            </div>
          )}
          {problem && (
            <div {...stylex.props(styles.note)}>
              <Field.Error match role="alert">
                {problem}
              </Field.Error>
            </div>
          )}
        </div>
      )}
    </Field.Root>
  );
}
