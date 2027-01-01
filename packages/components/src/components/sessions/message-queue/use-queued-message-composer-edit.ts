import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useAtom, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  getServerNow,
  getSessionRoomId,
  isSessionQueueRevision,
  type AgentRoleId,
  type MessageQueueItem,
  type SessionId,
  type SessionInputBlock,
} from '@lody/shared';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import {
  sessionAgentRoleDurableSnapshotAtomFamily,
  sessionAgentRoleSelectionAtomFamily,
} from '@/atoms/session-agent-roles';
import {
  discardSessionRunConfigDraftAtom,
  type SessionRunConfigDraftScope,
} from '@/atoms/session-run-config-drafts';
import { currentWorkspaceIdAtom } from '@/atoms';
import type { PersistedMentionRange } from '@/components/mentions/mention-persistence';
import type { SessionAttachmentDraft } from '@/lib/session-attachment-draft';
import {
  extractPendingQueueEditDraft,
  type RestoredPendingSendDraft,
} from '@/lib/pending-send-draft-restore';
import type { PendingSessionSend } from '@/lib/session-pending-sends';
import { toast } from '@/lib/toast';
import type { UseSessionDocResult } from '@/hooks/use-session-doc';
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
} from '../../../providers/canonical-app-server-registry';
import { getComposerInlineAttachmentsPolicy } from '../../../plugins/composer-contributions';
import {
  QUEUED_EDIT_RENEW_INTERVAL_MS,
  beginQueuedMessageEdit,
  queuedEditLeaseNeedsRenewal,
  queuedMessageEditAtomFamily,
  resolveQueuedMessageEdit,
  type QueuedMessageEditSave,
  type QueuedMessageEditState,
  type QueuedRunConfig,
} from './queued-message-edit';

/** What the composer exposes for an edit; see `SessionChatInputAreaHandle`. */
export type QueuedEditComposer = {
  beginQueueEdit: (
    text: string,
    mentions?: readonly PersistedMentionRange[],
    extra?: Pick<
      RestoredPendingSendDraft,
      'images' | 'files' | 'commentReferences' | 'visualAnnotationReferences'
    >
  ) => void;
  finishQueueEdit: (mode: 'restore' | 'keep') => void;
};

/** The Role a queued edit was saved with, as the composer resolved it. */
export type QueuedEditRole =
  | {
      agentRoleId: AgentRoleId;
      agentRoleRevision?: number;
    }
  | null
  | undefined;

export const queuedEditRoleScope = (sessionId: string, cid: string) =>
  `queue-edit:${sessionId}:${cid}`;

/**
 * Owns one Session's composer edit of a queued message: the row lock and its
 * renewal while the editor is visible, saving through the shared admission,
 * and ending the edit when its row is gone.
 */
export function useQueuedMessageComposerEdit({
  sessionId,
  items,
  ready,
  visible,
  composerRef,
  updateMessageQueueItem,
  saveMessageQueueEdit,
  editor,
  runConfigDraftScope,
  finishDraftWithoutComposer,
  onEvent,
}: {
  sessionId: SessionId;
  items: readonly MessageQueueItem[];
  /** False while the Session document hydrates; a missing row then proves nothing. */
  ready: boolean;
  /** The editor is on screen: the Session is shown and the page is visible. */
  visible: boolean;
  composerRef: RefObject<QueuedEditComposer | null>;
  updateMessageQueueItem: UseSessionDocResult['updateMessageQueueItem'];
  saveMessageQueueEdit: UseSessionDocResult['saveMessageQueueEdit'];
  editor: { userId: string; userName?: string };
  /** The edit's own run-config draft scope, discarded when the edit ends. */
  runConfigDraftScope?: SessionRunConfigDraftScope;
  /** Ends the edit's hold on the composer draft while no composer is mounted. */
  finishDraftWithoutComposer: (sessionId: SessionId, mode: 'restore' | 'keep') => void;
  onEvent?: (event: string, properties: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation();
  const store = useStore();
  const [edit, setEdit] = useAtom(queuedMessageEditAtomFamily(sessionId));
  const editingItem = edit ? items.find((item) => item.$cid === edit.cid) : undefined;
  const position = edit ? items.findIndex((item) => item.$cid === edit.cid) + 1 : 0;
  // When this device last wrote the lock; the synced row can lag one render.
  const lockedAtRef = useRef(0);
  const canonicalLeaseRef = useRef<{
    cid: string;
    inputId: string;
    editToken: string;
    version: string;
  } | null>(null);
  const scopeRef = useRef(runConfigDraftScope);
  scopeRef.current = runConfigDraftScope;

  const getCanonicalEditTransport = useCallback(() => {
    const wsId = store.get(currentWorkspaceIdAtom);
    if (!wsId) return null;
    const meta = store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId)];
    if (meta?.historyBackend !== 'roost') return null;
    const transport = getCanonicalWorkspaceTransportProvider()?.createInputTransport?.(wsId);
    return transport?.editQueuedItem ? transport : null;
  }, [sessionId, store]);

  /** Forget the edit's local state: its run-config draft and Role choice. */
  const retire = useCallback(
    (current: QueuedMessageEditState) => {
      setEdit(undefined);
      const scope = scopeRef.current;
      if (scope) store.set(discardSessionRunConfigDraftAtom, scope);
      const roleScope = queuedEditRoleScope(sessionId, current.cid);
      sessionAgentRoleSelectionAtomFamily.remove(roleScope);
      sessionAgentRoleDurableSnapshotAtomFamily.remove(roleScope);
    },
    [sessionId, setEdit, store]
  );

  const releaseLock = useCallback(
    async (cid: string) => {
      const lease = canonicalLeaseRef.current;
      const canonicalInput = getCanonicalEditTransport();
      if (lease && lease.cid === cid && canonicalInput?.editQueuedItem) {
        canonicalLeaseRef.current = null;
        try {
          await canonicalInput.editQueuedItem({
            sessionId,
            queueItemId: lease.cid,
            inputId: lease.inputId,
            action: 'cancel',
            editToken: lease.editToken,
          });
          return;
        } catch (error) {
          if (!isCanonicalUnsupportedError(error)) {
            throw error;
          }
        }
      }
      await updateMessageQueueItem(cid, (current) =>
        current.isEditing ? { ...current, isEditing: false, editingStartedAt: undefined } : current
      );
    },
    [getCanonicalEditTransport, sessionId, updateMessageQueueItem]
  );

  const acquireLock = useCallback(
    async (item: MessageQueueItem) => {
      const canonicalInput = getCanonicalEditTransport();
      if (!isSessionQueueRevision(item.$cid) && canonicalInput?.editQueuedItem && item.userTurnId) {
        try {
          const res = await canonicalInput.editQueuedItem({
            sessionId,
            queueItemId: item.$cid,
            inputId: item.userTurnId,
            action: 'start',
          });
          if (!res.editToken || !res.version) {
            throw new Error('Queued edit lease response missing editToken or version');
          }
          canonicalLeaseRef.current = {
            cid: item.$cid,
            inputId: item.userTurnId,
            editToken: res.editToken,
            version: res.version,
          };
          lockedAtRef.current = res.editingStartedAt ?? getServerNow();
          return;
        } catch (error) {
          if (!isCanonicalUnsupportedError(error)) {
            throw error;
          }
        }
      }
      const startedAt = getServerNow();
      await updateMessageQueueItem(item.$cid, (current) => ({
        ...current,
        isEditing: true,
        editingStartedAt: startedAt,
      }));
      lockedAtRef.current = startedAt;
    },
    [getCanonicalEditTransport, sessionId, updateMessageQueueItem]
  );

  const start = useCallback(
    async (item: MessageQueueItem) => {
      if (edit) return;
      try {
        // Only the lock is written now; content and configuration wait for save.
        await acquireLock(item);
      } catch (error) {
        console.error('Failed to start editing queued message', error);
        toast.error(t('sessions.queueEditError', 'Failed to edit message'));
        return;
      }
      const next = beginQueuedMessageEdit(item, {
        restoreInlineAttachments: Boolean(
          getComposerInlineAttachmentsPolicy(store.get(currentWorkspaceIdAtom))
        ),
      });
      setEdit(next);
      composerRef.current?.beginQueueEdit(next.text, next.attachmentMentions);
      onEvent?.('session/queue_item_edit_started', { queue_item_id: item.$cid });
    },
    [acquireLock, composerRef, edit, onEvent, setEdit, store, t]
  );

  /** The composer already restored its own draft. */
  const cancel = useCallback(() => {
    if (!edit) return;
    retire(edit);
    onEvent?.('session/queue_item_edit_cancelled', { queue_item_id: edit.cid });
    void releaseLock(edit.cid).catch((error: unknown) => {
      console.warn('Failed to release a queued edit lock', error);
    });
  }, [edit, onEvent, releaseLock, retire]);

  // The local queue snapshot can drop the row before the writer resolves.
  const [deleting, setDeleting] = useState(false);
  const remove = useCallback(
    async (removeRow: (cid: string) => Promise<boolean>) => {
      if (!edit || !editingItem || deleting) return;
      setDeleting(true);
      try {
        if (!(await removeRow(edit.cid))) return;
        if (store.get(queuedMessageEditAtomFamily(sessionId)) !== edit) return;
        if (canonicalLeaseRef.current?.cid === edit.cid) {
          canonicalLeaseRef.current = null;
        }
        retire(edit);
        const composer = composerRef.current;
        if (composer) composer.finishQueueEdit('restore');
        else finishDraftWithoutComposer(sessionId, 'restore');
      } finally {
        setDeleting(false);
      }
    },
    [composerRef, deleting, edit, editingItem, finishDraftWithoutComposer, retire, sessionId, store]
  );

  const removeKeptBlock = useCallback(
    (index: number) => {
      setEdit((current) =>
        current
          ? { ...current, keptBlocks: current.keptBlocks.filter((_, i) => i !== index) }
          : current
      );
    },
    [setEdit]
  );

  /** Returns whether the composer may hand its draft back (the save was accepted). */
  const save = useCallback(
    async (args: {
      composerBlocks: readonly SessionInputBlock[];
      attachments: readonly SessionAttachmentDraft[];
      runConfig: QueuedRunConfig;
      buildConfig: QueuedMessageEditSave['buildConfig'];
      onAccepted?: () => void;
    }): Promise<boolean> => {
      if (!edit) return false;
      const result = resolveQueuedMessageEdit({ edit, editor, ...args });
      if (result.kind === 'empty') {
        toast.error(t('sessions.messageQueue.editEmpty', 'A queued message cannot be empty.'));
        return false;
      }
      if (result.kind === 'unchanged') {
        retire(edit);
        void releaseLock(edit.cid).catch(() => undefined);
        return true;
      }
      const lease = canonicalLeaseRef.current;
      const canonicalLease =
        lease && lease.cid === edit.cid
          ? { editToken: lease.editToken, version: lease.version }
          : undefined;
      try {
        await saveMessageQueueEdit(edit.cid, result.patch, {
          attachments: [...args.attachments],
          onAccepted: args.onAccepted,
          ...(canonicalLease ? { canonicalLease } : {}),
        });
      } catch (error) {
        console.error('Failed to save queued message edit', error);
        toast.error(t('sessions.queueEditError', 'Failed to edit message'), {
          description: error instanceof Error ? error.message : undefined,
        });
        onEvent?.('session/queue_item_edit_save_failed', { queue_item_id: edit.cid });
        return false;
      }
      if (canonicalLease && canonicalLeaseRef.current?.editToken === canonicalLease.editToken) {
        canonicalLeaseRef.current = null;
      }
      retire(edit);
      onEvent?.('session/queue_item_edit_saved', {
        queue_item_id: edit.cid,
        held_attachments: args.attachments.length,
      });
      return true;
    },
    [edit, editor, onEvent, releaseLock, retire, saveMessageQueueEdit, t]
  );

  // Renew only while the editor is on screen. Hidden, left or closed, the
  // lease lapses within the CLI's window and the row runs as it was.
  const renewing = visible && editingItem !== undefined;
  const editingItemRef = useRef(editingItem);
  editingItemRef.current = editingItem;
  const cid = edit?.cid;
  useEffect(() => {
    if (!renewing || !cid) return undefined;
    const renew = (force: boolean) => {
      const item = editingItemRef.current;
      const now = getServerNow();
      if (
        !item ||
        (!force &&
          (now - lockedAtRef.current < QUEUED_EDIT_RENEW_INTERVAL_MS ||
            !queuedEditLeaseNeedsRenewal(item, now)))
      )
        return;
      lockedAtRef.current = now;
      const lease = canonicalLeaseRef.current;
      const canonicalInput = getCanonicalEditTransport();
      if (lease && lease.cid === cid && canonicalInput?.editQueuedItem) {
        void canonicalInput
          .editQueuedItem({
            sessionId,
            queueItemId: lease.cid,
            inputId: lease.inputId,
            action: 'renew',
            editToken: lease.editToken,
          })
          .then((res) => {
            if (canonicalLeaseRef.current?.editToken === lease.editToken) {
              canonicalLeaseRef.current = {
                ...canonicalLeaseRef.current,
                ...(res.editToken ? { editToken: res.editToken } : {}),
                ...(res.version ? { version: res.version } : {}),
              };
            }
          })
          .catch((error: unknown) => {
            console.warn('Failed to renew a queued edit lease', error);
          });
        return;
      }
      void updateMessageQueueItem(cid, (current) => ({
        ...current,
        isEditing: true,
        editingStartedAt: now,
      })).catch((error: unknown) => {
        console.warn('Failed to renew a queued edit lease', error);
      });
    };
    renew(false);
    const timer = setInterval(() => renew(true), QUEUED_EDIT_RENEW_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [cid, getCanonicalEditTransport, renewing, sessionId, updateMessageQueueItem]);

  // The row ran or was removed meanwhile: the edit becomes an ordinary draft.
  const gone = !deleting && ready && edit !== undefined && editingItem === undefined;
  useEffect(() => {
    if (!gone || !edit) return;
    if (canonicalLeaseRef.current?.cid === edit.cid) {
      canonicalLeaseRef.current = null;
    }
    retire(edit);
    const composer = composerRef.current;
    if (composer) composer.finishQueueEdit('keep');
    else finishDraftWithoutComposer(sessionId, 'keep');
    toast.info(
      t(
        'sessions.messageQueue.editTargetGoneDraft',
        'This message was already sent or removed. Your changes are kept as a draft.'
      )
    );
    onEvent?.('session/queue_item_edit_target_gone', { queue_item_id: edit.cid });
  }, [composerRef, edit, finishDraftWithoutComposer, gone, onEvent, retire, sessionId, t]);

  /** A held save was discarded before it replaced the row: release the row. */
  const discardPendingSave = useCallback(
    (item: MessageQueueItem) => {
      void releaseLock(item.$cid).catch(() => undefined);
    },
    [releaseLock]
  );

  /** Return a failed held edit back to the composer with its unsaved changes. */
  const resumeFailedSave = useCallback(
    async (item: MessageQueueItem, pendingEdit: PendingSessionSend) => {
      if (edit) return;
      try {
        await acquireLock(item);
      } catch (error) {
        console.error('Failed to resume editing queued message', error);
        toast.error(t('sessions.queueEditError', 'Failed to edit message'));
        return;
      }
      const restored = extractPendingQueueEditDraft(item, pendingEdit, {
        restoreInlineAttachments: Boolean(
          getComposerInlineAttachmentsPolicy(store.get(currentWorkspaceIdAtom))
        ),
      });
      setEdit({
        cid: item.$cid,
        original: item,
        text: restored.text,
        keptBlocks: restored.keptBlocks,
        ...(restored.mentions.length > 0 ? { attachmentMentions: restored.mentions } : {}),
      });
      composerRef.current?.beginQueueEdit(restored.text, restored.mentions, {
        images: restored.images,
        files: restored.files,
        commentReferences: restored.commentReferences,
        visualAnnotationReferences: restored.visualAnnotationReferences,
      });
      onEvent?.('session/queue_item_edit_started', { queue_item_id: item.$cid });
    },
    [acquireLock, composerRef, edit, onEvent, setEdit, store, t]
  );

  return {
    edit,
    editingItem,
    position,
    start,
    cancel,
    remove,
    save,
    removeKeptBlock,
    discardPendingSave,
    resumeFailedSave,
  };
}
