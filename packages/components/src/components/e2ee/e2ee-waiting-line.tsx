import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as type } from '@lody/ui/tokens/scales.stylex';

const styles = stylex.create({
  line: {
    margin: 0,
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    color: colors.secondaryLabel,
  },
});

/** What a step is waiting for, while there is nothing to do here. */
export function E2eeWaitingLine({ children }: { children: ReactNode }) {
  return (
    <p role="status" {...stylex.props(styles.line)}>
      <Spinner size="small" label={null} />
      {children}
    </p>
  );
}
