import {
  prepareOwnerInput,
  ownerInputVisible,
  renewHeldOwnerEdit,
} from '../lib/session-queue-owner';
import { isElectronRenderer } from '../lib/electron';
import { resolveAttachmentRoute } from '../lib/session-attachment-routing';
import { assertProtectedAttachmentReferences } from '../lib/encrypted-session-attachment';
import { requireEncryptedRoostStreamsOwner } from '../lib/encrypted-roost-streams';
import {
  getMachineRoomId,
  getServerNow,
  normalizeSessionInputBlocks,
  type MachineId,
  type MachineMeta,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { prepareDraftAttachments } from '../lib/session-attachment-preparation';
import { createPendingSessionSends, type PendingSessionSend } from '../lib/session-pending-sends';
import {
  canUseCanonicalInputForSend,
  createWorkspaceAcceptedInputs,
} from '../lib/workspace-accepted-inputs';
import { isSavedQueueEdit } from '../lib/session-send-status';
import type { E2eeLocalDataIdentity } from '../lib/e2ee-local-data';
import { recordClientLog } from '../lib/client-log';
import {
  deliverUserTurn,
  QueueEditTargetGoneError,
  writeUserTurn,
  type SessionSendRuntime,
} from '../lib/session-send-delivery';
import { throwIfSendAborted } from '../lib/session-send-resources';
import { QUEUED_EDIT_RENEW_INTERVAL_MS } from '../lib/queued-edit-lease';
import { getCanonicalWorkspaceTransportProvider } from './canonical-app-server-registry';

/** Refresh a held edit's row lease every interval until stopped. */
function holdQueuedEditLease(
  runtime: SessionSendRuntime & { workspaceId: WorkspaceId; accountId: string },
  send: PendingSessionSend,
  cid: string
) {
  const { sessionId } = send;
  const renew = () => {
    void (
      send.owner
        ? renewHeldOwnerEdit(runtime, send)
        : runtime.writer.updateSessionMessage(sessionId, cid, {
            isEditing: true,
            editingStartedAt: getServerNow(),
          })
    ).catch((error: unknown) => {
      console.warn('Failed to renew a queued edit lease', { sessionId, cid, error });
    });
  };
  const timer = setInterval(renew, QUEUED_EDIT_RENEW_INTERVAL_MS);
  return () => clearInterval(timer);
}

/** One workspace projection over held attachments and locally accepted ready input. */
export function createWorkspacePendingSends(args: {
  runtime: SessionSendRuntime;
  accountId: string;
  workspaceId: string;
  localIdentity?: E2eeLocalDataIdentity;
  paused?: boolean;
  token(): string | null;
  localMachineId(): MachineId | null;
  onDelivered?(sessionId: SessionId, turnId: string): void;
  /** Called before held in-memory sends are discarded on runtime disposal. */
  onDisposeHeld?(sends: readonly PendingSessionSend[]): void;
}) {
  const { runtime } = args;
  const content = {
    mode: runtime.contentMode === 'e2ee' ? 'protected' : 'plaintext',
  } as const;
  const canonicalInput =
    runtime.contentMode !== 'e2ee'
      ? (getCanonicalWorkspaceTransportProvider()?.createInputTransport?.(args.workspaceId) ?? null)
      : null;
  const inputOwner = createWorkspaceAcceptedInputs({
    ...args,
    visible: (send, signal) =>
      runtime.sendResources.withSessionStore(
        send.sessionId,
        (store) => {
          if (send.operation || send.queueReplace) return ownerInputVisible(send, store);
          const index = store.history.indexOf(send.id);
          return index >= 0 && store.history.turn(index) !== undefined;
        },
        signal
      ),
    diagnose: (level, event, details) => recordClientLog(level, event, undefined, details),
  });
  const barriers = new Map<string, Promise<readonly string[]>>();
  const admissionOrder = new Map<string, number>();
  const persistedInOwner = new Set<string>();
  let nextAdmission = 0;
  const isCanonicalSend = (send: {
    readonly historyBackend?: string;
    readonly creation?: unknown;
    readonly entry: { readonly inputConfig?: unknown };
    readonly queue?: unknown;
    readonly queueReplace?: unknown;
    readonly attachments?: readonly unknown[];
    readonly delivery: PendingSessionSend['delivery'];
  }) =>
    canUseCanonicalInputForSend({
      transport: canonicalInput,
      contentMode: runtime.contentMode,
      historyBackend: send.historyBackend,
      creation: send.creation,
      inputConfig: send.entry.inputConfig,
      queue: send.queue,
      queueReplace: send.queueReplace,
      attachments: send.attachments,
      delivery: send.delivery,
    });
  const held = createPendingSessionSends({
    prepare: async (send, signal, update) => {
      if (isCanonicalSend(send)) {
        return { entry: send.entry, queue: send.queue, attachments: send.attachments };
      }
      // An edit holds its row while it prepares: keep the CLI's editing lease
      // fresh until the replacement lands (or the edit is canceled).
      const stopLease = send.queueReplace
        ? holdQueuedEditLease(
            { ...runtime, workspaceId: args.workspaceId as WorkspaceId, accountId: args.accountId },
            send,
            send.queueReplace.cid
          )
        : undefined;
      try {
        return await prepareDraftAttachments({
          content,
          record: send,
          signal,
          resources: runtime.sendResources,
          token: args.token,
          attachmentToken: runtime.attachmentToken,
          localMachineId: args.localMachineId,
          update,
        });
      } finally {
        stopLease?.();
      }
    },
    write: (send, signal) =>
      runtime.sendResources.run(async (owned) => {
        if (runtime.contentMode === 'e2ee') {
          assertProtectedAttachmentReferences([
            ...normalizeSessionInputBlocks(send.entry.inputConfig?.inputBlocks, ''),
            ...send.attachments.flatMap((item) => (item.ready ? [item.ready] : [])),
          ]);
          if (send.historyBackend === 'roost' && send.queue) {
            const targetMachineId = send.targetMachineId ?? send.creation?.machineId;
            const machine = targetMachineId
              ? await runtime.repo.getDocMeta(getMachineRoomId(targetMachineId))
              : undefined;
            requireEncryptedRoostStreamsOwner(machine?.meta as MachineMeta | undefined);
          }
        }
        const write = async () => {
          if (!send.queueReplace) return writeUserTurn(runtime, send, owned);
          await inputOwner.retainQueueEdit(send, owned);
          try {
            await writeUserTurn(runtime, send, owned);
          } catch (error) {
            // The draft is durable. A missing row cannot be retried in place.
            if (!(error instanceof QueueEditTargetGoneError)) throw error;
          }
        };
        const canonicalSend = isCanonicalSend(send);
        if (!send.owner && !canonicalSend && send.historyBackend !== 'roost') return write();
        const predecessors = (await barriers.get(send.id)) ?? [];
        if (send.owner || canonicalSend || !send.queue) {
          throwIfSendAborted(owned);
          if (
            !persistedInOwner.has(send.id) &&
            !inputOwner.getSnapshot().some((input) => input.id === send.id)
          )
            inputOwner.enqueue(canonicalSend ? send : prepareOwnerInput(send));
          return inputOwner.afterInputs(
            send.sessionId,
            [...predecessors, send.id],
            owned,
            async () => {}
          );
        }
        return inputOwner.afterInputs(send.sessionId, predecessors, owned, write);
      }, signal),
    deliver: async (send) => {
      if (send.owner || isCanonicalSend(send) || (send.historyBackend === 'roost' && !send.queue))
        return;
      if (send.queueReplace?.replaces) return inputOwner.cancel(send.queueReplace.replaces);
      await deliverUserTurn(runtime, send);
    },
  });
  let snapshot: readonly PendingSessionSend[] = [];
  const listeners = new Set<() => void>();
  const changed = () => {
    const heldSends = held.getSnapshot();
    const ownerSends = inputOwner.getSnapshot();
    const heldIds = new Set(heldSends.map((send) => send.id));
    const ownerIds = new Set(ownerSends.map((send) => send.id));
    for (const send of ownerSends) {
      if (send.persisted && !isSavedQueueEdit(send)) persistedInOwner.add(send.id);
    }
    for (const id of persistedInOwner) {
      if (!heldIds.has(id) && !ownerIds.has(id)) persistedInOwner.delete(id);
    }
    // Once a held Roost send has been persisted by `inputOwner`, do not let
    // `held`'s unpersisted copy resurface if `inputOwner` lands/removes it
    // before `afterInputs` resolves and `held` drops the barrier entry.
    const merged = [
      ...new Map(
        [
          ...heldSends.filter((send) => !persistedInOwner.has(send.id) || ownerIds.has(send.id)),
          ...ownerSends.filter((send) => !isSavedQueueEdit(send) || !heldIds.has(send.id)),
        ].map((send) => [send.id, send])
      ).values(),
    ];
    const live = new Set([...heldIds, ...ownerIds]);
    for (const id of admissionOrder.keys())
      if (!live.has(id)) {
        admissionOrder.delete(id);
        barriers.delete(id);
      }
    snapshot = merged.sort((left, right) => {
      if (left.persisted && right.persisted) return left.sequence - right.sequence;
      const a = admissionOrder.get(left.id),
        b = admissionOrder.get(right.id);
      if (a === undefined && b === undefined) return left.sequence - right.sequence;
      if (a === undefined) return -1;
      if (b === undefined) return 1;
      return a - b;
    });
    for (const listener of listeners) listener();
  };
  const unsubscribe = [held.subscribe(changed), inputOwner.subscribe(changed)];
  return {
    canPrepareAttachmentsLocally: (machineId: MachineId) =>
      resolveAttachmentRoute({
        content,
        native: isElectronRenderer(),
        localMachineId: args.localMachineId(),
        targetMachineId: machineId,
      }) === 'local',
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    has: (id: string) => snapshot.some((send) => send.id === id),
    ownsDelivery: inputOwner.ownsDelivery,
    hasSession: (sessionId: string) =>
      snapshot.some((send) => send.sessionId === sessionId && !isSavedQueueEdit(send)),
    hasPendingCreation: (sessionId: string) =>
      snapshot.some((send) => send.sessionId === sessionId && send.creation),
    enqueue(send: Parameters<typeof held.enqueue>[0]) {
      if (send.workspaceId !== args.workspaceId) throw new Error('attachment_workspace_mismatch');
      if (send.owner && send.entry.userId !== args.accountId)
        throw new Error('input_account_mismatch');
      if (runtime.contentMode === 'e2ee') {
        assertProtectedAttachmentReferences([
          ...normalizeSessionInputBlocks(send.entry.inputConfig?.inputBlocks, ''),
          ...send.attachments.flatMap((item) => (item.ready ? [item.ready] : [])),
        ]);
      }
      admissionOrder.set(send.id, ++nextAdmission);
      const canonicalSend = isCanonicalSend(send);
      const hasOtherPending = (forCanonical: boolean) =>
        'hasOtherBackendPending' in inputOwner &&
        inputOwner.hasOtherBackendPending(send.sessionId, forCanonical);
      if (canonicalSend && !held.hasSession(send.sessionId) && !hasOtherPending(true)) {
        inputOwner.enqueue(send);
      } else if (
        (send.owner || (send.historyBackend === 'roost' && !send.queue)) &&
        !send.attachments.some((attachment) => !attachment.ready) &&
        !held.hasSession(send.sessionId) &&
        !hasOtherPending(false)
      )
        inputOwner.enqueue(prepareOwnerInput(send));
      else {
        if (send.owner || canonicalSend || send.historyBackend === 'roost') {
          const barrier = inputOwner.capturePredecessors(send.sessionId);
          void barrier.catch(() => {});
          barriers.set(send.id, barrier);
        }
        held.enqueue(send);
      }
      if (canonicalSend || send.owner || (send.historyBackend === 'roost' && !send.queue))
        inputOwner.rememberDelivery(send);
    },
    retry(id: string) {
      // Prepared sends remain held until the durable input finishes delivery.
      if (inputOwner.getSnapshot().some((input) => input.id === id && !isSavedQueueEdit(input)))
        inputOwner.retry(id);
      else held.retry(id);
    },
    cancel: (id: string) =>
      Promise.all([held.cancel(id), inputOwner.cancel(id)]).then(() => undefined),
    cancelSessions: (ids: Iterable<import('@lody/shared').SessionId>) => {
      const targets = [...ids];
      return Promise.all([held.cancelSessions(targets), inputOwner.cancelSessions(targets)]).then(
        () => undefined
      );
    },
    acknowledgeLanded: inputOwner.acknowledgeLanded,
    resume: inputOwner.resume,
    async dispose() {
      const ownerIds = new Set(inputOwner.getSnapshot().map((send) => send.id));
      const remainingHeld = held
        .getSnapshot()
        .filter((send) => !persistedInOwner.has(send.id) && !ownerIds.has(send.id));
      if (remainingHeld.length > 0) {
        try {
          args.onDisposeHeld?.(remainingHeld);
        } catch (error) {
          console.warn('Preserving held send drafts failed', error);
        }
      }
      held.dispose();
      persistedInOwner.clear();
      for (const release of unsubscribe) release();
      listeners.clear();
      await inputOwner.dispose();
    },
  };
}
