import * as stylex from '@stylexjs/stylex';
import type { ComponentProps } from 'react';
import { Button } from '@lody/ui/button';
import { control, space } from '@lody/ui/tokens/scales.stylex';

const styles = stylex.create({
  button: {
    flexShrink: 1,
    height: 'auto',
    minWidth: 0,
    maxWidth: '100%',
    paddingBlock: space[1],
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
  },
  small: { minHeight: control.small },
  medium: { minHeight: control.medium },
  large: { minHeight: control.large },
});

/** A button that says a workspace's name. A long name takes more lines instead of leaving
 * the screen. */
export function E2eeNamedButton({
  size,
  xstyle,
  ...props
}: Omit<ComponentProps<typeof Button>, 'size'> & { size: 'small' | 'medium' | 'large' }) {
  return <Button {...props} size={size} xstyle={[styles.button, styles[size], xstyle]} />;
}
