import { cn } from '@lody/views/lib/cn';
import { createContext, type ReactNode, useContext, useMemo, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { RAIL_HEADER_STYLE } from '@/ui/window-drag-region';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { WORKSPACE_FRAME_CSS } from '@/lib/workspace-frame';
import { DocumentStyle } from './document-style';

const styles = stylex.create({
  pageHeader: {
    paddingLeft: space[2],
    columnGap: space[2],
    minHeight: 0,
    borderBottomWidth: 0,
    marginTop: 0,
    marginBottom: space[1],
  },
  firstRow: { paddingTop: 0 },
  pageTitle: {
    marginBlock: 0,
    fontSize: text.subheadlineSize,
    fontWeight: 500,
    lineHeight: text.subheadlineLeading,
    letterSpacing: 'normal',
    color: colors.label,
  },
  toolbarHost: {
    pointerEvents: 'none',
    position: 'absolute',
    insetInlineStart: 0,
    top: 0,
    zIndex: 22,
  },
  contents: { display: 'contents' },
  columns: { flexDirection: 'row' },
  /**
   * The content area is separated from the window ground by a thin rim rather than
   * floating in a wide gutter. The left edge still anchors directly to a visible
   * sidebar; the shared frame supplies the outer spacing.
   */
  card: {
    display: 'flex',
    minWidth: 'calc(var(--spacing) * 0)',
    width: '100%',
    flex: 1,
    flexDirection: 'column',
    overflow: 'hidden',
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

// The toolbar is portalled out of the sliding (and sometimes inert) list.
export type RailHeaderMode = 'list' | 'collapsed' | 'page';
export const RailHeaderContext = createContext<{
  host: HTMLElement;
  mode: RailHeaderMode;
  todayFirst: boolean;
} | null>(null);

export function useRailPageHeader() {
  const rail = useContext(RailHeaderContext);
  return rail
    ? {
        header: [RAIL_HEADER_STYLE, styles.pageHeader],
        todayFirst: rail.todayFirst,
        title: styles.pageTitle,
        firstRow: styles.firstRow,
      }
    : null;
}

/** Keep the React tree stable when entering Zen or compact mode. Only the desktop
 * rail groups the list, pinned column and current page in one rounded clip. */
export function WorkspaceColumns({
  shared,
  mode = 'list',
  todayFirst = false,
  children,
}: {
  shared: boolean;
  mode?: RailHeaderMode;
  todayFirst?: boolean;
  children: ReactNode;
}) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const toolbar = useMemo(
    () => (shared && host ? { host, mode, todayFirst } : null),
    [host, mode, shared, todayFirst]
  );
  return (
    <div
      className={
        shared
          ? cn('lody-workspace-card', stylex.props(styles.card, styles.columns).className)
          : stylex.props(styles.contents).className
      }
      data-workspace-columns={shared ? '' : undefined}
    >
      <RailHeaderContext.Provider value={toolbar}>{children}</RailHeaderContext.Provider>
      {/* Electron applies overlapping app regions in DOM order. The controls'
          no-drag areas must follow every pane's window drag strip. */}
      {shared ? <div ref={setHost} {...stylex.props(styles.toolbarHost)} /> : null}
    </div>
  );
}
