import * as stylex from '@stylexjs/stylex';
import { CircleCheck } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import { WorkspaceSlugSuggestion } from './workspace-slug-suggestion';

const styles = stylex.create({
  row: { display: 'flex', alignItems: 'center', gap: space[1], minWidth: 0 },
  status: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.accent,
  },
  // Alone in the row, its text ends where the field below ends.
  alone: { marginInlineEnd: `calc(-1 * (${space[1]} + ${space[2]}))` },
});

/** Whether the handle is free, in the row of its label: it takes no room of its own. */
export function WorkspaceSlugStatus({
  workspaceName,
  checking,
  available,
  onReset,
}: {
  workspaceName: string;
  checking: boolean;
  available: boolean;
  onReset?: () => void;
}) {
  const { t } = useTranslation();
  const suggesting = !!onReset && !!workspaceName.trim();
  const availableLabel = t('organization.workspaceSlugAvailable', 'Available');
  return (
    <div {...stylex.props(styles.row, !checking && !available && styles.alone)}>
      {onReset && <WorkspaceSlugSuggestion workspaceName={workspaceName} onUse={onReset} />}
      <span role="status" {...stylex.props(styles.status)}>
        {checking ? (
          <Spinner
            size="small"
            label={t('organization.workspaceSlugChecking', 'Checking availability…')}
          />
        ) : available ? (
          <>
            {/* The suggested handle needs the room of the word. */}
            <CircleCheck
              size={14}
              role={suggesting ? 'img' : undefined}
              aria-hidden={!suggesting}
              aria-label={suggesting ? availableLabel : undefined}
            />
            {!suggesting && availableLabel}
          </>
        ) : null}
      </span>
    </div>
  );
}
