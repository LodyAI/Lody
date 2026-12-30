import { cn } from '@lody/views/lib/cn';
import type { ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { WORKSPACE_FRAME_CSS } from '@/lib/workspace-frame';
import { DocumentStyle } from './document-style';

const styles = stylex.create({
  contents: { display: 'contents' },
  columns: { flexDirection: 'row' },
  /**
   * The content area is separated from the window ground by a thin rim rather than
   * floating in a wide gutter. The left edge still anchors directly to a visible
   * sidebar; the other edges keep one spacing step of shell colour around the page.
   */
  card: {
    display: 'flex',
    minWidth: 'calc(var(--spacing) * 0)',
    width: '100%',
    flex: 1,
    flexDirection: 'column',
    overflow: 'hidden',
    '--lody-frame-gutter': space[1.5],
    '--lody-frame-radius': radius.large,
  },
});

/**
 * The page card of the workspace shell: every page sits in it, inset from the window's
 * ground (the layout root's `bg-sidebar`). Shared by `WebWorkspaceLayout` and the
 * Storybook harness so the story shows the shell instead of a look-alike.
 */
export function WorkspaceCard({
  anchored = true,
  className,
  children,
}: {
  /** False while the sidebar is hidden: the card then keeps a gutter on its left too. */
  anchored?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <>
      <DocumentStyle name="lody-workspace-frame" css={WORKSPACE_FRAME_CSS} />
      <div
        data-workspace-card
        data-anchored={anchored}
        className={cn('lody-workspace-card', stylex.props(styles.card).className, className)}
      >
        {children}
      </div>
    </>
  );
}

/** Keep the React tree stable when entering Zen or compact mode. Only the desktop
 * rail groups the list, pinned column and current page under one rim. */
export function WorkspaceColumns({ shared, children }: { shared: boolean; children: ReactNode }) {
  return (
    <div
      className={
        shared
          ? cn('lody-workspace-card', stylex.props(styles.card, styles.columns).className)
          : stylex.props(styles.contents).className
      }
      data-workspace-columns={shared ? '' : undefined}
    >
      {children}
    </div>
  );
}
