import * as stylex from '@stylexjs/stylex';
import { Eye, MonitorOff } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useNameList } from '@/hooks/use-name-list';
import type { RecoveryPlan } from '../settings/e2ee/recovery-port';

const styles = stylex.create({
  details: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gap: space[6],
    paddingBlockEnd: space[2],
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    textWrap: 'pretty',
    overflowWrap: 'anywhere',
  },
  scope: {
    display: 'grid',
    gridTemplateColumns: 'fit-content(40%) minmax(0, 1fr)',
    alignItems: 'baseline',
    columnGap: space[4],
    rowGap: space[2],
    paddingBlock: space[3],
    paddingInline: space[4],
    backgroundColor: colors.secondaryBackground,
    borderRadius: radius.medium,
  },
  panes: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' },
  pane: { gridArea: '1 / 1', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' },
  warnings: {
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    alignContent: 'space-around',
    columnGap: space[3],
    rowGap: space[4],
  },
  inactive: { visibility: 'hidden' },
  marker: {
    display: 'grid',
    placeItems: 'center',
    height: text.bodyLeading,
    width: text.bodyLeading,
  },
  point: { display: 'grid', gap: space[1] },
  label: {
    color: colors.label,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
  },
});

/** Keep the scope in sight while the person reviews the change and sets up a passkey. */
export function E2eeReplacementDetails({
  plan,
  passkey,
}: {
  plan: RecoveryPlan;
  passkey?: { confirming: boolean; steps: ReactNode };
}) {
  const { t } = useTranslation();
  const listed = useNameList();
  const { covered, uncovered } = plan;
  return (
    <div {...stylex.props(styles.details)}>
      <span {...stylex.props(styles.scope)}>
        <span>{t('e2ee.recoverySetup.replace.included')}</span>
        <span {...stylex.props(styles.label)}>
          {covered.length > 0 && covered.every(({ status }) => status.kind !== 'unknown')
            ? listed(covered)
            : t('e2ee.recoverySetup.replace.onDevice')}
        </span>
        {uncovered.length > 0 && (
          <>
            <span>{t('e2ee.recoverySetup.replace.unchanged')}</span>
            <span {...stylex.props(styles.label)}>{listed(uncovered)}</span>
          </>
        )}
      </span>
      {/* Both translations size the same grid cell. Only the current instructions are readable. */}
      <div {...stylex.props(styles.panes)}>
        <span
          inert={passkey?.confirming}
          {...stylex.props(styles.pane, styles.warnings, passkey?.confirming && styles.inactive)}
        >
          <span {...stylex.props(styles.marker)}>
            <MonitorOff size={16} aria-hidden="true" />
          </span>
          <span {...stylex.props(styles.point)}>
            <span {...stylex.props(styles.label)}>{t('e2ee.recoverySetup.replace.access')}</span>
            {t('e2ee.recoverySetup.replace.old')}
          </span>
          <span {...stylex.props(styles.marker)}>
            <Eye size={16} aria-hidden="true" />
          </span>
          <span {...stylex.props(styles.point)}>
            <span {...stylex.props(styles.label)}>{t('e2ee.recoverySetup.replace.history')}</span>
            {t('e2ee.recoverySetup.replace.readable')}
          </span>
        </span>
        {passkey && (
          <div
            inert={!passkey.confirming}
            {...stylex.props(styles.pane, !passkey.confirming && styles.inactive)}
          >
            {passkey.steps}
          </div>
        )}
      </div>
    </div>
  );
}
