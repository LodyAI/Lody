import type { ReactNode } from 'react';
import { CheckCircle2, CircleAlert, Clock3, ExternalLink, GitBranch } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { withClassName } from '../lib/stylex';
import { MarkdownView } from '../markdown/markdown-view';
import { PullRequestBadge, type SessionPullRequestView } from './pull-request-badge';
import { themeColors } from '../tokens/theme-colors.stylex';

export type PullRequestCheckStatus = 'pass' | 'fail' | 'pending';

export type PullRequestCheckItem = {
  name: string;
  status: PullRequestCheckStatus;
  detail?: string;
};

export interface PullRequestSummaryViewProps {
  pr: SessionPullRequestView;
  title: string;
  author: string;
  baseBranch: string;
  headBranch: string;
  additions: number;
  deletions: number;
  changedFilesCount: number;
  bodyMarkdown?: string;
  checks?: readonly PullRequestCheckItem[];
  onOpenExternal?: () => void;
  actions?: ReactNode;
  className?: string;
}

const styles = stylex.create({
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    padding: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.label,
  },
  header: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[3],
  },
  titleBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 0,
  },
  titleRow: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[2],
  },
  title: {
    margin: 0,
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    fontWeight: 600,
    color: colors.label,
    textWrap: 'balance',
  },
  metaRow: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[2],
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  branchPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    borderRadius: radius.mini,
    backgroundColor: colors.wellBackground,
    paddingInline: space[1.5],
    paddingBlock: '2px',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: '11px',
    color: colors.label,
  },
  stats: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontVariantNumeric: 'tabular-nums',
  },
  added: { color: themeColors.codeAdded },
  removed: { color: themeColors.codeRemoved },
  checksList: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    paddingTop: space[3],
  },
  checkRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    fontSize: text.subheadlineSize,
  },
  checkLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  checkDetail: {
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
  },
  passIcon: { width: '14px', height: '14px', color: themeColors.statusSuccess, flexShrink: 0 },
  failIcon: { width: '14px', height: '14px', color: themeColors.statusDanger, flexShrink: 0 },
  pendingIcon: { width: '14px', height: '14px', color: themeColors.statusWarning, flexShrink: 0 },
  glyph12: { width: '12px', height: '12px', flexShrink: 0 },
  actionsRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
  },
});

export function PullRequestSummaryView({
  pr,
  title,
  author,
  baseBranch,
  headBranch,
  additions,
  deletions,
  changedFilesCount,
  bodyMarkdown,
  checks = [],
  onOpenExternal,
  actions,
  className,
}: PullRequestSummaryViewProps) {
  const { t } = useTranslation();
  return (
    <div {...withClassName(stylex.props(styles.card), className)}>
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.titleBlock)}>
          <div {...stylex.props(styles.titleRow)}>
            <PullRequestBadge pr={pr} size="md" />
            <h3 {...stylex.props(styles.title)}>{title}</h3>
          </div>
          <div {...stylex.props(styles.metaRow)}>
            <span>{author}</span>
            <span {...stylex.props(styles.branchPill)}>
              <GitBranch {...stylex.props(styles.glyph12)} aria-hidden="true" />
              {headBranch} → {baseBranch}
            </span>
            <span {...stylex.props(styles.stats)}>
              <span {...stylex.props(styles.added)}>+{additions}</span>
              <span {...stylex.props(styles.removed)}>-{deletions}</span>
              <span>
                ·{' '}
                {t('sessions.fileProvider.fileCount', '{{count}} files', {
                  count: changedFilesCount,
                })}
              </span>
            </span>
          </div>
        </div>
        <div {...stylex.props(styles.actionsRow)}>
          {actions}
          {onOpenExternal ? (
            <Button type="button" variant="secondary" size="small" onClick={onOpenExternal}>
              <ExternalLink {...stylex.props(styles.glyph12)} aria-hidden="true" />
              GitHub
            </Button>
          ) : null}
        </div>
      </div>

      {bodyMarkdown ? <MarkdownView text={bodyMarkdown} size="sm" /> : null}

      {checks.length > 0 ? (
        <div {...stylex.props(styles.checksList)}>
          {checks.map((check) => (
            <div key={check.name} {...stylex.props(styles.checkRow)}>
              <span {...stylex.props(styles.checkLeft)}>
                {check.status === 'pass' ? (
                  <CheckCircle2 {...stylex.props(styles.passIcon)} aria-hidden="true" />
                ) : check.status === 'fail' ? (
                  <CircleAlert {...stylex.props(styles.failIcon)} aria-hidden="true" />
                ) : (
                  <Clock3 {...stylex.props(styles.pendingIcon)} aria-hidden="true" />
                )}
                <span>{check.name}</span>
              </span>
              {check.detail ? (
                <Badge
                  tone={
                    check.status === 'pass'
                      ? 'success'
                      : check.status === 'fail'
                        ? 'danger'
                        : 'neutral'
                  }
                >
                  {check.detail}
                </Badge>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
