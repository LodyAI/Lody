import type { SessionId } from '@lody/shared';
import type { SessionInputAcceptanceResult } from '@lody/shared/session-data';
import type { SessionSendResources } from './session-send-resources';
import type { PendingSessionSend } from './session-pending-sends';
import { isSavedQueueEdit } from './session-send-status';
import type { SessionInputStorage, StoredSessionInput } from './session-input-storage';
import { SessionHistoryRequestError } from './roost-history-error';

/** Proven source-side refusal before owner history is invoked. */
export class SessionInputNotSentError extends Error {}

/** The queue row committed locally; only the signal that wakes its machine failed. */
export class QueueSignalError extends Error {}
const refusalCodes = new Set([
  'session_metadata_pending',
  'session_owner_mismatch',
  'session_unavailable',
  'session_identity_mismatch',
  'session_backend_mismatch',
]);
const didNotStart = (error: unknown) =>
  error instanceof SessionInputNotSentError ||
  (error instanceof SessionHistoryRequestError &&
    error.failure.source === 'remote' &&
    refusalCodes.has(error.failure.code));

type InputPorts = {
  resources: Pick<SessionSendResources, 'run'>;
  storage: SessionInputStorage;
  lock<T>(sessionId: SessionId, signal: AbortSignal, work: () => Promise<T>): Promise<T>;
  write(
    send: PendingSessionSend,
    signal: AbortSignal
  ): Promise<SessionInputAcceptanceResult & { readonly dispatchHandled?: boolean }>;
  prepareIntent?(send: PendingSessionSend, signal: AbortSignal): Promise<string>;
  lookup(send: PendingSessionSend, signal: AbortSignal): Promise<SessionInputAcceptanceResult>;
  deliver(
    send: PendingSessionSend,
    signal: AbortSignal,
    receipt: SessionInputAcceptanceResult & { readonly dispatchHandled?: boolean }
  ): Promise<void | SessionInputAcceptanceResult>;
  confirmed?(send: PendingSessionSend): void;
  visible(send: PendingSessionSend, signal: AbortSignal): Promise<boolean>;
  /** True when a submit/lookup error is a definite server refusal that must stop retrying. */
  isExplicitRefusal?(error: unknown): boolean;
  /** Roll back optimistic cancel removal when persisting the cancel mark fails (e.g. cloud abandon error). */
  rollbackCancelOnError?: boolean;
  unknownMessage(): string;
  changed?: () => void;
  /** Content-free diagnostics: ids, states, stages and error messages, never input text. */
  diagnose?(
    level: 'warn' | 'info',
    event: SessionInputDiagnosticEvent,
    details: SessionInputDiagnostic
  ): void;
  paused?: boolean;
};

export type SessionInputDiagnosticEvent =
  | 'session_input.stalled'
  | 'session_input.slow'
  | 'session_input.resolved';
export type SessionInputDiagnostic = {
  sessionId: string;
  inputId?: string;
  state?: StoredSessionInput['state'];
  /** The step that failed, is still running (`slow`) or confirmed it (`resolved`). */
  stage: 'lock' | 'write' | 'lookup' | 'deliver' | 'visible' | 'stored-failed' | 'unobserved';
  /** Inputs of the same conversation ordered behind this one; they wait until it resolves. */
  waiting?: number;
  error?: string;
  elapsedMs?: number;
};

/** A stage still running after this is reported once as `slow`; it keeps running. */
export const SESSION_INPUT_SLOW_STAGE_MS = 15_000;

/** Ready-input lifecycle. The workspace's native send scope owns every raw I/O task. */
export function createAcceptedSessionInputs(ports: InputPorts) {
  let sends: readonly PendingSessionSend[] = [];
  let closed = false;
  let paused = ports.paused ?? false;
  let localSequence = 0;
  let revision = 0;
  let initializationFailure: unknown;
  const listeners = new Set<() => void>();
  const saving = new Map<string, Promise<void>>();
  const running = new Map<SessionId, Promise<void>>();
  const controllers = new Map<SessionId, AbortController>();
  const deliveries = new Map<
    string,
    { kind: PendingSessionSend['delivery']['kind']; completed: boolean }
  >();
  const hasCompleted = (id: string) => deliveries.get(id)?.completed === true;
  const fullyHostOwned = (send: PendingSessionSend) =>
    !!send.operation && !(send.delivery.kind === 'dispatch' && send.delivery.interruptTurnId);
  const rememberDelivery = (send: Pick<PendingSessionSend, 'id' | 'delivery'>) => {
    if (!deliveries.has(send.id))
      deliveries.set(send.id, { kind: send.delivery.kind, completed: false });
  };
  const requested = new Map<SessionId, number>();
  const canceled = new Set<string>();
  // One report per input/state/error, so a repeatedly retried stall does not flood the log.
  const reported = new Map<string, string>();
  const diagnose = (
    level: 'warn' | 'info',
    event: SessionInputDiagnosticEvent,
    details: SessionInputDiagnostic
  ) => {
    try {
      ports.diagnose?.(level, event, details);
    } catch {
      // Diagnostics only.
    }
  };
  const stalled = (details: SessionInputDiagnostic & { inputId: string }) => {
    const key = `${details.state}:${details.stage}:${details.error ?? ''}`;
    if (reported.get(details.inputId) === key) return;
    reported.set(details.inputId, key);
    diagnose('warn', 'session_input.stalled', details);
  };
  /** Closes an earlier stall report once the owner confirms the same input. */
  const resolved = (details: SessionInputDiagnostic & { inputId: string }) => {
    if (reported.delete(details.inputId)) diagnose('info', 'session_input.resolved', details);
  };
  /** Reports a stage that has not settled in time; the stage itself is not interrupted. */
  const watch = async <T>(details: SessionInputDiagnostic, work: () => Promise<T>): Promise<T> => {
    if (!ports.diagnose) return work();
    const timer = setTimeout(
      () =>
        diagnose('warn', 'session_input.slow', {
          ...details,
          elapsedMs: SESSION_INPUT_SLOW_STAGE_MS,
        }),
      SESSION_INPUT_SLOW_STAGE_MS
    );
    try {
      return await work();
    } finally {
      clearTimeout(timer);
    }
  };
  /** The session lease is shared by every window; report a wait that has not acquired it. */
  const lock = <T>(sessionId: SessionId, signal: AbortSignal, work: () => Promise<T>) => {
    if (!ports.diagnose) return ports.lock(sessionId, signal, work);
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      timer = undefined;
      diagnose('warn', 'session_input.slow', {
        sessionId,
        stage: 'lock',
        elapsedMs: SESSION_INPUT_SLOW_STAGE_MS,
      });
    }, SESSION_INPUT_SLOW_STAGE_MS);
    const acquired = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    return ports
      .lock(sessionId, signal, () => {
        acquired();
        return work();
      })
      .finally(acquired);
  };
  const waitForChange = (signal: AbortSignal, observed: number) =>
    new Promise<void>((resolve, reject) => {
      const finish = () => {
        listeners.delete(finish);
        signal.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        listeners.delete(finish);
        reject(new DOMException('Input wait canceled', 'AbortError'));
      };
      listeners.add(finish);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted || closed) abort();
      else if (revision !== observed) finish();
    });
  let saveTail: Promise<void> = Promise.resolve();
  const publish = (next: readonly PendingSessionSend[]) => {
    sends = next;
    revision += 1;
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        console.error('Accepted input observer failed', error);
      }
    }
  };
  const removeVisible = (id: string) => publish(sends.filter((send) => send.id !== id));
  const project = (row: StoredSessionInput, sending = false) => {
    if (closed || row.canceled || canceled.has(row.id)) {
      removeVisible(row.id);
      return;
    }
    const send: PendingSessionSend = {
      ...row.send,
      creation: row.state === 'confirmed' ? undefined : row.send.creation,
      persisted: true,
      inputState: sending || row.state === 'queued' ? 'sending' : row.state,
      ...(row.error ? { error: row.error } : {}),
    };
    const found = sends.findIndex((value) => value.id === row.id);
    publish(
      found < 0 ? [...sends, send] : sends.map((value, index) => (index === found ? send : value))
    );
  };
  // Stored legacy edits are local copies only. Even after restart or an
  // explicit retry they never reach a history port or gate the Session FIFO.
  const deliverable = ({ send }: StoredSessionInput) => !send.queueReplace || !!send.owner;
  const load = async () => {
    const rows = await ports.storage.list();
    if (closed) return rows;
    const active = rows.filter(deliverable);
    for (const row of active) rememberDelivery(row.send);
    const storedIds = new Set(rows.map((row) => row.id));
    const retained = sends.filter(
      (send) => !send.persisted && !storedIds.has(send.id) && !canceled.has(send.id)
    );
    publish([
      ...rows
        .filter((row) => !row.canceled && !canceled.has(row.id))
        .map((row) => ({
          ...row.send,
          creation: row.state === 'confirmed' ? undefined : row.send.creation,
          persisted: true,
          inputState: row.state === 'queued' ? ('sending' as const) : row.state,
          ...(row.error ? { error: row.error } : {}),
        })),
      ...retained,
    ]);
    return active;
  };
  const initialized = ports.resources
    .run(
      async () => {
        await load();
      },
      undefined,
      { protectExit: false }
    )
    .catch((error: unknown) => {
      initializationFailure = error;
    });
  const ensureInitialized = async () => {
    await initialized;
    if (initializationFailure) {
      await load();
      initializationFailure = undefined;
    }
  };

  /** `waiting` counts later inputs of the same conversation held behind this one. */
  const process = async (
    row: StoredSessionInput,
    signal: AbortSignal,
    waiting = 0
  ): Promise<boolean> => {
    if (row.canceled || canceled.has(row.id)) return true;
    if (!deliverable(row)) throw new Error('Cannot deliver a local queue edit');
    const base = { sessionId: row.send.sessionId, inputId: row.id, waiting };
    if (row.state === 'failed') {
      project(row);
      stalled({ ...base, state: 'failed', stage: 'stored-failed', error: row.error });
      return false;
    }
    let current = row;
    let stage: SessionInputDiagnostic['stage'] = row.state === 'queued' ? 'write' : 'lookup';
    const step = <T>(next: SessionInputDiagnostic['stage'], work: () => Promise<T>) => {
      stage = next;
      return watch({ ...base, state: current.state, stage: next }, work);
    };
    try {
      let receipt: SessionInputAcceptanceResult & { readonly dispatchHandled?: boolean };
      if (row.state === 'queued') {
        // A crash after handoff must recover by query, never a new append.
        const intent =
          ports.prepareIntent && !row.send.entry.e2eeIntent
            ? await ports.prepareIntent(row.send, signal)
            : undefined;
        if (closed || signal.aborted || canceled.has(row.id)) return false;
        const prepared = await ports.storage.patch(row.id, {
          state: 'unknown',
          error: undefined,
          ...(intent
            ? { send: { ...row.send, entry: { ...row.send.entry, e2eeIntent: intent } } }
            : {}),
        });
        if (!prepared || prepared.canceled) return true;
        current = prepared;
        project(current, true);
        receipt = await step('write', () => ports.write(current.send, signal));
      } else {
        receipt = await step('lookup', () => ports.lookup(current.send, signal));
        if (
          receipt.status === 'unobserved' &&
          row.state === 'confirmed' &&
          current.send.operation
        ) {
          // A stale replica cannot revoke the owner's earlier receipt.
          // Keep the local body until the matching version is visible.
          // This operation made no new progress. Do not repeatedly reread
          // it under the Session lock while the control replica catches up.
          deliveries.set(row.id, { kind: current.send.delivery.kind, completed: true });
          return true;
        }
        if (receipt.status === 'unobserved') {
          // Absence is not non-delivery evidence. The immutable acceptance
          // operation can safely converge with a late original request using
          // the very same identity and payload, including retired generations.
          const stored = await ports.storage.get(row.id);
          if (!stored || stored.canceled || signal.aborted || closed || canceled.has(row.id))
            return true;
          receipt = await step('write', () => ports.write(stored.send, signal));
        }
      }
      if (signal.aborted || closed || canceled.has(row.id)) return false;
      // Another window may have canceled this stored input while owner I/O
      // held the session lease. Its persisted fence also governs this worker.
      const latest = await ports.storage.get(row.id);
      if (!latest || latest.canceled) {
        removeVisible(row.id);
        return true;
      }
      current = latest;
      if (receipt.status === 'unobserved') {
        const unresolved = await ports.storage.patch(row.id, {
          state: 'unknown',
          error: ports.unknownMessage(),
        });
        if (unresolved) project(unresolved);
        stalled({ ...base, state: 'unknown', stage: 'unobserved', error: ports.unknownMessage() });
        ports.changed?.();
        return false;
      }
      if (!receipt.active) {
        // Accepted history was subsequently removed. A retry cannot resurrect it.
        await ports.storage.remove(row.id);
        removeVisible(row.id);
        ports.changed?.();
        return true;
      }
      if (signal.aborted || closed || canceled.has(row.id)) return false;
      ports.confirmed?.(current.send);
      current =
        (await ports.storage.patch(row.id, { state: 'confirmed', error: undefined })) ?? current;
      if (current.canceled) return true;
      resolved({ ...base, state: 'confirmed', stage });
      // The host has already accepted both the body and the request. There
      // is no second client-side offer to fence for a versioned Steer or an
      // atomic App Server submission (`dispatchHandled: true`).
      if (fullyHostOwned(current.send) || receipt.dispatchHandled) {
        deliveries.set(row.id, { kind: current.send.delivery.kind, completed: true });
      }
      project(current);
      if (!hasCompleted(row.id)) {
        // A guide may already have reached ACP even when no reply made it back.
        // Persist this fence before offering it and never offer again on restore.
        if (current.send.delivery.kind !== 'guide' || !current.deliveryStarted) {
          if (current.send.delivery.kind === 'guide') {
            current = (await ports.storage.patch(row.id, { deliveryStarted: true })) ?? current;
          }
          if (!current.canceled && !signal.aborted && !closed && !canceled.has(row.id)) {
            const delivered = await step('deliver', () =>
              ports.deliver(current.send, signal, receipt)
            );
            if (delivered?.status === 'accepted' && !delivered.active) {
              await ports.storage.remove(row.id);
              removeVisible(row.id);
              ports.changed?.();
              return true;
            }
          }
        }
        deliveries.set(row.id, { kind: current.send.delivery.kind, completed: true });
      }
      if (signal.aborted || closed || canceled.has(row.id)) return false;
      if (await step('visible', () => ports.visible(current.send, signal))) {
        await ports.storage.remove(row.id);
        removeVisible(row.id);
      } else project(current);
      ports.changed?.();
      return true;
    } catch (error) {
      if (signal.aborted || closed || canceled.has(row.id)) return false;
      const next = await ports.storage.patch(row.id, {
        state:
          current.state === 'confirmed'
            ? 'confirmed'
            : current.state === 'queued' ||
                (row.state === 'queued' && didNotStart(error)) ||
                ports.isExplicitRefusal?.(error)
              ? 'failed'
              : 'unknown',
        error: error instanceof Error ? error.message : ports.unknownMessage(),
      });
      if (next) project(next);
      stalled({
        ...base,
        state: next?.state ?? current.state,
        stage,
        error: error instanceof Error ? error.message : ports.unknownMessage(),
      });
      ports.changed?.();
      return false;
    }
  };

  const drain = (sessionId: SessionId) => {
    const generation = (requested.get(sessionId) ?? 0) + 1;
    requested.set(sessionId, generation);
    if (closed || paused || running.has(sessionId)) return;
    const controller = new AbortController();
    controllers.set(sessionId, controller);
    const work = ports.resources
      .run(
        async (signal) => {
          await ensureInitialized();
          await lock(sessionId, signal, async () => {
            // Storage is shared across windows; reread under the session lease.
            for (;;) {
              if (signal.aborted || closed) return;
              if (
                sends.some(
                  (send) =>
                    send.sessionId === sessionId && !send.persisted && !canceled.has(send.id)
                )
              )
                return;
              const rows = await ports.storage.list(sessionId, 'delivery');
              let madeProgress = false;
              for (const [index, row] of rows.entries()) {
                if (signal.aborted || closed) return;
                if (row.canceled) {
                  await ports.storage.remove(row.id);
                  removeVisible(row.id);
                  madeProgress = true;
                  continue;
                }
                // A cancellation that failed to persist its mark still fences this
                // window. Skipping is not progress: a later cancellation marks and
                // removes the row, while relisting it here would spin under the lease.
                if (canceled.has(row.id)) continue;
                if (hasCompleted(row.id) && row.state === 'confirmed') continue;
                if (!(await process(row, signal, rows.length - index - 1))) return;
                madeProgress = true;
              }
              if (!madeProgress) return;
            }
          });
        },
        controller.signal,
        { protectExit: false }
      )
      .catch((error: unknown) => {
        if (closed || controller.signal.aborted) return;
        publish(
          sends.map((send) =>
            send.sessionId === sessionId
              ? { ...send, error: error instanceof Error ? error.message : ports.unknownMessage() }
              : send
          )
        );
      })
      .finally(() => {
        running.delete(sessionId);
        controllers.delete(sessionId);
        if (!closed && requested.get(sessionId) !== generation) drain(sessionId);
      });
    running.set(sessionId, work);
  };

  const resume = async () => {
    await ensureInitialized();
    if (closed) return;
    paused = false;
    const rows = await ports.resources.run(async () => load(), undefined, { protectExit: false });
    for (const id of new Set(rows.map((row) => row.send.sessionId))) drain(id);
  };
  const cancelWhere = async (match: (send: PendingSessionSend) => boolean) => {
    const local = sends.filter((send) => match(send) && !isSavedQueueEdit(send));
    if (local.length > 0) {
      for (const send of local) canceled.add(send.id);
      publish(sends.filter((send) => !canceled.has(send.id)));
    }
    await initialized;
    if (local.length > 0) {
      await Promise.all(local.map((send) => saving.get(send.id)));
    }
    const patched = new Set<string>();
    const selected = await ports.resources
      .run(async () => {
        // A window's projection can lag BroadcastChannel delivery. Cancellation
        // must discover shared durable work independently of its visible rows.
        const stored = (await ports.storage.list()).filter((row) => match(row.send));
        const all = [
          ...new Map(
            [...local, ...stored.map((row) => row.send)].map((send) => [send.id, send])
          ).values(),
        ];
        const active: PendingSessionSend[] = [];
        try {
          for (const send of all) {
            if (send.queueReplace && !send.owner) {
              // A draft owns no dispatch. Discarding it must not abort or wait
              // behind a different input using the same Session lease.
              await ports.storage.remove(send.id);
              removeVisible(send.id);
              ports.changed?.();
              continue;
            }
            active.push(send);
            canceled.add(send.id);
            await ports.storage.patch(send.id, { canceled: true });
            patched.add(send.id);
          }
        } catch (error) {
          if (ports.rollbackCancelOnError) {
            // Never leave an un-canceled cloud row hidden from the UI when abandon fails.
            for (const send of all) {
              if (!patched.has(send.id)) canceled.delete(send.id);
            }
            await load().catch(() => {});
          }
          throw error;
        }
        return active;
      })
      .catch(async (error: unknown) => {
        if (ports.rollbackCancelOnError) {
          for (const send of local) {
            if (!patched.has(send.id)) canceled.delete(send.id);
          }
          await load().catch(() => {});
        }
        throw error;
      });
    if (selected.length === 0) return;
    publish(sends.filter((send) => !canceled.has(send.id)));
    for (const sessionId of new Set(selected.map((send) => send.sessionId)))
      controllers.get(sessionId)?.abort();
    await Promise.all(selected.map((send) => running.get(send.sessionId)));
    await ports.resources.run(async (signal) => {
      for (const sessionId of new Set(selected.map((send) => send.sessionId))) {
        await lock(sessionId, signal, async () => {
          for (const send of selected.filter((value) => value.sessionId === sessionId)) {
            if ((await ports.storage.get(send.id))?.canceled) await ports.storage.remove(send.id);
          }
        });
      }
    });
    ports.changed?.();
    for (const sessionId of new Set(selected.map((send) => send.sessionId))) drain(sessionId);
  };
  const persist = (owned: PendingSessionSend) => {
    if (closed || canceled.has(owned.id) || saving.has(owned.id)) return;
    if (owned.error !== undefined) {
      publish(sends.map((send) => (send.id === owned.id ? { ...send, error: undefined } : send)));
    }
    const predecessor = saveTail;
    let saved = false;
    const work = ports.resources
      .run(async () => {
        await predecessor;
        await ensureInitialized();
        const blocked = sends.find(
          (send) =>
            send.sessionId === owned.sessionId &&
            !send.persisted &&
            send.sequence < owned.sequence &&
            !canceled.has(send.id)
        );
        if (blocked) throw new Error(blocked.error ?? ports.unknownMessage());
        const row = await ports.storage.save(owned);
        saved = true;
        project(row);
        ports.changed?.();
      })
      .catch((error: unknown) => {
        if (closed || canceled.has(owned.id)) return;
        publish(
          sends.map((value) =>
            value.id === owned.id
              ? { ...value, error: error instanceof Error ? error.message : ports.unknownMessage() }
              : value
          )
        );
      })
      .finally(() => {
        if (saving.get(owned.id) === work) saving.delete(owned.id);
        if (closed) return;
        if (saved) {
          for (const next of sends
            .filter(
              (send) =>
                send.sessionId === owned.sessionId && !send.persisted && !saving.has(send.id)
            )
            .sort((a, b) => a.sequence - b.sequence))
            persist(next);
        }
        drain(owned.sessionId);
      });
    saveTail = work;
    saving.set(owned.id, work);
  };
  return {
    getSnapshot: () => sends,
    rememberDelivery,
    async retainQueueEdit(send: PendingSessionSend, signal: AbortSignal) {
      await ensureInitialized();
      signal.throwIfAborted();
      if (closed || !send.queueReplace || send.owner) throw new Error('Invalid local queue edit');
      project(await ports.storage.save(send));
      ports.changed?.();
    },
    ownsDelivery: (id: string, kind: PendingSessionSend['delivery']['kind']) =>
      deliveries.get(id)?.kind === kind,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    enqueue(send: Omit<PendingSessionSend, 'sequence' | 'error'>) {
      if (closed) throw new Error('Workspace closed before the input could be accepted');
      if (sends.some((value) => value.id === send.id))
        throw new Error('Input is already accepted locally');
      const owned = structuredClone({ ...send, sequence: ++localSequence }) as PendingSessionSend;
      rememberDelivery(owned);
      publish([...sends, { ...owned, inputState: 'saving' }]);
      persist(owned);
    },
    retry(id: string) {
      const send = sends.find((value) => value.id === id);
      if (!send || closed || isSavedQueueEdit(send)) return;
      if (!send.persisted) {
        const prior = saving.get(id) ?? Promise.resolve();
        void prior.then(() => persist(send));
        return;
      }
      void ports.resources
        .run(async () => {
          const row = await ports.storage.get(id);
          if (row?.state === 'failed')
            await ports.storage.patch(id, { state: 'queued', error: undefined });
          // Resolve or retry the same immutable operation, never a fresh input.
        })
        .then(
          () => drain(send.sessionId),
          (error: unknown) => {
            publish(
              sends.map((value) =>
                value.id === id
                  ? {
                      ...value,
                      error: error instanceof Error ? error.message : ports.unknownMessage(),
                    }
                  : value
              )
            );
          }
        );
    },
    cancel: (id: string) => cancelWhere((send) => send.id === id),
    cancelSessions(ids: Iterable<SessionId>) {
      const targets = new Set(ids);
      return cancelWhere(
        (send) =>
          targets.has(send.sessionId) ||
          Boolean(send.creation?.parentSessionId && targets.has(send.creation.parentSessionId))
      );
    },
    capturePredecessors(sessionId: SessionId): Promise<readonly string[]> {
      const priorSaves = saveTail;
      const local = sends
        .filter((send) => send.sessionId === sessionId && !isSavedQueueEdit(send))
        .map((send) => send.id);
      return ports.resources.run(
        async () => {
          await priorSaves;
          await ensureInitialized();
          return [
            ...new Set([
              ...local,
              ...(await ports.storage.list(sessionId, 'delivery')).map((row) => row.id),
            ]),
          ];
        },
        undefined,
        { protectExit: false }
      );
    },
    async afterInputs<T>(
      sessionId: SessionId,
      ids: readonly string[],
      signal: AbortSignal,
      work: () => Promise<T>
    ): Promise<T> {
      await ensureInitialized();
      const predecessors = new Set(ids);
      for (;;) {
        if (signal.aborted || closed) throw new DOMException('Input wait canceled', 'AbortError');
        const outcome = await lock(sessionId, signal, async () => {
          if (
            sends.some(
              (send) => predecessors.has(send.id) && !send.persisted && !canceled.has(send.id)
            )
          )
            return { ready: false as const, observed: revision };
          const rows = (await ports.storage.list(sessionId, 'delivery')).filter((row) =>
            predecessors.has(row.id)
          );
          for (const [index, row] of rows.entries()) {
            if (row.canceled || (hasCompleted(row.id) && row.state === 'confirmed')) continue;
            // Later predecessors plus the held work wait behind this input.
            if (!(await process(row, signal, rows.length - index)))
              return { ready: false as const, observed: revision };
          }
          if (signal.aborted || closed) throw new DOMException('Input wait canceled', 'AbortError');
          return { ready: true as const, value: await work() };
        });
        if (outcome.ready) return outcome.value;
        // Subscribe synchronously after the last locked observation. A later
        // retry, cancellation or refresh wakes this barrier without polling.
        await waitForChange(signal, outcome.observed);
      }
    },
    resume,
    refresh: () =>
      ports.resources.run(
        async () => {
          await initialized;
          await load();
        },
        undefined,
        { protectExit: false }
      ),
    async acknowledgeLanded(ids: Iterable<string>) {
      const landed = new Set(ids);
      const selected = sends.filter(
        (send) =>
          landed.has(send.id) &&
          (isSavedQueueEdit(send) ||
            hasCompleted(send.id) ||
            (send.persisted && fullyHostOwned(send)))
      );
      if (!selected.length) return;
      let changed = false;
      await ports.resources.run(
        async (signal) => {
          for (const { id, sessionId } of selected) {
            // Renderer IDs are hints. Serialize with the writer across windows
            // and read both the durable attempt and its current projection again.
            const released = await lock(sessionId, signal, async () => {
              const row = await ports.storage.get(id);
              if (
                !row ||
                row.canceled ||
                row.send.sessionId !== sessionId ||
                canceled.has(id) ||
                signal.aborted ||
                closed
              )
                return false;
              const confirmed = row.state === 'confirmed' && hasCompleted(id);
              const edit = row.send.queueReplace && !row.send.owner;
              if (!edit && !confirmed && !(fullyHostOwned(row.send) && row.state !== 'queued'))
                return false;
              // A matching owner receipt and hydrated revision can arrive
              // after RPC loss. Inspect only. Never re-offer a landed Steer.
              if ((edit || row.send.operation) && !(await ports.visible(row.send, signal)))
                return false;
              if (signal.aborted || closed || canceled.has(id)) return false;
              await ports.storage.remove(id);
              if (!edit) deliveries.set(id, { kind: row.send.delivery.kind, completed: true });
              removeVisible(id);
              changed = true;
              return !edit && !confirmed;
            });
            if (released) drain(sessionId);
          }
        },
        undefined,
        { protectExit: false }
      );
      if (changed) ports.changed?.();
    },
    async dispose() {
      if (closed) return;
      closed = true;
      listeners.clear();
      await initialized;
      await Promise.all(saving.values());
      for (const controller of controllers.values()) controller.abort();
      await Promise.all(running.values());
      await ports.storage.close();
      sends = [];
    },
  };
}
export type AcceptedSessionInputs = ReturnType<typeof createAcceptedSessionInputs>;
