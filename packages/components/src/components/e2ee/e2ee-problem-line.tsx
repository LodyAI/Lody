import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease, text as type } from '@lody/ui/tokens/scales.stylex';

const appear = stylex.keyframes({ from: { opacity: 0 } });

const styles = stylex.create({
  line: {
    margin: 0,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    color: colors.destructive,
    overflowWrap: 'anywhere',
    textWrap: 'pretty',
    animationName: appear,
    animationDuration: duration.regular,
    animationTimingFunction: ease.standard,
  },
});

/** What went wrong with the step it stands in, which can still go on. */
export function E2eeProblemLine({ children }: { children: ReactNode }) {
  return (
    <p role="alert" {...stylex.props(styles.line)}>
      {children}
    </p>
  );
}
