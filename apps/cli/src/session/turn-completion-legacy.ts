import { getSessionRoomId, isLoroRepoDocDeleted, type SessionMeta } from '@lody/shared';
import type { SessionTurnRead } from '@lody/shared/session-data';
import { Effect } from 'effect';
import type { SessionDocument, LoroDocumentManager } from '../lib/loro/doc';
import { reportIfWasmFault } from '../lib/loro/wasm-runtime-health';
import { createSessionBackend, type SessionBackend } from './session-backend';
import {
  awaitNativeWorkSettlement,
  publishTurnCompletion,
  type NativeWorkSettlement,
  type NativeWorkWatch,
} from './turn-completion';

/**
 * @deprecated Promise host adapter for the same execution owner as below. The wait is
 * not completion bookkeeping: it holds no write and ends with the agent or the signal.
 */
export const awaitNativeWorkSettlementLegacy = (
  watch: NativeWorkWatch,
  signal: AbortSignal
): Promise<NativeWorkSettlement> => Effect.runPromise(awaitNativeWorkSettlement(watch), { signal });

/**
 * @deprecated Promise host adapter. Remove when Session execution and history owners
 * consume native effects. The execution service retains this Promise in its host drain.
 */
export const publishTurnCompletionLegacy = (options: {
  completedAt: number;
  alertUser?: boolean;
  /** Only positive evidence from this exact reply can suppress both alerts and unread. */
  quietWhen?: {
    turnId: string;
    matches: (reply: SessionTurnRead) => boolean;
    onQuiet: () => void;
  };
  shouldSettleOnCompletion?: () => boolean;
  sessionDoc: SessionDocument;
  workspaceDocument: Pick<LoroDocumentManager, 'getRemoteStreamsGeneration'> &
    Partial<Pick<LoroDocumentManager, 'getOrCreateSessionDoc' | 'isSessionDocCleaning' | 'repo'>>;
  signal: AbortSignal;
  notify: () => Promise<void>;
}): Promise<void> => {
  const { sessionDoc, workspaceDocument } = options;
  const fromPromise = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: (cause) => cause });
  const isDocLive = (doc: SessionDocument): boolean =>
    !doc.isDestroyed && !workspaceDocument.isSessionDocCleaning?.(doc.sessionId);
  return Effect.runPromise(
    Effect.gen(function* () {
      const remoteGeneration = workspaceDocument.getRemoteStreamsGeneration();
      const isClosedSessionMeta = async (doc: SessionDocument): Promise<boolean> => {
        if (!workspaceDocument.repo?.getDocMeta) return false;
        const roomId = doc.roomId || getSessionRoomId(doc.sessionId);
        const meta = await workspaceDocument.repo.getDocMeta(roomId);
        return (
          isLoroRepoDocDeleted(meta) ||
          Boolean((meta?.meta as Partial<SessionMeta> | undefined)?.isArchived)
        );
      };
      // GC can run between stages. Replace the document and its history backend as a pair.
      type LiveSession = { doc: SessionDocument; backend: SessionBackend };
      const open = async (doc: SessionDocument): Promise<LiveSession> => ({
        doc,
        backend: await createSessionBackend(doc),
      });
      let current = isDocLive(sessionDoc) ? yield* fromPromise(() => open(sessionDoc)) : null;
      const withLiveSession = <A>(run: (session: LiveSession) => Promise<A>) =>
        fromPromise(async () => {
          if (current && isDocLive(current.doc)) return run(current);
          const doc = current?.doc ?? sessionDoc;
          if (!workspaceDocument.getOrCreateSessionDoc) {
            current ??= await open(doc);
          } else if (await isClosedSessionMeta(doc)) {
            current = null;
            return;
          } else {
            current = await open(await workspaceDocument.getOrCreateSessionDoc(doc.sessionId));
          }
          return run(current);
        });

      const { quietWhen } = options;
      const quiet =
        quietWhen &&
        (yield* withLiveSession(async ({ backend }) =>
          quietWhen.matches(await backend.readTurn(quietWhen.turnId))
        ).pipe(
          Effect.catch((error) => {
            reportIfWasmFault(error);
            return Effect.succeed(false);
          })
        ));
      const delivery = quiet ? { alertUser: false, notify: quietWhen.onQuiet } : options;
      yield* publishTurnCompletion({
        persist: withLiveSession(({ backend }) => backend.flushLocalWrites()),
        // This ends only a read waiter. Repo/backend owners retain raw synchronization;
        // no publication is chained onto its Promise after the Effect deadline.
        confirm: Effect.gen(function* () {
          if (remoteGeneration === undefined) return true;
          if (workspaceDocument.getRemoteStreamsGeneration() !== remoteGeneration) return false;
          const synced = yield* withLiveSession(({ backend }) =>
            backend.waitUntilSynced({ timeoutMs: 4_000 })
          );
          if (!current) return true;
          return (
            synced === true && workspaceDocument.getRemoteStreamsGeneration() === remoteGeneration
          );
        }),
        publishUnread: withLiveSession(({ doc }) =>
          doc.setLastMessageAt(options.completedAt, {
            alertUser: delivery.alertUser,
            settleIfLatest: options.shouldSettleOnCompletion?.() === true,
          })
        ),
        notify: fromPromise(async () => {
          const doc = current?.doc;
          if (doc && (isDocLive(doc) || !(await isClosedSessionMeta(doc)))) await delivery.notify();
        }),
      });
    }),
    { signal: options.signal }
  );
};
