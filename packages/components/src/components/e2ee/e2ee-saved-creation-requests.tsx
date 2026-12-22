import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Alert } from '@lody/ui/alert';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { AlertDialog } from '@/ui/dialog';
import type { PendingE2eeRequestLists } from '@/lib/create-e2ee-workspace';
import type { PendingE2eeWorkspace } from '@/lib/e2ee-workspace-storage';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
    borderRadius: radius.medium,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
  },
  title: {
    margin: 0,
    fontSize: text.subheadlineSize,
    fontWeight: 600,
    color: colors.label,
  },
  description: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: 1.4,
    color: colors.secondaryLabel,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    margin: 0,
    padding: 0,
    listStyleType: 'none',
  },
  row: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
    borderRadius: radius.medium,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
  },
  identity: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
  },
  name: {
    margin: 0,
    fontSize: text.subheadlineSize,
    fontWeight: 500,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  slug: {
    margin: 0,
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  actions: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[2],
    alignItems: 'center',
  },
  archivedToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    alignSelf: 'flex-start',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    font: 'inherit',
    fontSize: text.footnoteSize,
    cursor: 'pointer',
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
              variant="primary"
              disabled={busy}
              data-testid={`e2ee-creation-resume-${pending.requestId}`}
              onClick={() => onResume(pending)}
            >
              {isResuming && <Spinner size="small" />}
              {t('e2ee.create.resume')}
            </Button>
          ) : null}
          <Button
            type="button"
            size="small"
            variant="secondary"
            disabled={busy}
            aria-label={t(
              archived ? 'e2ee.create.restoreRequestLabel' : 'e2ee.create.archiveRequestLabel',
              { name: pending.name }
            )}
            onClick={() => onArchive(pending, !archived)}
          >
            {t(archived ? 'e2ee.create.restoreRequest' : 'e2ee.create.archiveRequest')}
          </Button>
          {canDelete ? (
            <Button
              type="button"
              size="small"
              variant="secondary"
              tone="destructive"
              disabled={busy}
              data-testid={`e2ee-creation-delete-${pending.requestId}`}
              aria-label={t('e2ee.create.deleteRequestLabel', { name: pending.name })}
              onClick={() => setConfirmDelete(pending)}
            >
              {isDeleting && <Spinner size="small" />}
              {isDeleting ? t('e2ee.create.deletingRequest') : t('e2ee.create.deleteRequest')}
            </Button>
          ) : null}
        </div>
      </li>
    );
  };

  return (
    <section
      aria-label={t('e2ee.create.savedRequests')}
      data-testid="e2ee-creation-requests"
      {...stylex.props(styles.root)}
    >
      <p {...stylex.props(styles.title)}>{t('e2ee.create.savedRequests')}</p>
      <p {...stylex.props(styles.description)}>{t('e2ee.create.pending')}</p>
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
          <button
            type="button"
            aria-expanded={archivedOpen}
            data-testid="e2ee-creation-archived-toggle"
            onClick={() => setArchivedOpen((open) => !open)}
            {...stylex.props(styles.archivedToggle)}
          >
            <ChevronDown
              size={14}
              aria-hidden="true"
              {...stylex.props(archivedOpen && styles.chevronOpen)}
            />
            {t('e2ee.create.archivedRequests', { count: lists.archived.length })}
          </button>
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
    </section>
  );
}
