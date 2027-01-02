import * as stylex from '@stylexjs/stylex';
import { useState, type ReactNode } from 'react';

const styles = stylex.create({ root: { display: 'contents' } });

/** Leaves the last content in a closing dialog, which can then no longer be used. */
export function KeepWhileClosing({ open, children }: { open: boolean; children: ReactNode }) {
  const [last, setLast] = useState(children);
  if (open && last !== children) setLast(children);
  return (
    <div inert={!open} {...stylex.props(styles.root)}>
      {open ? children : last}
    </div>
  );
}
