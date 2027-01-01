import { useCallback } from 'react';
import { useAtomValue, useStore } from 'jotai';
import {
  getSessionRoomId,
  type SessionId,
  type SessionMeta,
  type PermissionOutcome,
  type PermissionResponsePromptBinding,
} from '@lody/shared';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
  type CanonicalInteractionAnswer,
  type CanonicalInteractionRow,
  type CanonicalWorkspaceDataTransport,
} from '../providers/canonical-app-server-registry';

function mapPermissionOutcomeToCanonicalAnswer(
  outcome: PermissionOutcome
): CanonicalInteractionAnswer {
  if (outcome.outcome === 'selected') {
    return { kind: 'select', optionIds: [outcome.optionId] };
  }
  return { kind: 'cancel' };
}

/**
 * Resolves the opaque server-issued `bindingToken` for `requestId` from the
 * canonical `Query::Interactions` watch without fabricating or bypassing it.
 */
async function resolveCanonicalBindingToken(
  dataTransport: CanonicalWorkspaceDataTransport,
  sessionId: string,
  requestId: string
): Promise<string | null> {
  let watchHandle: { close(): void | Promise<void> } | null = null;
  let closed = false;
  const closeOnce = () => {
    if (closed || !watchHandle) return;
    closed = true;
    const handle = watchHandle;
    watchHandle = null;
    void handle.close();
  };
  try {
    return await new Promise<string | null>((resolve, reject) => {
      let settled = false;
      const finish = (token: string | null, err?: unknown) => {
        if (settled) return;
        settled = true;
        if (err !== undefined) reject(err);
        else resolve(token);
      };
      void dataTransport
        .watchInteractions(sessionId, (event) => {
          if (event.kind === 'snapshot' || event.kind === 'replace' || event.kind === 'upsert') {
            const matched: CanonicalInteractionRow | undefined = event.items.find(
              (item) => item.requestId === requestId
            );
            if (matched?.bindingToken) {
              finish(matched.bindingToken);
              return;
            }
            if (event.kind === 'snapshot' || event.kind === 'replace') {
              finish(null);
            }
          } else if (event.kind === 'closed' || event.kind === 'invalidated') {
            finish(null);
          }
        })
        .then(
          (handle) => {
            watchHandle = handle;
            if (settled) {
              closeOnce();
            }
          },
          (error) => finish(null, error)
        );
    });
  } finally {
    closeOnce();
  }
}

/**
 * Hook to handle permission responses. When canonical `Query::Interactions`
 * and `interaction/respond` are active for the workspace, replies go through
 * canonical `interaction/respond` carrying the opaque server-issued
 * `bindingToken`; otherwise (or on explicit `unsupported`), falls back to
 * `runtime.writer.respondSessionPermission`.
 */
export function usePermissionResponse() {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const store = useStore();

  const respondToPermission = useCallback(
    async (
      sessionId: SessionId,
      requestId: string,
      outcome: PermissionOutcome,
      options?: {
        turnId?: string;
        prompt?: PermissionResponsePromptBinding | null;
        bindingToken?: string;
      }
    ): Promise<void> => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }

      const roomId = getSessionRoomId(sessionId);
      const cachedMeta = store.get(sessionMetaCacheAtom)[roomId];
      const meta =
        cachedMeta ?? ((await runtime.repo?.getDocMeta?.(roomId))?.meta as SessionMeta | undefined);
      const provider =
        runtime.contentMode !== 'e2ee' && meta?.historyBackend === 'roost'
          ? getCanonicalWorkspaceTransportProvider()
          : null;
      const inputTransport = provider?.createInputTransport?.(runtime.workspaceId);
      const dataTransport = provider?.createWorkspaceDataTransport?.(runtime.workspaceId);

      if (inputTransport?.respondInteraction && (options?.bindingToken || dataTransport)) {
        try {
          const bindingToken =
            options?.bindingToken ??
            (dataTransport
              ? await resolveCanonicalBindingToken(dataTransport, sessionId, requestId)
              : null);
          if (bindingToken) {
            const rawMeta = outcome.outcome === 'selected' ? outcome._meta : undefined;
            const metaPayload =
              rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
                ? (rawMeta as Record<string, unknown>)
                : undefined;
            await inputTransport.respondInteraction({
              sessionId,
              requestId,
              bindingToken,
              answer: mapPermissionOutcomeToCanonicalAnswer(outcome),
              ...(metaPayload !== undefined ? { meta: metaPayload } : {}),
            });
            return;
          }
        } catch (error) {
          if (!isCanonicalUnsupportedError(error)) {
            throw error;
          }
        }
      }

      // Awaiting the writer call is the accept boundary: the local authored
      // write is durable, so there's no need to block on remote sync.
      await runtime.writer.respondSessionPermission(sessionId, requestId, outcome, options);
    },
    [runtime, store]
  );

  return { respondToPermission, isReady: !!runtime };
}
