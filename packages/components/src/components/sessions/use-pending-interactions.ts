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
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
  type CanonicalInteractionAnswer,
  type CanonicalInteractionRow,
} from '../../providers/canonical-app-server-registry';
import type { PendingPermission } from './pending-permission-queue';

interface Source {
  runtime: WorkspaceRuntime | null;
  machineId: MachineId;
  sessionId: SessionId;
  userId?: string | null;
  historyBackend?: string;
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

/** The watch opens before a new conversation exists, and ends with the connection. */
const WATCH_REOPEN_MS = [500, 1_000, 2_000, 5_000];

type Snapshot = { target: object; pending: PendingPermission[]; failed: boolean };

function mapOutcomeToCanonicalAnswer(outcome: PermissionOutcome): {
  answer: CanonicalInteractionAnswer;
  meta?: Readonly<Record<string, unknown>>;
} {
  if (outcome.outcome === 'selected') {
    const rawMeta = outcome._meta;
    const meta =
      rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
        ? (rawMeta as Record<string, unknown>)
        : undefined;
    return {
      answer: { kind: 'select', optionIds: [outcome.optionId] },
      ...(meta ? { meta } : {}),
    };
  }
  return { answer: { kind: 'cancel' } };
}

function projectCanonicalInteractionRow(row: CanonicalInteractionRow): PendingPermission {
  const rawTc =
    row.toolCall && typeof row.toolCall === 'object' && !Array.isArray(row.toolCall)
      ? row.toolCall
      : null;
  const rawPerm =
    rawTc?.permissionRequest &&
    typeof rawTc.permissionRequest === 'object' &&
    !Array.isArray(rawTc.permissionRequest)
      ? (rawTc.permissionRequest as Record<string, unknown>)
      : null;
  const permission = {
    requestId: row.requestId,
    options: row.options.map((opt) => ({
      optionId: opt.optionId,
      name: opt.name,
      kind: opt.kind,
    })),
    ...(rawPerm?._meta && typeof rawPerm._meta === 'object' ? { _meta: rawPerm._meta } : {}),
  } as PendingPermission['permission'];
  const toolCall = (
    rawTc
      ? {
          ...rawTc,
          type: 'tool_call',
          toolCallId:
            typeof rawTc.toolCallId === 'string' && rawTc.toolCallId.length > 0
              ? rawTc.toolCallId
              : row.requestId,
          title: typeof rawTc.title === 'string' ? rawTc.title : (row.title ?? ''),
          kind: typeof rawTc.kind === 'string' ? rawTc.kind : (row.kind ?? 'other'),
          status: typeof rawTc.status === 'string' ? rawTc.status : 'pending',
          permissionRequest: permission,
        }
      : {
          type: 'tool_call',
          toolCallId: row.requestId,
          title: row.title ?? '',
          kind: row.kind ?? 'other',
          status: 'pending',
          permissionRequest: permission,
        }
  ) as PendingPermission['toolCall'];

  return {
    interactionId: row.bindingToken,
    bindingToken: row.bindingToken,
    turnId: row.turnId ?? '',
    toolCall,
    permission,
    askQuestionMeta: parseAskUserQuestionPermissionMeta(permission._meta),
  };
}

/** Presence wakes the reader. Only the executing CLI can add a button or
 * accept an answer, including when this tab has never read the conversation. */
export function usePendingInteractions({
  runtime,
  machineId,
  sessionId,
  userId,
  historyBackend,
  supported,
  visible,
  connection,
  status,
  awaitingUserSince,
}: Source): InteractionQueue | undefined {
  const [canonicalFallbackKey, setCanonicalFallbackKey] = useState<string | null>(null);
  const targetKey = runtime ? `${runtime.workspaceId}:${sessionId}:${machineId}` : '';

  const canonicalTarget = useMemo(() => {
    if (
      !supported ||
      !runtime ||
      runtime.contentMode === 'e2ee' ||
      historyBackend !== 'roost' ||
      canonicalFallbackKey === targetKey
    ) {
      return null;
    }
    const provider = getCanonicalWorkspaceTransportProvider();
    const dataTransport = provider?.createWorkspaceDataTransport?.(runtime.workspaceId) ?? null;
    const inputTransport = provider?.createInputTransport?.(runtime.workspaceId) ?? null;
    if (!dataTransport?.watchInteractions || !inputTransport?.respondInteraction) {
      return null;
    }
    return { dataTransport, inputTransport, sessionId, workspaceId: runtime.workspaceId };
  }, [supported, runtime, historyBackend, canonicalFallbackKey, targetKey, sessionId]);

  const legacyTarget = useMemo(() => {
    if (canonicalTarget) return null;
    const send = runtime?.requestSessionInteractions;
    return supported && send ? { send, machineId, sessionId, userId: userId ?? '' } : null;
  }, [canonicalTarget, runtime, machineId, sessionId, userId, supported]);

  const activeTarget = canonicalTarget ?? legacyTarget;
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [revision, bump] = useState(0);
  const retry = useCallback(() => bump((n) => n + 1), []);
  const current = activeTarget && snapshot?.target === activeTarget ? snapshot : undefined;
  const hasPending = !!current?.pending.length;
  const waiting = status === 'requestPermission' || (!status && !!awaitingUserSince);
  const sequence = useRef(0);
  const reopenAttempts = useRef(0);
  const lastAttempt = useRef<{ key: string; reply: InteractionReply } | null>(null);

  useEffect(() => {
    if (!canonicalTarget || !visible) return;
    let stopped = false;
    let reopenTimer: ReturnType<typeof setTimeout> | undefined;
    const reopen = () => {
      if (stopped || reopenTimer) return;
      const attempt = Math.min(reopenAttempts.current++, WATCH_REOPEN_MS.length - 1);
      reopenTimer = setTimeout(retry, WATCH_REOPEN_MS[attempt]);
    };
    let handle: { close(): void | Promise<void> } | null = null;
    const closeHandle = () => {
      if (!handle) return;
      const toClose = handle;
      handle = null;
      void toClose.close();
    };
    const applyItems = (items: readonly CanonicalInteractionRow[]) => {
      if (stopped) return;
      reopenAttempts.current = 0;
      const pending = items.map(projectCanonicalInteractionRow);
      setSnapshot({ target: canonicalTarget, pending, failed: false });
    };
    void canonicalTarget.dataTransport
      .watchInteractions(canonicalTarget.sessionId, (event) => {
        if (stopped) return;
        if (event.kind === 'snapshot' || event.kind === 'replace') {
          applyItems(event.items);
        } else if (event.kind === 'upsert') {
          const incoming = event.items.map(projectCanonicalInteractionRow);
          setSnapshot((prev) => {
            const base = prev?.target === canonicalTarget ? prev.pending : [];
            const byReq = new Map(base.map((item) => [item.permission.requestId, item]));
            for (const row of incoming) {
              byReq.set(row.permission.requestId, row);
            }
            return { target: canonicalTarget, pending: [...byReq.values()], failed: false };
          });
        } else if (event.kind === 'closed' || event.kind === 'invalidated') {
          setSnapshot((prev) => ({
            target: canonicalTarget,
            pending: prev?.target === canonicalTarget ? prev.pending : [],
            failed: true,
          }));
          reopen();
        }
      })
      .then(
        (opened) => {
          if (stopped) {
            void opened.close();
            return;
          }
          handle = opened;
        },
        (error: unknown) => {
          if (stopped) return;
          if (isCanonicalUnsupportedError(error)) {
            setCanonicalFallbackKey(targetKey);
            return;
          }
          setSnapshot((prev) => ({
            target: canonicalTarget,
            pending: prev?.target === canonicalTarget ? prev.pending : [],
            failed: true,
          }));
          reopen();
        }
      );

    return () => {
      stopped = true;
      clearTimeout(reopenTimer);
      closeHandle();
    };
  }, [canonicalTarget, visible, connection, revision, targetKey, retry]);

  useEffect(() => {
    if (!legacyTarget || !visible) return;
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
        const result = await legacyTarget.send(
          legacyTarget.machineId,
          legacyTarget.sessionId,
          legacyTarget.userId,
          { action: 'list' }
        );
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
        setSnapshot({ target: legacyTarget, pending, failed: false });
      } catch {
        failed = true;
        if (!stopped && ticket === sequence.current) {
          setSnapshot((prev) => ({
            target: legacyTarget,
            pending: prev?.target === legacyTarget ? prev.pending : [],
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
  }, [legacyTarget, visible, connection, status, revision, waiting, awaitingUserSince, hasPending]);

  const respond = useCallback(
    async (entry: PendingPermission, outcome: PermissionOutcome) => {
      if (
        canonicalTarget &&
        entry.bindingToken &&
        canonicalTarget.inputTransport.respondInteraction
      ) {
        const { answer, meta } = mapOutcomeToCanonicalAnswer(outcome);
        let result:
          | Awaited<
              ReturnType<NonNullable<typeof canonicalTarget.inputTransport.respondInteraction>>
            >
          | undefined;
        try {
          result = await canonicalTarget.inputTransport.respondInteraction({
            sessionId: canonicalTarget.sessionId,
            requestId: entry.permission.requestId,
            bindingToken: entry.bindingToken,
            answer,
            ...(meta !== undefined ? { meta } : {}),
          });
        } catch (error) {
          if (!isCanonicalUnsupportedError(error)) throw error;
          setCanonicalFallbackKey(targetKey);
        }
        if (result) {
          setSnapshot((prev) =>
            prev?.target === canonicalTarget
              ? {
                  ...prev,
                  pending: prev.pending.filter((item) => item.bindingToken !== entry.bindingToken),
                }
              : prev
          );
          if (
            result.outcome === 'stale' ||
            result.outcome === 'expired' ||
            result.outcome === 'withdrawn'
          ) {
            throw new Error('Interaction already closed');
          }
          return;
        }
      }

      const fallbackSend = legacyTarget?.send ?? runtime?.requestSessionInteractions;
      const fallbackUserId = legacyTarget?.userId ?? userId ?? '';
      const { interactionId, turnId, permission, toolCall } = entry;
      if (!fallbackSend || !interactionId) throw new Error('Missing interaction owner');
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
        const result = await fallbackSend(machineId, sessionId, fallbackUserId, {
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
          prev?.target === activeTarget
            ? {
                ...prev,
                pending: prev.pending.filter(
                  (item) =>
                    item.interactionId !== interactionId && item.permission.requestId !== requestId
                ),
              }
            : prev
        );
        if (result.disposition === 'stale') throw new Error('Interaction already closed');
      } finally {
        retry();
      }
    },
    [
      activeTarget,
      canonicalTarget,
      legacyTarget,
      machineId,
      runtime,
      sessionId,
      targetKey,
      userId,
      retry,
    ]
  );

  return activeTarget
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
