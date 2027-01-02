import { useTranslation } from 'react-i18next';
import { Field } from '@lody/ui/field';
import { Input } from '@lody/ui/input';

/** The prompt count is said before any system sheet, so a second one reads as expected. */
export function RecoveryPasskeyField({
  adding,
  label,
  onChange,
}: {
  adding: boolean;
  label: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <Field.Root>
      <Field.Label>{t('e2ee.recovery.passkeyNameLabel')}</Field.Label>
      <Input
        size="large"
        value={label}
        maxLength={64}
        onChange={(event) => onChange(event.target.value)}
      />
      <Field.Description data-testid="e2ee-passkey-prompts">
        {t(adding ? 'e2ee.recovery.passkeyPromptsAdd' : 'e2ee.recovery.passkeyPromptsCreate')}
      </Field.Description>
    </Field.Root>
  );
}
