import { CheckCircle2, FolderGit2, GitBranch, Laptop } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Separator } from '@lody/ui/separator';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { WorktreeIcon } from '../icons/worktree-icon';
import { withClassName } from '../lib/stylex';
import { PullRequestBadge, type SessionPullRequestView } from './pull-request-badge';
import { themeColors } from '../tokens/theme-colors.stylex';

export type SessionInfoCardData = {
  title: string;
  repository?: string;
  branch?: string;
  isWorktree?: boolean;
  machineName?: string;
  machineOnline?: boolean;
  pr?: SessionPullRequestView;
  ciLabel?: string;
  additions?: number;
  deletions?: number;
  updatedLabel?: string;
};

export interface SessionInfoCardProps {
  info: SessionInfoCardData;
  className?: string;
}

const styles = stylex.create({
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.popover,
    color: colors.label,
    minWidth: '240px',
  },
  title: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
  },
  rows: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
  metaRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  metaLeft: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  mono: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: '11px',
    color: colors.label,
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    fontSize: text.captionSize,
  },
  diffStats: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontVariantNumeric: 'tabular-nums',
  },
  added: { color: themeColors.codeAdded },
  removed: { color: themeColors.codeRemoved },
  ciRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    color: themeColors.statusSuccess,
  },
  glyph14: { width: '14px', height: '14px', flexShrink: 0, color: colors.secondaryLabel },
  glyph12: { width: '12px', height: '12px', flexShrink: 0 },
  dotOnline: {
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    backgroundColor: themeColors.statusSuccess,
    flexShrink: 0,
  },
});

export function SessionInfoCard({ info, className }: SessionInfoCardProps) {
  const hasDiff = (info.additions ?? 0) > 0 || (info.deletions ?? 0) > 0;

  return (
    <div {...withClassName(stylex.props(styles.card), className)}>
      <div {...stylex.props(styles.title)}>{info.title}</div>

      <div {...stylex.props(styles.rows)}>
        {info.repository ? (
          <div {...stylex.props(styles.metaRow)}>
            <span {...stylex.props(styles.metaLeft)}>
              <FolderGit2 {...stylex.props(styles.glyph14)} aria-hidden="true" />
              <span {...stylex.props(styles.mono)}>{info.repository}</span>
            </span>
          </div>
        ) : null}

        {info.branch ? (
          <div {...stylex.props(styles.metaRow)}>
            <span {...stylex.props(styles.metaLeft)}>
              {info.isWorktree ? (
                <WorktreeIcon {...stylex.props(styles.glyph14)} aria-hidden="true" />
              ) : (
                <GitBranch {...stylex.props(styles.glyph14)} aria-hidden="true" />
              )}
              <span {...stylex.props(styles.mono)}>{info.branch}</span>
            </span>
          </div>
        ) : null}

        {info.machineName ? (
          <div {...stylex.props(styles.metaRow)}>
            <span {...stylex.props(styles.metaLeft)}>
              <Laptop {...stylex.props(styles.glyph14)} aria-hidden="true" />
              <span>{info.machineName}</span>
            </span>
            {info.machineOnline !== false ? (
              <span {...stylex.props(styles.dotOnline)} aria-hidden="true" />
            ) : null}
          </div>
        ) : null}
      </div>

      {info.pr || info.ciLabel || hasDiff ? (
        <>
          <Separator />
          <div {...stylex.props(styles.footer)}>
            <span {...stylex.props(styles.metaLeft)}>
              {info.pr ? <PullRequestBadge pr={info.pr} size="sm" /> : null}
              {info.ciLabel ? (
                <span {...stylex.props(styles.ciRow)}>
                  <CheckCircle2 {...stylex.props(styles.glyph12)} aria-hidden="true" />
                  {info.ciLabel}
                </span>
              ) : null}
            </span>
            {hasDiff ? (
              <span {...stylex.props(styles.diffStats)}>
                {info.additions ? (
                  <span {...stylex.props(styles.added)}>+{info.additions}</span>
                ) : null}
                {info.deletions ? (
                  <span {...stylex.props(styles.removed)}>-{info.deletions}</span>
                ) : null}
              </span>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
