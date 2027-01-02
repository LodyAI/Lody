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
  holdSupported?: boolean;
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
  hold: (entry: PendingPermission) => void;
  isHeld: (entry: PendingPermission) => boolean;
}

type Snapshot = { scopeKey: string; pending: PendingPermission[]; failed: boolean };

const entryHoldKey = (entry: PendingPermission): string =>
  entry.interactionId ?? entry.permission.requestId;

/** Presence wakes the reader. Only the executing CLI can add a button or
 * accept an answer, including when this tab has never read the conversation. */
export function usePendingInteractions({
  runtime,
  machineId,
  sessionId,
  userId,
  supported,
  holdSupported = false,
  visible,
  connection,
  status,
  awaitingUserSince,
}: Source): InteractionQueue | undefined {
  const scopeKey = `${machineId}\0${sessionId}`;
  const send = runtime?.requestSessionInteractions;
  const active = Boolean(supported && send);
  const sendRef = useRef(send);
  sendRef.current = send;
  const userIdRef = useRef(userId ?? '');
  userIdRef.current = userId ?? '';
  const target = useMemo(() => {
    return active ? { machineId, sessionId } : null;
  }, [active, machineId, sessionId]);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [revision, bump] = useState(0);
  const retry = useCallback(() => bump((n) => n + 1), []);
  const current = active && snapshot?.scopeKey === scopeKey ? snapshot : undefined;
  const hasPending = !!current?.pending.length;
  const waiting = status === 'requestPermission' || (!status && !!awaitingUserSince);
  const sequence = useRef(0);
  const lastAttempt = useRef<{ key: string; reply: InteractionReply } | null>(null);
  const [heldState, setHeldState] = useState<{ scopeKey: string; keys: ReadonlySet<string> }>(() => ({
    scopeKey,
    keys: new Set(),
  }));
  const holdSentRef = useRef<{ scopeKey: string; ids: Set<string> }>({
    scopeKey,
    ids: new Set(),
  });
  if (holdSentRef.current.scopeKey !== scopeKey) {
    holdSentRef.current = { scopeKey, ids: new Set() };
  }
  const heldKeys = heldState.scopeKey === scopeKey ? heldState.keys : undefined;

  useEffect(() => {
    if (!target || !visible) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    const refresh = async () => {
      const requestSend = sendRef.current;
      if (stopped || reading || document.hidden || !requestSend) return;
      clearTimeout(timer);
      reading = true;
      const ticket = ++sequence.current;
      let failed = false;
      try {
        const result = await requestSend(target.machineId, target.sessionId, userIdRef.current, {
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
        setSnapshot({ scopeKey, pending, failed: false });
      } catch {
        failed = true;
        if (!stopped && ticket === sequence.current) {
          setSnapshot((prev) => ({
            scopeKey,
            pending: prev?.scopeKey === scopeKey ? prev.pending : [],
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
  }, [target, scopeKey, visible, connection, status, revision, waiting, awaitingUserSince, hasPending]);

  const hold = useCallback(
    (entry: PendingPermission) => {
      const key = entryHoldKey(entry);
      setHeldState((prev) => {
        if (prev.scopeKey === scopeKey && prev.keys.has(key)) return prev;
        const next = prev.scopeKey === scopeKey ? new Set(prev.keys) : new Set<string>();
        next.add(key);
        return { scopeKey, keys: next };
      });
      const requestSend = sendRef.current;
      if (!holdSupported || !target || !requestSend || !entry.interactionId) return;
      const interactionId = entry.interactionId;
      const sent = holdSentRef.current;
      if (sent.ids.has(interactionId)) return;
      sent.ids.add(interactionId);
      void requestSend(target.machineId, target.sessionId, userIdRef.current, {
        action: 'hold',
        hold: {
          interactionId,
          turnId: entry.turnId,
          requestId: entry.permission.requestId,
        },
      }).catch(() => {
        if (holdSentRef.current.scopeKey === scopeKey) {
          holdSentRef.current.ids.delete(interactionId);
        }
      });
    },
    [holdSupported, scopeKey, target]
  );

  const isHeld = useCallback(
    (entry: PendingPermission) => heldKeys?.has(entryHoldKey(entry)) ?? false,
    [heldKeys]
  );

  const respond = useCallback(
    async (entry: PendingPermission, outcome: PermissionOutcome) => {
      const requestSend = sendRef.current;
      const { interactionId, turnId, permission, toolCall } = entry;
      if (!target || !requestSend || !interactionId) throw new Error('Missing interaction owner');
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
        const result = await requestSend(machineId, sessionId, userIdRef.current, {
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
          prev?.scopeKey === scopeKey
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
    [machineId, runtime, scopeKey, sessionId, target, retry]
  );

  return target
    ? {
        pending: current?.pending ?? [],
        waiting,
        loading: !current,
        failed: !!current?.failed,
        retry,
        respond,
        hold,
        isHeld,
      }
    : undefined;
}
