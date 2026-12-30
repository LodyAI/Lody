import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  extractPermissionResponsePrompt,
  parseAskUserQuestionPermissionMeta,
  type InteractionReply,
  type MachineId,
  type PermissionOutcome,
  type SessionId,
} from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import type { PendingPermission } from './pending-permission-queue';

interface Source {
  runtime: WorkspaceRuntime | null;
  machineId: MachineId;
  sessionId: SessionId;
  userId?: string | null;
  supported: boolean;
  visible: boolean;
  connection: string;
  status?: string;
  awaitingUserSince?: number;
}

export interface InteractionQueue {
  pending: PendingPermission[];
  waiting: boolean;
  loading: boolean;
  failed: boolean;
  retry: () => void;
  respond: (entry: PendingPermission, outcome: PermissionOutcome) => Promise<void>;
}

type Snapshot = { target: object; pending: PendingPermission[]; failed: boolean };

/** Presence wakes the reader. Only the executing CLI can add a button or
 * accept an answer, including when this tab has never read the conversation. */
export function usePendingInteractions({
  runtime,
  machineId,
  sessionId,
  userId,
  supported,
  visible,
  connection,
  status,
  awaitingUserSince,
}: Source): InteractionQueue | undefined {
  const target = useMemo(() => {
    const send = runtime?.requestSessionInteractions;
    return supported && send ? { send, machineId, sessionId, userId: userId ?? '' } : null;
  }, [runtime, machineId, sessionId, userId, supported]);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [revision, bump] = useState(0);
  const retry = useCallback(() => bump((n) => n + 1), []);
  const current = target && snapshot?.target === target ? snapshot : undefined;
  const hasPending = !!current?.pending.length;
  const waiting = status === 'requestPermission' || (!status && !!awaitingUserSince);
  const sequence = useRef(0);
  const lastAttempt = useRef<{ key: string; reply: InteractionReply } | null>(null);

  useEffect(() => {
    if (!target || !visible) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    const refresh = async () => {
      if (stopped || reading || document.hidden) return;
      clearTimeout(timer);
      reading = true;
      const ticket = ++sequence.current;
      let failed = false;
      try {
        const result = await target.send(target.machineId, target.sessionId, target.userId, {
          action: 'list',
        });
        if (
          stopped ||
          ticket !== sequence.current ||
          result.type !== 'session/list-interactions_response'
        )
          return;
        const pending = result.pending.map(
          ({ interactionId, turnId, toolCall }): PendingPermission => ({
            interactionId,
            turnId,
            // Same wire-to-ACP presentation boundary as findPendingPermissions.
            toolCall: toolCall as PendingPermission['toolCall'],
            permission: toolCall.permissionRequest as PendingPermission['permission'],
            askQuestionMeta: parseAskUserQuestionPermissionMeta(toolCall.permissionRequest._meta),
          })
        );
        setSnapshot({ target, pending, failed: false });
      } catch {
        failed = true;
        if (!stopped && ticket === sequence.current) {
          setSnapshot((prev) => ({
            target,
            pending: prev?.target === target ? prev.pending : [],
            failed: true,
          }));
        }
      } finally {
        reading = false;
        if (!stopped && (waiting || hasPending || status === 'running' || failed)) {
          timer = setTimeout(refresh, failed ? 15_000 : waiting || hasPending ? 5_000 : 15_000);
        }
      }
    };
    void refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [target, visible, connection, status, revision, waiting, awaitingUserSince, hasPending]);

  const respond = useCallback(
    async (entry: PendingPermission, outcome: PermissionOutcome) => {
      const { interactionId, turnId, permission, toolCall } = entry;
      if (!target || !interactionId) throw new Error('Missing interaction owner');
      const requestId = permission.requestId;
      const key = JSON.stringify([interactionId, outcome]);
      let reply = lastAttempt.current?.key === key ? lastAttempt.current.reply : null;
      if (!reply) {
        let signed: InteractionReply['outcome'] = outcome;
        if (runtime?.contentMode === 'e2ee') {
          const prompt = extractPermissionResponsePrompt(toolCall);
          if (!prompt || !runtime.signPermissionResponse) throw new Error('Cannot sign permission');
          const e2eeIntent = await runtime.signPermissionResponse({
            targetMachineId: machineId,
            sessionId,
            requestId,
            prompt,
            outcome,
          });
          signed = { ...outcome, e2eeIntent };
        }
        reply = {
          interactionId,
          turnId,
          requestId,
          responseId: crypto.randomUUID(),
          outcome: signed,
        };
        // An ambiguous transport error can be retried with the identical receipt.
        lastAttempt.current = { key, reply };
      }
      try {
        const result = await target.send(machineId, sessionId, target.userId, {
          action: 'respond',
          reply,
        });
        if (
          result.type !== 'session/respond-interaction_response' ||
          result.disposition === 'rejected'
        ) {
          lastAttempt.current = null;
          throw new Error('Interaction was rejected');
        }
        lastAttempt.current = null;
        ++sequence.current;
        setSnapshot((prev) =>
          prev?.target === target
            ? {
                ...prev,
                pending: prev.pending.filter((item) => item.interactionId !== interactionId),
              }
            : prev
        );
        if (result.disposition === 'stale') throw new Error('Interaction already closed');
      } finally {
        retry();
      }
    },
    [machineId, runtime, sessionId, target, retry]
  );

  return target
    ? {
        pending: current?.pending ?? [],
        waiting,
        loading: !current,
        failed: !!current?.failed,
        retry,
        respond,
      }
    : undefined;
}
