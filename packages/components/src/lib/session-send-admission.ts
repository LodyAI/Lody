import { authorizePlaintextAttachmentPreparation } from './attachment-workspace-access';
import { assertProtectedAttachmentReferences } from './encrypted-session-attachment';
import { requireEncryptedRoostStreamsOwner } from './encrypted-roost-streams';
import { requireWorkspaceFeature } from './workspace-feature';
import type { SessionAttachmentDraft } from '@/lib/session-attachment-draft';
import {
  getMachineRoomId,
  normalizeSessionInputBlocks,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  machineSupportsSessionInputDispatch,
  type MachineMeta,
} from '@lody/shared';
import i18next from 'i18next';
import { SessionInputNotSentError } from './session-accepted-inputs';
import type { MachineId, SessionHistory, SessionId, SessionMeta } from '@lody/shared';
import type { WorkspaceRuntime } from '../atoms/runtime';
import { finalizePreparedSend } from './session-attachment-preparation';
import {
  prepareUserTurnWrite,
  writeUserTurn,
  type SessionSendDelivery,
} from './session-send-delivery';
import { getCanonicalWorkspaceTransportProvider } from '../providers/canonical-app-server-registry';
import { canUseCanonicalInputForSend } from './workspace-accepted-inputs';

/**
 * Every user-message entry point shares this admission. A ready send is written
 * locally before it resolves (`written`). A send with attachments still to
 * prepare, or one behind such a send in the same conversation, is held in the
 * runtime's in-memory queue (`pending`) and written, then delivered, when its
 * turn comes; callers must not dispatch or steer it themselves.
 */
export async function acceptSessionUserTurn(
  runtime: WorkspaceRuntime,
  sessionId: SessionId,
  entry: SessionHistory,
  delivery: SessionSendDelivery,
  creation?: SessionMeta,
  queue?: Record<string, unknown>,
  attachments?: SessionAttachmentDraft[],
  onAccepted?: () => void,
  /** A composer edit replacing row `cid` instead of appending; requires `queue`. */
  queueReplace?: { cid: string }
): Promise<'written' | 'pending'> {
  if (queueReplace && !queue) throw new Error('A queue edit needs its queue row');
  // Do not consume a draft into a provisional plaintext namespace that may be
  // retired when the workspace is classified as encrypted.
  await runtime.waitForContentAdmission?.();
  const found = creation ? undefined : await runtime.repo.getDocMeta(getSessionRoomId(sessionId));
  if (isLoroRepoDocDeleted(found)) throw new Error('Target conversation was deleted');
  const meta = creation ?? (found?.meta as SessionMeta | undefined);
  const roostBackend = meta?.historyBackend === 'roost';
  const canonicalInput =
    runtime.contentMode !== 'e2ee'
      ? (getCanonicalWorkspaceTransportProvider()?.createInputTransport?.(runtime.workspaceId) ??
        null)
      : null;
  const canonicalDirect = canUseCanonicalInputForSend({
    transport: canonicalInput,
    contentMode: runtime.contentMode,
    historyBackend: meta?.historyBackend,
    creation,
    inputConfig: entry.inputConfig,
    queue,
    queueReplace,
    attachments,
    delivery,
  });

  if (
    !canonicalDirect &&
    attachments?.some(
      (attachment) =>
        !attachment.ready ||
        (attachment.ready.type !== 'local_attachment' &&
          !(
            (attachment.ready.type === 'file' || attachment.ready.type === 'image') &&
            attachment.ready.transport === 'local'
          ))
    )
  ) {
    // Keep remote drafts in the composer until mode is known. Native same-machine
    // preparation uses scoped host IPC without requiring cloud authorization.
    const localTarget =
      !!meta?.machineId &&
      runtime.pendingSends?.canPrepareAttachmentsLocally?.(meta.machineId as MachineId) === true;
    if (
      runtime.contentMode !== 'e2ee' &&
      attachments.some((attachment) =>
        attachment.ready
          ? attachment.ready.type !== 'local_attachment' &&
            !(
              (attachment.ready.type === 'file' || attachment.ready.type === 'image') &&
              attachment.ready.transport === 'local'
            )
          : !localTarget
      )
    )
      await authorizePlaintextAttachmentPreparation(runtime.workspaceId, undefined, entry.userId);
    requireWorkspaceFeature(
      { mode: runtime.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
      'attachments'
    );
  }
  if (runtime.contentMode === 'e2ee') {
    const blocks = normalizeSessionInputBlocks(entry.inputConfig?.inputBlocks, '');
    assertProtectedAttachmentReferences([
      ...blocks,
      ...(attachments?.flatMap((item) => (item.ready ? [item.ready] : [])) ?? []),
    ]);
  }

  const pending = runtime.pendingSends;
  const unprepared = attachments?.some((attachment) => !attachment.ready) ?? false;
  const prepared =
    !unprepared && attachments?.length
      ? finalizePreparedSend({
          workspaceId: runtime.workspaceId,
          sessionId,
          entry,
          queue,
          attachments,
        })
      : { entry, queue };
  if (pending && (unprepared || pending.hasSession(sessionId) || roostBackend)) {
    const targetMachineId = meta?.machineId;
    if (roostBackend && (delivery.kind === 'dispatch' || runtime.contentMode === 'e2ee')) {
      const machine = targetMachineId
        ? await runtime.repo.getDocMeta(getMachineRoomId(targetMachineId))
        : undefined;
      const owner = machine?.meta as MachineMeta | undefined;
      if (runtime.contentMode === 'e2ee') requireEncryptedRoostStreamsOwner(owner);
      if (
        !canonicalDirect &&
        delivery.kind === 'dispatch' &&
        !machineSupportsSessionInputDispatch(owner)
      )
        throw new SessionInputNotSentError(i18next.t('sessions.inputOwnerNeedsUpdate'));
    }
    // Publish routing before a row can acquire its backend, after capability
    // refusal so an older owner cannot consume the draft or create an empty session.
    // On canonical plaintext cloud creation, Rust `input/submit(createSession)`
    // seals the first turn before publishing Meta atomically.
    if (roostBackend && creation && !(canonicalDirect && canonicalInput?.cloudDirectOnly))
      await prepareUserTurnWrite(runtime, { sessionId, entry, delivery, creation });
    pending.enqueue({
      id: entry.id,
      sessionId,
      workspaceId: runtime.workspaceId,
      entry: prepared.entry,
      delivery,
      creation,
      queue: prepared.queue,
      ...(queueReplace ? { queueReplace } : {}),
      attachments: attachments ?? [],
      targetMachineId: targetMachineId as MachineId | undefined,
      historyBackend: meta?.historyBackend === 'roost' ? 'roost' : 'loro',
    });
    onAccepted?.();
    return 'pending';
  }
  if (roostBackend) throw new Error('Local input acceptance is unavailable');
  if (unprepared) throw new Error('Attachments cannot be sent in this workspace');
  await writeUserTurn(runtime, {
    sessionId,
    entry: prepared.entry,
    delivery,
    creation,
    queue: prepared.queue,
    ...(queueReplace ? { queueReplace } : {}),
  });
  onAccepted?.();
  return 'written';
}
