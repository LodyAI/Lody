import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import type { E2eeAccountPairingApproval } from '@lody/platform';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as type } from '@lody/ui/tokens/scales.stylex';
import { useRequestedDeviceName } from './e2ee-device-note';
import { E2eeProblemLine } from './e2ee-problem-line';
import { E2eeStep } from './e2ee-step';

const styles = stylex.create({
  list: { margin: 0, padding: 0, listStyle: 'none' },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[2],
    lineHeight: type.bodyLeading,
    color: colors.label,
  },
  name: { flexGrow: 1, minWidth: 0, overflowWrap: 'anywhere' },
  outcome: {
    flexShrink: 0,
    maxWidth: '50%',
    overflowWrap: 'anywhere',
    textAlign: 'end',
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  pending: { color: colors.warning },
});

/** Allowed, but the keys to some workspaces did not get there: which, and another try. */
export function E2eeDevicePartlyLetIn({
  deviceName,
  workspaces,
  result,
  error,
  onAgain,
  onClose,
  againTestId = 'e2ee-let-in-retry',
}: {
  deviceName: string;
  workspaces: readonly { workspaceId: string; name: string }[];
  result: E2eeAccountPairingApproval;
  error?: string | null;
  onAgain: () => void;
  onClose: () => void;
  againTestId?: string;
}) {
  const { t } = useTranslation();
  const requestedName = useRequestedDeviceName();
  const rows = result.workspaces.map(({ workspaceId, outcome }) => ({
    workspaceId,
    outcome,
    name: workspaces.find((item) => item.workspaceId === workspaceId)?.name ?? workspaceId,
  }));
  const pending = rows.filter((row) => row.outcome !== 'admitted');
  const approved = rows.filter((row) => row.outcome === 'admitted');
  const name = requestedName(deviceName);
  return (
    <E2eeStep
      dialog
      title={t('e2ee.letIn.partial.heading')}
      text={
        rows.length === 1
          ? t('e2ee.letIn.partial.title', { name, workspaces: rows[0]!.name })
          : t('e2ee.letIn.partial.summary', { name, count: pending.length, total: rows.length })
      }
      links={
        <Button variant="ghost" size="small" onClick={onClose}>
          {t('common.close')}
        </Button>
      }
      actions={
        <Button data-testid={againTestId} onClick={onAgain}>
          {t('e2ee.letIn.partial.retrySetup')}
        </Button>
      }
    >
      {error && <E2eeProblemLine>{error}</E2eeProblemLine>}
      <ul {...stylex.props(styles.list)}>
        {[...pending, ...approved].map(({ workspaceId, outcome, name }) => (
          <li key={workspaceId} data-outcome={outcome} {...stylex.props(styles.row)}>
            <bdi {...stylex.props(styles.name)}>{name}</bdi>
            <span
              {...stylex.props(styles.outcome, !error && outcome !== 'admitted' && styles.pending)}
            >
              {outcome === 'admitted'
                ? t('e2ee.letIn.partial.approved')
                : outcome === 'awaiting-delivery'
                  ? t('e2ee.letIn.partial.pending')
                  : t('e2ee.letIn.partial.notYet')}
            </span>
          </li>
        ))}
      </ul>
    </E2eeStep>
  );
}
