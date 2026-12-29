import type { ReactNode } from 'react';
import { CheckCircle2, CircleAlert, GitBranch, MessageSquare } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { CarbonInProgress } from '../icons/carbon-in-progress';
import { withClassName } from '../lib/stylex';
import { PullRequestBadge, type SessionPullRequestView } from './pull-request-badge';
import { themeColors } from '../tokens/theme-colors.stylex';

export type SessionRowStatus = 'idle' | 'working' | 'completed' | 'needs_attention' | 'error';

export type SessionListRowData = {
  id: string;
  title: string;
  status?: SessionRowStatus;
  unread?: boolean;
  projectLabel?: string;
  branch?: string;
  updatedLabel?: string;
  pr?: SessionPullRequestView;
  indent?: number;
};

export interface SessionListRowProps {
  session: SessionListRowData;
  selected?: boolean;
  showProject?: boolean;
  showBranch?: boolean;
  onSelect?: (id: string) => void;
  trailingSlot?: ReactNode;
  className?: string;
}

const styles = stylex.create({
  row: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
    minHeight: '32px',
    borderWidth: 0,
    borderRadius: radius.small,
    paddingInline: space[2],
    paddingBlock: space[1],
    backgroundColor: {
      default: 'transparent',
      ':hover': themeColors.sidebarHover,
    },
    color: themeColors.sidebarRowForeground,
    textAlign: 'left',
    cursor: 'pointer',
  },
  rowSelected: {
    backgroundColor: {
      default: themeColors.sidebarSelection,
      ':hover': themeColors.sidebarSelection,
    },
    color: themeColors.sidebarSelectionForeground,
  },
  main: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
    flexGrow: 1,
  },
  topLine: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  title: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 400,
  },
  titleUnread: {
    fontWeight: 600,
    color: colors.label,
  },
  unreadDot: {
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    backgroundColor: colors.accent,
    flexShrink: 0,
  },
  metaLine: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: '11px',
    color: themeColors.sidebarForegroundMuted,
    overflow: 'hidden',
  },
  metaPiece: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '3px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  trailing: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 0,
  },
  updated: {
    fontSize: '11px',
    color: themeColors.sidebarForegroundMuted,
    fontVariantNumeric: 'tabular-nums',
  },
  glyph14: { width: '14px', height: '14px', flexShrink: 0 },
  glyph11: { width: '11px', height: '11px', flexShrink: 0 },
  workingInk: { color: themeColors.statusInfo },
  successInk: { color: themeColors.statusSuccess },
  warnInk: { color: themeColors.statusWarning },
  errorInk: { color: themeColors.statusDanger },
  mutedInk: { color: themeColors.sidebarForegroundMuted },
});

function StatusGlyph({ status }: { status?: SessionRowStatus }) {
  if (status === 'working') {
    return (
      <CarbonInProgress {...stylex.props(styles.glyph14, styles.workingInk)} aria-hidden="true" />
    );
  }
  if (status === 'completed') {
    return <CheckCircle2 {...stylex.props(styles.glyph14, styles.successInk)} aria-hidden="true" />;
  }
  if (status === 'needs_attention') {
    return <CircleAlert {...stylex.props(styles.glyph14, styles.warnInk)} aria-hidden="true" />;
  }
  if (status === 'error') {
    return <CircleAlert {...stylex.props(styles.glyph14, styles.errorInk)} aria-hidden="true" />;
  }
  return <MessageSquare {...stylex.props(styles.glyph14, styles.mutedInk)} aria-hidden="true" />;
}

export function SessionListRow({
  session,
  selected = false,
  showProject = false,
  showBranch = false,
  onSelect,
  trailingSlot,
  className,
}: SessionListRowProps) {
  const showMetaLine =
    (showProject && Boolean(session.projectLabel)) || (showBranch && Boolean(session.branch));

  return (
    <button
      type="button"
      onClick={() => onSelect?.(session.id)}
      {...withClassName(stylex.props(styles.row, selected && styles.rowSelected), className)}
      style={session.indent ? { paddingInlineStart: `${8 + session.indent * 14}px` } : undefined}
    >
      <div {...stylex.props(styles.main)}>
        <div {...stylex.props(styles.topLine)}>
          <StatusGlyph status={session.status} />
          <span {...stylex.props(styles.title, session.unread && styles.titleUnread)}>
            {session.title}
          </span>
          {session.unread ? <span {...stylex.props(styles.unreadDot)} aria-hidden="true" /> : null}
        </div>

        {showMetaLine ? (
          <div {...stylex.props(styles.metaLine)}>
            {showProject && session.projectLabel ? (
              <span {...stylex.props(styles.metaPiece)}>{session.projectLabel}</span>
            ) : null}
            {showBranch && session.branch ? (
              <span {...stylex.props(styles.metaPiece)}>
                <GitBranch {...stylex.props(styles.glyph11)} aria-hidden="true" />
                {session.branch}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div {...stylex.props(styles.trailing)}>
        {session.pr ? <PullRequestBadge pr={session.pr} size="sm" /> : null}
        {session.updatedLabel ? (
          <span {...stylex.props(styles.updated)}>{session.updatedLabel}</span>
        ) : null}
        {trailingSlot}
      </div>
    </button>
  );
}
