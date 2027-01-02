import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, space, text } from '@lody/ui/tokens/scales.stylex';

const styles = stylex.create({
  // As tall as the button that was here, so no row below moves.
  root: { display: 'flex', alignItems: 'center', gap: space[3], minHeight: control.small },
  status: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
});

/** Stands in for the action of the agents' row once access is approved. `onCheck` only when
 * nothing checks by itself any more. */
export function E2eeAgentStart({ onCheck }: { onCheck?: () => void }) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.root)}>
      <span role="status" {...stylex.props(styles.status)}>
        {!onCheck && <Spinner size="small" label={null} />}
        {t(onCheck ? 'e2ee.localAgent.late' : 'e2ee.localAgent.starting')}
      </span>
      {onCheck && (
        <Button size="small" variant="secondary" onClick={onCheck}>
          {t('e2ee.action.check')}
        </Button>
      )}
    </div>
  );
}
