import type { SessionId } from '@lody/shared';
import { Deferred, Effect } from 'effect';

export type PendingInputCancellationPolicy = 'promote' | 'preserve';
export type PrePromptSessionPolicy = 'discard' | 'keep';

export type TurnPhase = 'preparing' | 'prompting' | 'finalizing' | 'released';
export type ActiveTurnPhase = Exclude<TurnPhase, 'released'>;

export type TurnStopReason =
  | {
      readonly _tag: 'UserStop';
      readonly pendingInput: PendingInputCancellationPolicy;
      readonly prePromptSession: PrePromptSessionPolicy;
    }
  | {
      readonly _tag: 'InitStalled';
    }
  | {
      readonly _tag: 'DaemonShutdown';
      readonly interruptedByProcessEnd: boolean;
    }
  | {
      readonly _tag: 'InternalAbort';
      readonly pendingInput: PendingInputCancellationPolicy;
    };

export type UserStopReason = Extract<TurnStopReason, { readonly _tag: 'UserStop' }>;

export type TurnStopVerdict =
  | {
      readonly _tag: 'Signaled';
      readonly phase: ActiveTurnPhase;
      readonly firstStop: boolean;
      readonly reason: TurnStopReason;
    }
  | { readonly _tag: 'AlreadyReleased' }
  | { readonly _tag: 'TurnMismatch'; readonly currentTurnId: string };

export interface TurnHandle<T> {
  readonly sessionId: SessionId;
  readonly data: T;
  readonly turnId: string;
  readonly phase: TurnPhase;
  readonly stopReason: TurnStopReason | undefined;
  readonly isCancelled: boolean;
  readonly isInitStalled: boolean;
  readonly isReleased: boolean;
  readonly pendingInputOnCancel: PendingInputCancellationPolicy;
  readonly interruptedByProcessEnd: boolean;
  /** True only when `settle` was armed for the current `turnId` (cleared on steer `advanceTurn`). */
  readonly settleOnCompletion: boolean;
  readonly awaitStop: Effect.Effect<TurnStopReason>;
  /** For pending RPCs owned by this turn. Stop does not interrupt the prompt owner. */
  readonly stopSignal: AbortSignal;
  readonly awaitReleased: Effect.Effect<void>;
  readonly setPhase: (phase: ActiveTurnPhase) => Effect.Effect<boolean>;
  readonly advanceTurn: (nextTurnId: string) => Effect.Effect<boolean>;
  readonly markSettleOnCompletion: () => Effect.Effect<boolean>;
  readonly stop: (expectedTurnId: string, reason: TurnStopReason) => Effect.Effect<TurnStopVerdict>;
  readonly stopAnyTurn: (reason: TurnStopReason) => Effect.Effect<TurnStopVerdict>;
  readonly escalateShutdown: (interruptedByProcessEnd: boolean) => Effect.Effect<TurnStopVerdict>;
  readonly recordInitStall: () => Effect.Effect<boolean>;
  readonly release: () => Effect.Effect<boolean>;
}

export interface TurnRegistry<T> {
  readonly tryRegister: (
    sessionId: SessionId,
    initialTurnId: string,
    createData: (handle: TurnHandle<T>) => T
  ) => Effect.Effect<TurnHandle<T> | undefined>;
  readonly get: (sessionId: SessionId) => TurnHandle<T> | undefined;
  readonly getExact: (sessionId: SessionId, turnId: string) => TurnHandle<T> | undefined;
  readonly values: () => ReadonlyArray<TurnHandle<T>>;
  readonly size: () => number;
  readonly awaitRelease: (sessionId: SessionId, turnId: string) => Effect.Effect<void>;
}

export type CancelTurnResult =
  | { readonly success: true; readonly stale?: true }
  | { readonly success: false; readonly error: string };

export type ActiveStopPreparation<T> =
  | { readonly _tag: 'Proceed' }
  | { readonly _tag: 'ExecutionStopCommitted' }
  | { readonly _tag: 'Reject'; readonly error: string }
  | { readonly _tag: 'FailSafeAbort'; readonly error: string }
  | {
      readonly _tag: 'RedirectToSuccessor';
      readonly successor: TurnHandle<T>;
      readonly turnId: string;
    };

export type InactiveStopOutcome<T> =
  | { readonly _tag: 'Applied' }
  | { readonly _tag: 'Retry'; readonly error: string }
  | {
      readonly _tag: 'RedirectToSuccessor';
      readonly successor: TurnHandle<T>;
      readonly turnId: string;
    }
  | { readonly _tag: 'NotLive' };

export interface CancelTurnPorts<T, E = never> {
  readonly cancelSubagent: (
    handle: TurnHandle<T>,
    subagentTaskId: string
  ) => Effect.Effect<CancelTurnResult>;
  readonly onStopRequested: (sessionId: SessionId, turnId: string) => Effect.Effect<void>;
  readonly prepareActiveStop: (
    handle: TurnHandle<T>,
    turnId: string
  ) => Effect.Effect<ActiveStopPreparation<T>, E>;
  readonly applyActiveStop: (
    handle: TurnHandle<T>,
    phase: ActiveTurnPhase,
    firstStop: boolean,
    reason: UserStopReason
  ) => Effect.Effect<void>;
  readonly applyFailSafeStop: (
    handle: TurnHandle<T>,
    phase: ActiveTurnPhase
  ) => Effect.Effect<void>;
  readonly handleInactiveStop: (
    sessionId: SessionId,
    turnId: string
  ) => Effect.Effect<InactiveStopOutcome<T>, E>;
}

const pendingInputForReason = (
  reason: TurnStopReason | undefined
): PendingInputCancellationPolicy =>
  reason?._tag === 'UserStop' || reason?._tag === 'InternalAbort'
    ? reason.pendingInput
    : 'preserve';

export const makeTurnRegistry = <T>(): Effect.Effect<TurnRegistry<T>> =>
  Effect.sync(() => {
    const active = new Map<SessionId, TurnHandle<T>>();

    const tryRegister = Effect.fnUntraced(function* (
      sessionId: SessionId,
      initialTurnId: string,
      createData: (handle: TurnHandle<T>) => T
    ): Effect.fn.Return<TurnHandle<T> | undefined> {
      if (active.has(sessionId)) {
        return undefined;
      }

      const stopReasonDeferred = yield* Deferred.make<TurnStopReason>();
      const stopController = new AbortController();
      const releasedDeferred = yield* Deferred.make<void>();
      let currentTurnId = initialTurnId;
      let currentPhase: TurnPhase = 'preparing';
      let recordedStopReason: TurnStopReason | undefined;
      let pendingInputOverride: PendingInputCancellationPolicy | undefined;
      let settleOnCompletionTurnId: string | undefined;
      let payload!: T;

      const recordStop = Effect.fnUntraced(function* (reason: TurnStopReason) {
        recordedStopReason = reason;
        stopController.abort();
        yield* Deferred.succeed(stopReasonDeferred, reason);
      });

      const signalReason = Effect.fnUntraced(function* (
        reason: TurnStopReason,
        expectedTurnId?: string
      ): Effect.fn.Return<TurnStopVerdict> {
        if (currentPhase === 'released') {
          return { _tag: 'AlreadyReleased' };
        }
        if (expectedTurnId !== undefined && currentTurnId !== expectedTurnId) {
          return { _tag: 'TurnMismatch', currentTurnId };
        }
        const firstStop = recordedStopReason === undefined;
        if (firstStop) {
          yield* recordStop(reason);
        }
        return {
          _tag: 'Signaled',
          phase: currentPhase,
          firstStop,
          reason: recordedStopReason!,
        };
      });

      const handle: TurnHandle<T> = {
        sessionId,
        get data() {
          return payload;
        },
        get turnId() {
          return currentTurnId;
        },
        get phase() {
          return currentPhase;
        },
        get stopReason() {
          return recordedStopReason;
        },
        get isCancelled() {
          return recordedStopReason !== undefined && recordedStopReason._tag !== 'InitStalled';
        },
        get isInitStalled() {
          return recordedStopReason?._tag === 'InitStalled';
        },
        get isReleased() {
          return currentPhase === 'released';
        },
        get pendingInputOnCancel() {
          return pendingInputOverride ?? pendingInputForReason(recordedStopReason);
        },
        get interruptedByProcessEnd() {
          return (
            recordedStopReason?._tag === 'DaemonShutdown' &&
            recordedStopReason.interruptedByProcessEnd
          );
        },
        get settleOnCompletion() {
          return settleOnCompletionTurnId === currentTurnId;
        },
        awaitStop: Deferred.await(stopReasonDeferred),
        stopSignal: stopController.signal,
        awaitReleased: Deferred.await(releasedDeferred),
        setPhase: (phase) =>
          Effect.sync(() => {
            if (currentPhase === 'released') return false;
            currentPhase = phase;
            return true;
          }),
        advanceTurn: (nextTurnId) =>
          Effect.sync(() => {
            if (currentPhase === 'released') return false;
            currentTurnId = nextTurnId;
            settleOnCompletionTurnId = undefined;
            return true;
          }),
        markSettleOnCompletion: () =>
          Effect.sync(() => {
            if (currentPhase === 'released') return false;
            settleOnCompletionTurnId = currentTurnId;
            return true;
          }),
        stop: (expectedTurnId, reason) => signalReason(reason, expectedTurnId),
        stopAnyTurn: (reason) => signalReason(reason),
        escalateShutdown: Effect.fnUntraced(function* (
          interruptedByProcessEnd: boolean
        ): Effect.fn.Return<TurnStopVerdict> {
          if (currentPhase === 'released') {
            return { _tag: 'AlreadyReleased' };
          }
          const firstStop = recordedStopReason === undefined;
          if (firstStop) {
            const shutdownReason: TurnStopReason = {
              _tag: 'DaemonShutdown',
              interruptedByProcessEnd,
            };
            yield* recordStop(shutdownReason);
          } else {
            // Shutdown overrides an earlier promote policy without changing whether the user stopped it.
            pendingInputOverride = 'preserve';
          }
          return {
            _tag: 'Signaled',
            phase: currentPhase,
            firstStop,
            reason: recordedStopReason!,
          };
        }),
        recordInitStall: Effect.fnUntraced(function* (): Effect.fn.Return<boolean> {
          if (currentPhase === 'released') return false;
          if (recordedStopReason !== undefined) return false;
          const stallReason: TurnStopReason = { _tag: 'InitStalled' };
          yield* recordStop(stallReason);
          return true;
        }),
        release: Effect.fnUntraced(function* (): Effect.fn.Return<boolean> {
          if (currentPhase === 'released') return false;
          currentPhase = 'released';
          if (active.get(sessionId) === handle) {
            active.delete(sessionId);
          }
          yield* Deferred.succeed(releasedDeferred, undefined);
          return true;
        }),
      };

      payload = createData(handle);
      active.set(sessionId, handle);
      return handle;
    });

    const get = (sessionId: SessionId): TurnHandle<T> | undefined => active.get(sessionId);

    const getExact = (sessionId: SessionId, turnId: string): TurnHandle<T> | undefined => {
      const handle = active.get(sessionId);
      return handle?.turnId === turnId ? handle : undefined;
    };

    const awaitRelease = (sessionId: SessionId, turnId: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        const handle = getExact(sessionId, turnId);
        return handle ? handle.awaitReleased : Effect.void;
      });

    return {
      tryRegister,
      get,
      getExact,
      values: () => [...active.values()],
      size: () => active.size,
      awaitRelease,
    };
  });

export const cancelTurnWorkflow = Effect.fn('TurnControl.cancelTurn')(function* <T, E = never>(
  registry: TurnRegistry<T>,
  request: {
    readonly sessionId: SessionId;
    readonly turnId: string;
    readonly subagentTaskId?: string;
    readonly reason: UserStopReason;
  },
  ports: CancelTurnPorts<T, E>
): Effect.fn.Return<CancelTurnResult, E> {
  const { sessionId, turnId, subagentTaskId, reason } = request;

  if (subagentTaskId) {
    const handle = registry.getExact(sessionId, turnId);
    if (!handle) {
      return { success: false, error: 'The parent turn is no longer active.' };
    }
    return yield* ports.cancelSubagent(handle, subagentTaskId);
  }

  yield* ports.onStopRequested(sessionId, turnId);

  // The pause transaction already covered the immediate automatic continuation.
  // Re-submitting its cancel ID for a different execution would conflict with
  // that receipt. Never follow another successor or look up a replacement.
  const signal = Effect.fnUntraced(function* (handle: TurnHandle<T>, target: string | undefined) {
    // Both queue policies can commit cancellation for this execution.
    // Only a request without a receipt still needs the original reply.
    if (handle !== registry.get(sessionId)) return { success: true } as const;
    if (target && target !== turnId) yield* ports.onStopRequested(sessionId, target);
    const verdict = yield* target === undefined
      ? handle.stopAnyTurn(reason)
      : handle.stop(target, reason);
    if (verdict._tag === 'Signaled') {
      yield* ports.applyActiveStop(handle, verdict.phase, verdict.firstStop, reason);
    }
    return { success: true } as const;
  });

  const initialHandle = registry.getExact(sessionId, turnId);
  if (initialHandle) {
    const prep = yield* ports.prepareActiveStop(initialHandle, turnId);
    switch (prep._tag) {
      case 'Reject':
        return { success: false, error: prep.error };
      case 'FailSafeAbort': {
        const verdict = yield* initialHandle.stop(turnId, reason);
        if (verdict._tag === 'Signaled') {
          yield* ports.applyFailSafeStop(initialHandle, verdict.phase);
        }
        return { success: false, error: prep.error };
      }
      case 'RedirectToSuccessor':
        return yield* signal(prep.successor, prep.turnId);
      case 'ExecutionStopCommitted':
        return yield* signal(initialHandle, undefined);
      case 'Proceed':
        return yield* signal(initialHandle, turnId);
    }
  }

  const inactive = yield* ports.handleInactiveStop(sessionId, turnId);
  switch (inactive._tag) {
    case 'Retry':
      return { success: false, error: inactive.error };
    case 'Applied':
      return { success: true };
    case 'RedirectToSuccessor':
      return yield* signal(inactive.successor, inactive.turnId);
    case 'NotLive':
      // A stale request is harmless, but it did not apply a cancellation.
      return { success: true, stale: true };
  }
});
