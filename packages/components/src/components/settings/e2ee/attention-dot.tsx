import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';

const styles = stylex.create({
  dot: {
    position: 'absolute',
    width: 6,
    height: 6,
    borderRadius: '50%',
    top: 0,
    right: 0,
    backgroundColor: colors.destructive,
  },
});

/** Something behind this icon waits for an answer. Its parent positions it. */
export function AttentionDot({ label }: { label: string }) {
  return <span role="status" aria-label={label} {...stylex.props(styles.dot)} />;
}
