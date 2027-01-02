import * as stylex from '@stylexjs/stylex';
import { Check } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';

const styles = stylex.create({
  row: { display: 'flex', alignItems: 'center', gap: space[1], minWidth: 0 },
  // Taller than the label beside it, whose row must not grow when this appears.
  reset: { marginBlock: `calc(-1 * ${space[1]})` },
  // Keeps its width without an icon, so the button beside it stays where it is.
  icon: { display: 'inline-flex', justifyContent: 'center', width: '16px', flexShrink: 0 },
  status: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  available: { color: colors.success },
  /** Read by screen readers only. */
  hidden: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
});

/** Whether the handle is free, in the row of its label: it takes no room of its own. */
export function WorkspaceSlugStatus({
  checking,
  available,
  disabled,
  onReset,
}: {
  checking: boolean;
  available: boolean;
  disabled?: boolean;
  /** Returns to the handle suggested from the name; absent while that one is in use. */
  onReset?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.row)}>
      {onReset && (
        <Button
          type="button"
          size="mini"
          variant="ghost"
          disabled={disabled}
          xstyle={styles.reset}
          onClick={onReset}
        >
          {t('organization.workspaceSlugReset', 'Use suggestion')}
        </Button>
      )}
      <span
        role="status"
        {...stylex.props(styles.status, available && !checking && styles.available)}
      >
        {(onReset || checking || available) && (
          <span {...stylex.props(styles.icon)} aria-hidden="true">
            {checking ? (
              <Spinner size="small" label={null} />
            ) : available ? (
              <Check size={13} strokeWidth={2} />
            ) : null}
          </span>
        )}
        {checking ? (
          <span {...stylex.props(styles.hidden)}>
            {t('organization.workspaceSlugChecking', 'Checking availability…')}
          </span>
        ) : available ? (
          // Beside the button there is no room for the word in every language.
          <span {...stylex.props(onReset && styles.hidden)}>
            {t('organization.workspaceSlugAvailable', 'Available')}
          </span>
        ) : null}
      </span>
    </div>
  );
}
