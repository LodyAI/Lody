import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import { generateWorkspaceSlug } from '@/lib/workspace';

const styles = stylex.create({
  // Taller than the label beside it, whose row must not grow when this appears.
  button: { minWidth: 0, flexShrink: 1, marginBlock: `calc(-1 * ${space[1]})` },
  label: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
});

/** Returns to the handle made from the workspace's name, and says which one that is. */
export function WorkspaceSlugSuggestion({
  workspaceName,
  disabled,
  onUse,
}: {
  workspaceName: string;
  disabled?: boolean;
  onUse: () => void;
}) {
  const { t } = useTranslation();
  const slug = generateWorkspaceSlug(workspaceName);
  if (!slug) return null;
  const label = t('organization.workspaceSlugUse', { slug });
  return (
    <Button
      type="button"
      size="mini"
      variant="ghost"
      title={label}
      disabled={disabled}
      xstyle={styles.button}
      onClick={onUse}
    >
      <span {...stylex.props(styles.label)}>{label}</span>
    </Button>
  );
}
