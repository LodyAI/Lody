import { useTranslation } from 'react-i18next';
import i18next from 'i18next';
import {
  defineClientPlugin,
  lodyQueries,
  useLody,
  useLodyQuery,
  type ProjectPageProps,
  type WorktreeEntry,
} from '@lody/plugin-sdk/client';
import { Alert, Badge, Button, Table, type TableColumn } from '@lody/ui';

function WorktreeManagerPage({ project }: ProjectPageProps) {
  const { t } = useTranslation();
  const lody = useLody();
  const gitState = useLodyQuery(project, lodyQueries.gitState);
  const worktrees = useLodyQuery(project, lodyQueries.worktrees, { limit: 50 });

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

  const columns: readonly TableColumn<WorktreeEntry>[] = [
    {
      key: 'branch',
      header: t('extensions.worktrees.branch', 'Branch'),
      cell: (row) => row.branch ?? t('extensions.worktrees.detached', '(detached)'),
    },
    {
      key: 'path',
      header: t('extensions.worktrees.path', 'Path'),
      cell: (row) => row.path,
      wrap: true,
    },
    {
      key: 'locked',
      header: t('extensions.worktrees.lock', 'Lock'),
      cell: (row) => (
        <Badge tone={row.locked ? 'warning' : 'neutral'}>
          {row.locked === null
            ? t('extensions.worktrees.lockState.unknown', 'unknown')
            : row.locked
              ? t('extensions.worktrees.lockState.locked', 'locked')
              : t('extensions.worktrees.lockState.unlocked', 'unlocked')}
        </Badge>
      ),
    },
    {
      key: 'actions',
      header: t('extensions.worktrees.session', 'Session'),
      cell: (row) => (
        <div>
          <Button
            size="mini"
            variant="secondary"
            onClick={() => lody.sessions.open(row.rootSession)}
          >
            {t('common.open', 'Open')}
          </Button>
        </div>
      ),
    },
  ];

  return (
    <Table
      columns={columns}
      rows={worktrees.data.items}
      rowKey={(row) => row.path}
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
