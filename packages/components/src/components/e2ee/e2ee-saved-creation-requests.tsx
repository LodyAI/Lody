import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, MoreHorizontal } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Alert } from '@lody/ui/alert';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { Menu } from '@lody/ui/menu';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useSafeAreaCollisionPadding } from '@/hooks/use-safe-area-insets';
import { AlertDialog } from '@/ui/dialog';
import type { PendingE2eeRequestLists } from '@/lib/create-e2ee-workspace';
import type { PendingE2eeWorkspace } from '@/lib/e2ee-workspace-storage';

const styles = stylex.create({
  root: {
    gap: space[2],
    paddingInline: { default: space[6], '@media (max-width: 420px)': space[4] },
  },
  description: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    textWrap: 'pretty',
  },
  list: {
    margin: 0,
    padding: 0,
    listStyleType: 'none',
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[3],
    paddingBlock: space[1],
  },
  identity: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    flexBasis: '9rem',
    minWidth: 0,
  },
  name: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  slug: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  actions: {
    display: 'flex',
    gap: space[1],
    alignItems: 'center',
    marginInlineEnd: `calc(-1 * ${space[2]})`,
  },
  archivedToggle: {
    alignSelf: 'flex-start',
    marginInlineStart: `calc(-1 * ${space[2]})`,
  },
  chevronOpen: {
    transform: 'rotate(180deg)',
  },
});

export interface E2eeSavedCreationRequestsProps {
  lists: PendingE2eeRequestLists;
  busy: boolean;
  resumingRequestId?: string | null;
  deletingRequestId?: string | null;
  error?: string | null;
  canResume: boolean;
  canDelete: boolean;
  onResume: (pending: PendingE2eeWorkspace) => void;
  onArchive: (pending: PendingE2eeWorkspace, archived: boolean) => void;
  onDelete: (pending: PendingE2eeWorkspace) => void;
}

export function E2eeSavedCreationRequests({
  lists,
  busy,
  resumingRequestId = null,
  deletingRequestId = null,
  error = null,
  canResume,
  canDelete,
  onResume,
  onArchive,
  onDelete,
}: E2eeSavedCreationRequestsProps) {
  const { t } = useTranslation();
  const collisionPadding = useSafeAreaCollisionPadding();
  const [archivedOpen, setArchivedOpen] = useState(lists.active.length === 0);
  const [confirmDelete, setConfirmDelete] = useState<PendingE2eeWorkspace | null>(null);

  if (lists.active.length === 0 && lists.archived.length === 0) return null;

  const renderRow = (pending: PendingE2eeWorkspace, archived: boolean) => {
    const isResuming = resumingRequestId === pending.requestId;
    const isDeleting = deletingRequestId === pending.requestId;
    return (
      <li
        key={pending.requestId}
        data-testid={`e2ee-creation-request-${pending.requestId}`}
        {...stylex.props(styles.row)}
      >
        <div {...stylex.props(styles.identity)}>
          <p {...stylex.props(styles.name)}>{pending.name}</p>
          <p {...stylex.props(styles.slug)}>{pending.slug}</p>
        </div>
        <div {...stylex.props(styles.actions)}>
          {canResume && !archived ? (
            <Button
              type="button"
              size="small"
              variant="secondary"
              disabled={busy}
              data-testid={`e2ee-creation-resume-${pending.requestId}`}
              onClick={() => onResume(pending)}
            >
              {isResuming && <Spinner size="small" />}
              {t('e2ee.create.resume')}
            </Button>
          ) : null}
          <Menu.Root>
            <Menu.Trigger
              disabled={busy}
              render={
                <Button
                  type="button"
                  size="small"
                  variant="ghost"
                  icon
                  aria-label={t('e2ee.create.requestActions', { name: pending.name })}
                  data-testid={`e2ee-creation-more-${pending.requestId}`}
                >
                  {isDeleting ? (
                    <Spinner size="small" label={t('e2ee.create.deletingRequest')} />
                  ) : (
                    <MoreHorizontal size={16} aria-hidden="true" />
                  )}
                </Button>
              }
            />
            <Menu.Content align="end" width="compact" collisionPadding={collisionPadding}>
              <Menu.Item onClick={() => onArchive(pending, !archived)}>
                {t(archived ? 'e2ee.create.restoreRequest' : 'e2ee.create.archiveRequest')}
              </Menu.Item>
              {canDelete && (
                <Menu.Item
                  tone="destructive"
                  data-testid={`e2ee-creation-delete-${pending.requestId}`}
                  onClick={() => setConfirmDelete(pending)}
                >
                  {t('e2ee.create.deleteRequest')}
                </Menu.Item>
              )}
            </Menu.Content>
          </Menu.Root>
        </div>
      </li>
    );
  };

  return (
    <Card.Root
      role="region"
      aria-label={t('e2ee.create.savedRequests')}
      data-testid="e2ee-creation-requests"
      xstyle={styles.root}
    >
      <Card.Title as="h2">{t('e2ee.create.savedRequests')}</Card.Title>
      {error ? (
        <Alert.Root tone="danger">
          <Alert.Description>{error}</Alert.Description>
        </Alert.Root>
      ) : null}
      {lists.active.length > 0 ? (
        <ul {...stylex.props(styles.list)}>
          {lists.active.map((pending) => renderRow(pending, false))}
        </ul>
      ) : null}
      {lists.archived.length > 0 ? (
        <>
          <Button
            type="button"
            size="small"
            variant="ghost"
            aria-expanded={archivedOpen}
            data-testid="e2ee-creation-archived-toggle"
            onClick={() => setArchivedOpen((open) => !open)}
            xstyle={styles.archivedToggle}
          >
            <ChevronDown
              size={14}
              aria-hidden="true"
              {...stylex.props(archivedOpen && styles.chevronOpen)}
            />
            {t('e2ee.create.archivedRequests', { count: lists.archived.length })}
          </Button>
          {archivedOpen ? (
            <>
              <p {...stylex.props(styles.description)}>{t('e2ee.create.archivedHelp')}</p>
              <ul {...stylex.props(styles.list)}>
                {lists.archived.map((pending) => renderRow(pending, true))}
              </ul>
            </>
          ) : null}
        </>
      ) : null}
      <AlertDialog.Root
        open={confirmDelete !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmDelete(null);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>{t('e2ee.create.deleteConfirmTitle')}</AlertDialog.Title>
            <AlertDialog.Description>
              {t('e2ee.create.deleteConfirmDescription', { name: confirmDelete?.name ?? '' })}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel type="button" disabled={busy}>
              {t('common.cancel')}
            </AlertDialog.Cancel>
            <Button
              type="button"
              variant="destructive"
              disabled={busy || !confirmDelete}
              onClick={() => {
                const target = confirmDelete;
                setConfirmDelete(null);
                if (target) onDelete(target);
              }}
            >
              {t('e2ee.create.deleteConfirmAction')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </Card.Root>
  );
}
