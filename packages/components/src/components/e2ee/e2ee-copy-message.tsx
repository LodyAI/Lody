import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Accordion } from '@lody/ui/accordion';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as type } from '@lody/ui/tokens/scales.stylex';
import { CopyCodeButton } from './e2ee-copy-code-button';

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', gap: space[3] },
  secondary: { alignItems: 'flex-start' },
  message: {
    margin: 0,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  draft: {
    padding: space[3],
    backgroundColor: colors.trayBackground,
    borderRadius: radius.medium,
    color: colors.label,
    fontSize: type.bodySize,
    lineHeight: type.bodyLeading,
    textWrap: 'balance',
  },
});

/** A ready message for the person who has to act next, so nobody has to explain Lody. */
export function E2eeCopyMessage({
  message,
  variant = 'secondary',
  collapsible = false,
}: {
  message: string;
  /** `primary` where sending it is the step itself. */
  variant?: 'primary' | 'secondary';
  collapsible?: boolean;
}) {
  const { t } = useTranslation();
  const draft = variant === 'primary' && !collapsible;
  const preview = (
    <blockquote data-text-selectable="" {...stylex.props(styles.message, draft && styles.draft)}>
      {draft ? message : <q>{message}</q>}
    </blockquote>
  );
  return (
    <div {...stylex.props(styles.root, variant === 'secondary' && styles.secondary)}>
      {collapsible ? (
        <Accordion.Root>
          <Accordion.Item>
            <Accordion.Trigger>{t('e2ee.step.previewMessage')}</Accordion.Trigger>
            <Accordion.Panel keepMounted>{preview}</Accordion.Panel>
          </Accordion.Item>
        </Accordion.Root>
      ) : (
        preview
      )}
      <CopyCodeButton
        value={message}
        variant={variant}
        size={variant === 'primary' ? 'large' : 'small'}
        label={t('e2ee.step.copyMessage')}
      />
    </div>
  );
}
