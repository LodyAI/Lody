import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';

const styles = stylex.create({
  // One line fits in the gap before the next group, so an error moves nothing.
  error: {
    margin: 0,
    minHeight: text.footnoteLeading,
    marginBlockEnd: `calc(-1 * ${text.footnoteLeading})`,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.destructive,
    overflowWrap: 'anywhere',
  },
});

/** What is wrong with the handle, below its field. */
export function WorkspaceSlugHint({ id, error }: { id: string; error: string | null }) {
  const { t } = useTranslation();
  return (
    <p id={id} role="alert" {...stylex.props(styles.error)}>
      {error && t(`organization.workspaceSlugError.${error}`)}
    </p>
  );
}
