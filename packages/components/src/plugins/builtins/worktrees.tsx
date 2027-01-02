import { useMemo } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import i18next, { type TFunction } from 'i18next';
import {
  defineClientPlugin,
  lodyCommands,
  lodyQueries,
  useLody,
  useLodyCommand,
  useLodyQuery,
  type ProjectPageProps,
  type SessionRef,
  type SessionSummary,
  type WorktreeEntry,
} from '@lody/plugin-sdk/client';
import { Alert, Badge, Button, Table, type BadgeTone, type TableColumn } from '@lody/ui';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';

interface WorktreeRow {
  readonly entry: WorktreeEntry;
  readonly session?: SessionSummary;
}

const styles = stylex.create({
  branchCell: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[1],
    minWidth: 0,
  },
  badgeCluster: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
  },
  sessionTitle: {
    color: colors.label,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  pathText: {
    color: colors.secondaryLabel,
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    wordBreak: 'break-all',
  },
  mutedText: {
    color: colors.tertiaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  actionsCell: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[1.5],
  },
});

function extractPullRequestNumber(url: string): string | null {
  const match = /\/(?:pull|pulls|merge_requests)\/(\d+)(?:[/?#]|$)/i.exec(url);
  return match?.[1] ?? null;
}

function resolveStatusBadge(
  status: SessionSummary['status'],
  t: TFunction
): { readonly tone: BadgeTone; readonly label: string } {
  switch (status) {
    case 'busy':
      return {
        tone: 'running',
        label: t('extensions.worktrees.status.busy', 'Running'),
      };
    case 'waiting':
      return {
        tone: 'warning',
        label: t('extensions.worktrees.status.waiting', 'Waiting'),
      };
    case 'stopped':
      return {
        tone: 'neutral',
        label: t('extensions.worktrees.status.stopped', 'Stopped'),
      };
    case 'idle':
      return {
        tone: 'neutral',
        label: t('extensions.worktrees.status.idle', 'Idle'),
      };
  }
}

function resolvePullRequestBadge(
  pr: SessionSummary['pullRequests'][number],
  t: TFunction
): { readonly tone: BadgeTone; readonly label: string } {
  const number = extractPullRequestNumber(pr.url);
  if (pr.state === 'merged') {
    return {
      tone: 'success',
      label: number
        ? t('extensions.worktrees.prNumber.merged', 'PR #{{number}} · Merged', { number })
        : t('extensions.worktrees.pr.merged', 'PR Merged'),
    };
  }
  if (pr.state === 'closed') {
    return {
      tone: 'neutral',
      label: number
        ? t('extensions.worktrees.prNumber.closed', 'PR #{{number}} · Closed', { number })
        : t('extensions.worktrees.pr.closed', 'PR Closed'),
    };
  }
  if (pr.draft) {
    return {
      tone: 'neutral',
      label: number
        ? t('extensions.worktrees.prNumber.draft', 'PR #{{number}} · Draft', { number })
        : t('extensions.worktrees.pr.draft', 'PR Draft'),
    };
  }
  return {
    tone: 'running',
    label: number
      ? t('extensions.worktrees.prNumber.open', 'PR #{{number}} · Open', { number })
      : t('extensions.worktrees.pr.open', 'PR Open'),
  };
}

function WorktreeArchiveButton({
  rootSession,
  status,
}: {
  readonly rootSession: SessionRef;
  readonly status: SessionSummary['status'] | undefined;
}) {
  const { t } = useTranslation();
  const lody = useLody();
  const archive = useLodyCommand(rootSession, lodyCommands.sessionArchive);
  const disabled = archive.pending || status === 'busy' || status === 'waiting';

  return (
    <Button
      size="mini"
      variant="secondary"
      disabled={disabled}
      onClick={() =>
        void archive
          .mutate(undefined)
          .catch((err: unknown) =>
            lody.ui.toast(err instanceof Error ? err.message : String(err))
          )
      }
    >
      {t('extensions.worktrees.archive', 'Archive')}
    </Button>
  );
}

export function WorktreeManagerPage({ project }: ProjectPageProps) {
  const { t } = useTranslation();
  const lody = useLody();
  const gitState = useLodyQuery(project, lodyQueries.gitState);
  const worktrees = useLodyQuery(project, lodyQueries.worktrees, { limit: 50 });
  const sessionIds = useMemo(
    () =>
      worktrees.status === 'ready'
        ? worktrees.data.items.map((w) => w.rootSession.sessionId)
        : [],
    [worktrees]
  );
  const sessions = useLodyQuery(project, lodyQueries.sessions, { sessionIds });
  const sessionsById = useMemo(() => {
    const byId = new Map<string, SessionSummary>();
    if (sessions.status === 'ready') {
      for (const item of sessions.data.items) {
        byId.set(item.session.sessionId, item);
      }
    }
    return byId;
  }, [sessions]);

  const rows = useMemo<readonly WorktreeRow[]>(() => {
    if (worktrees.status !== 'ready') return [];
    return worktrees.data.items.map((entry) => ({
      entry,
      session: sessionsById.get(entry.rootSession.sessionId),
    }));
  }, [sessionsById, worktrees]);

  if (gitState.status === 'ready' && !gitState.data.hasRepository) {
    return (
      <Alert.Root tone="neutral">
        <Alert.Description>
          {t('extensions.worktrees.noRepository', 'This project has no Git repository attached.')}
        </Alert.Description>
      </Alert.Root>
    );
  }

  if (worktrees.status === 'loading') {
    return <div>{t('extensions.worktrees.loading', 'Loading worktrees…')}</div>;
  }

  if (worktrees.status === 'unavailable') {
    return (
      <Alert.Root tone="warning">
        <Alert.Description>
          {t('extensions.worktrees.unavailable', 'Worktree state is unavailable: {{reason}}.', {
            reason: worktrees.reason,
          })}
        </Alert.Description>
      </Alert.Root>
    );
  }

  if (worktrees.status === 'error') {
    return (
      <Alert.Root tone="danger">
        <Alert.Description>{worktrees.message}</Alert.Description>
      </Alert.Root>
    );
  }

  const baseBranch = gitState.status === 'ready' ? gitState.data.baseBranch : null;

  const columns: readonly TableColumn<WorktreeRow>[] = [
    {
      key: 'branch',
      header: t('extensions.worktrees.branchAndSession', 'Branch & Session'),
      cell: ({ entry, session }) => {
        const branchLabel = entry.branch ?? t('extensions.worktrees.detached', '(detached)');
        const isBaseBranch = Boolean(baseBranch && entry.branch === baseBranch);
        const sessionTitle = session?.title.trim() || entry.rootSession.sessionId.slice(0, 8);
        return (
          <div {...stylex.props(styles.branchCell)}>
            <div {...stylex.props(styles.badgeCluster)}>
              <Badge
                tone={isBaseBranch ? 'success' : 'neutral'}
                data-base-branch={isBaseBranch ? 'true' : undefined}
              >
                {branchLabel}
              </Badge>
              {entry.locked === true ? (
                <Badge tone="warning">
                  {t('extensions.worktrees.lockState.locked', 'locked')}
                </Badge>
              ) : null}
            </div>
            <span {...stylex.props(styles.sessionTitle)}>{sessionTitle}</span>
          </div>
        );
      },
    },
    {
      key: 'status',
      header: t('extensions.worktrees.statusAndChanges', 'Status & Changes'),
      cell: ({ session }) => {
        if (!session) {
          return <span {...stylex.props(styles.mutedText)}>—</span>;
        }
        const statusBadge = resolveStatusBadge(session.status, t);
        const hasDiffCounts = Boolean(
          session.diffStats && (session.diffStats.additions > 0 || session.diffStats.deletions > 0)
        );
        return (
          <div {...stylex.props(styles.badgeCluster)}>
            <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
            {session.failedLatestTurn ? (
              <Badge tone="danger">{t('extensions.worktrees.status.failed', 'Failed')}</Badge>
            ) : null}
            {hasDiffCounts && session.diffStats ? (
              <Badge tone="neutral">
                {`+${session.diffStats.additions} / -${session.diffStats.deletions}`}
              </Badge>
            ) : session.unpublishedChanges ? (
              <Badge tone="warning">
                {t('extensions.worktrees.unpublishedChanges', 'Unpublished')}
              </Badge>
            ) : null}
            {session.pullRequests.map((pr) => {
              const prBadge = resolvePullRequestBadge(pr, t);
              return (
                <Badge key={pr.url} tone={prBadge.tone}>
                  {prBadge.label}
                </Badge>
              );
            })}
          </div>
        );
      },
    },
    {
      key: 'path',
      header: t('extensions.worktrees.path', 'Path'),
      cell: ({ entry }) => <span {...stylex.props(styles.pathText)}>{entry.path}</span>,
      wrap: true,
    },
    {
      key: 'actions',
      header: t('extensions.worktrees.actions', 'Actions'),
      align: 'end',
      cell: ({ entry, session }) => (
        <div {...stylex.props(styles.actionsCell)}>
          <Button
            size="mini"
            variant="secondary"
            onClick={() => lody.sessions.open(entry.rootSession)}
          >
            {t('common.open', 'Open')}
          </Button>
          <WorktreeArchiveButton rootSession={entry.rootSession} status={session?.status} />
        </div>
      ),
    },
  ];

  return (
    <Table
      columns={columns}
      rows={rows}
      rowKey={(row) => row.entry.path}
      empty={t('extensions.worktrees.empty', 'No active session worktrees in this repository.')}
    />
  );
}

export default defineClientPlugin((lody) => {
  lody.project.pages.add({
    id: 'worktrees',
    title: () => i18next.t('extensions.worktrees.title', 'Worktrees'),
    Component: WorktreeManagerPage,
  });
});
