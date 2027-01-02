import * as stylex from '@stylexjs/stylex';
import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Checkbox } from '@lody/ui/checkbox';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';

const styles = stylex.create({
  list: {
    margin: 0,
    padding: space[1],
    listStyle: 'none',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.trayBackground,
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    minHeight: control.large,
    paddingInline: space[2],
    borderRadius: radius.small,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.label,
  },
  choice: {
    cursor: 'pointer',
    backgroundColor: { default: null, ':hover': colors.wellBackground },
  },
  // In line with the boxes of the rows that can be unticked.
  fixed: {
    display: 'flex',
    justifyContent: 'center',
    flexShrink: 0,
    width: field.boxSize,
    color: colors.secondaryLabel,
  },
  name: { flexGrow: 1, minWidth: 0, overflowWrap: 'anywhere' },
  note: {
    flexShrink: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
});

/** What a device asks to open. The workspace it asked from cannot be unticked. */
export function E2eeWorkspacesToApprove({
  workspaces,
  requiredId,
  isTicked,
  onToggle,
  disabled,
  testId,
}: {
  workspaces: readonly { workspaceId: string; name: string }[];
  requiredId?: string;
  isTicked: (workspaceId: string) => boolean;
  onToggle: (workspaceId: string, ticked: boolean) => void;
  disabled?: boolean;
  testId?: string;
}) {
  const { t } = useTranslation();
  return (
    <ul data-testid={testId} {...stylex.props(styles.list)}>
      {workspaces.map(({ workspaceId, name }) => (
        <li key={workspaceId}>
          {workspaceId === requiredId ? (
            <div {...stylex.props(styles.row)}>
              <span {...stylex.props(styles.fixed)}>
                <Check size={14} aria-hidden="true" />
              </span>
              <span {...stylex.props(styles.name)}>{name}</span>
              <span {...stylex.props(styles.note)}>{t('e2ee.auto.requestedHere')}</span>
            </div>
          ) : (
            <label {...stylex.props(styles.row, styles.choice)}>
              <Checkbox
                checked={isTicked(workspaceId)}
                disabled={disabled}
                aria-label={name}
                data-workspace-id={workspaceId}
                onCheckedChange={(ticked) => onToggle(workspaceId, ticked === true)}
              />
              <span {...stylex.props(styles.name)}>{name}</span>
            </label>
          )}
        </li>
      ))}
    </ul>
  );
}
