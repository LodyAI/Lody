import { Cause, Context, Effect, Fiber, Layer, Queue, Semaphore } from 'effect';
import { OrchestrationStorageFailure } from '../storage-error';
import { resumesInbox } from './rules';
import {
  InboxAdmissionRejected,
  inboxScopeKey,
  type InboxBatch,
  type InboxInput,
  type InboxRelease,
  type InboxScope,
  type InboxStopInputs,
  type InboxTurnBinding,
} from './model';

type Repository = {
  abandon(
    workspaceId: string,
    sessionId: string,
    id: string,
    unlessActive?: boolean
  ): Effect.Effect<void, unknown>;
  deactivate(workspaceId: string, owner: string): Effect.Effect<void, unknown>;
  cancelExecution(
    scope: InboxScope,
    id: string,
    owner: string,
    reason?: 'user_stop'
  ): Effect.Effect<boolean, unknown>;
  adopt(
    previous: InboxInput,
    next: InboxInput,
    id: string,
    owner: string,
    binding?: InboxTurnBinding
  ): Effect.Effect<boolean, unknown>;
  canSubmit(scope: InboxScope, executionId: string, owner: string): Effect.Effect<boolean, unknown>;
  accept(input: InboxInput): Effect.Effect<boolean, unknown>;
  begin(scope: InboxScope, executionId: string, owner?: string): Effect.Effect<boolean, unknown>;
  withdraw(input: InboxInput, executionId: string): Effect.Effect<boolean, unknown>;
  pause(
    scope: InboxScope,
    executionId: string,
    pendingIds?: InboxStopInputs,
    cancelId?: string,
    owner?: string
  ): Effect.Effect<boolean, unknown>;
  release(event: InboxRelease): Effect.Effect<void, unknown>;
  prepare(
    input: InboxInput,
    owner: string,
    intentId?: string
  ): Effect.Effect<InboxBatch | undefined, unknown>;
  fence(batch: InboxBatch, executionId: string): Effect.Effect<boolean, unknown>;
  pending(
    workspaceId: string
  ): Effect.Effect<Array<{ intentId: string; input: InboxInput }>, unknown>;
  settle(
    batch: InboxBatch,
    outcome: 'submitted' | 'unknown' | 'settled',
    cause?: string
  ): Effect.Effect<void, unknown>;
};
const RELAUNCH_FIRST_MS = 1_000;
const RELAUNCH_MAX_MS = 30_000;

export class InboxRepository extends Context.Service<InboxRepository, Repository>()(
  'lody/orchestration/InboxRepository'
) {}
/** Registered temporary adapter for the unfinished Session/ACP owner. */
export class InboxExecution extends Context.Service<
  InboxExecution,
  {
    ready(batch: InboxBatch): boolean;
    admit(batch: InboxBatch): boolean;
    launch(batch: InboxBatch): Effect.Effect<void, unknown>;
    report(cause: unknown): Effect.Effect<void, unknown>;
    quiesce?(): void;
  }
>()('lody/orchestration/InboxExecution') {}

export class OperationInbox extends Context.Service<
  OperationInbox,
  {
    adopt(
      previous: InboxInput,
      next: InboxInput,
      id: string,
      update: () => void,
      binding?: InboxTurnBinding
    ): Effect.Effect<void, unknown>;
    abandon(
      workspaceId: string,
      sessionId: string,
      id: string,
      unlessActive?: boolean
    ): Effect.Effect<void, unknown>;
    wake: Effect.Effect<void>;
    quiesce: Effect.Effect<void, unknown>;
    cancelExecution(
      scope: InboxScope,
      id: string,
      reason?: 'user_stop'
    ): Effect.Effect<boolean, unknown>;
    accept(
      input: InboxInput,
      beforeAccept?: Effect.Effect<boolean, unknown>
    ): Effect.Effect<boolean, unknown>;
    guard<A, E, R>(
      scopes: readonly InboxScope[],
      body: Effect.Effect<A, E, R>
    ): Effect.Effect<A, E | InboxAdmissionRejected, R>;
    begin(scope: InboxScope, executionId: string): Effect.Effect<boolean, unknown>;
    withdraw(input: InboxInput, executionId: string): Effect.Effect<boolean, unknown>;
    pause(
      scope: InboxScope,
      executionId: string,
      pendingIds?: InboxStopInputs | (() => InboxStopInputs),
      cancelId?: string
    ): Effect.Effect<boolean, unknown>;
    release(event: InboxRelease): Effect.Effect<void, unknown>;
    prepare(input: InboxInput): Effect.Effect<InboxBatch | undefined, unknown>;
    submit<A>(
      batch: InboxBatch | undefined,
      scope: InboxScope,
      executionId: string,
      start: () => A
    ): Effect.Effect<{ value: A }, unknown>;
    recoverSettlements(
      settle: Repository['settle'],
      release?: Repository['release'],
      pause?: Repository['pause']
    ): Effect.Effect<void, unknown>;
    settle(
      batch: InboxBatch,
      outcome: 'submitted' | 'unknown' | 'settled',
      cause?: string
    ): Effect.Effect<void, unknown>;
  }
>()('lody/orchestration/OperationInbox') {
  static layer(workspaceId: string, owner: string) {
    return Layer.effect(
      OperationInbox,
      Effect.gen(function* () {
        const repo = yield* InboxRepository;
        const execution = yield* InboxExecution;
        // Diagnostics must not kill the scanner. Scope interruption still propagates.
        const report = (cause: unknown) =>
          Effect.suspend(() => execution.report(cause)).pipe(
            Effect.catchCause((failure) =>
              Cause.hasInterrupts(failure)
                ? Effect.failCause(
                    Cause.fromReasons<never>(failure.reasons.filter(Cause.isInterruptReason))
                  )
                : Effect.void
            )
          );
        const storageBusy = (cause: Cause.Cause<unknown>) =>
          cause.reasons.some(
            (reason) =>
              Cause.isFailReason(reason) &&
              reason.error instanceof OrchestrationStorageFailure &&
              reason.error.kind === 'busy'
          );
        const reportIndependentFailure = (cause: Cause.Cause<unknown>) =>
          Cause.hasInterrupts(cause) || storageBusy(cause)
            ? Effect.failCause(cause)
            : report(cause);
        const scope = yield* Effect.scope;
        const submissionGate = Semaphore.makeUnsafe(1);
        let quiesced = false;
        const gates = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
        const running = new Set<string>();
        const vetoed = new Set<string>();
        const signal = yield* Queue.dropping<void>(1);
        const releases = new Map<string, InboxRelease>();
        const pauses = new Map<
          string,
          { scope: InboxScope; id: string; ids?: InboxStopInputs; cancelId?: string }
        >();
        const settlements = new Map<
          string,
          {
            batch: InboxBatch;
            outcome: 'submitted' | 'unknown' | 'settled';
            cause?: string;
          }
        >();
        const retrySettlements = Effect.fn('OperationInbox.retrySettlements')(function* (
          settle: Repository['settle'] = repo.settle,
          release: Repository['release'] = repo.release,
          pause: Repository['pause'] = repo.pause
        ) {
          let failures: Cause.Cause<unknown> = Cause.empty;
          const attempt = <A>(effect: () => Effect.Effect<A, unknown>) =>
            Effect.suspend(effect).pipe(
              Effect.catchCause((cause) => {
                if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
                failures = Cause.combine(failures, cause);
                // These writes share one SQLite writer. Repeating its native
                // busy_timeout cannot make an independent receipt succeed.
                if (storageBusy(cause)) return Effect.failCause(failures);
                return Effect.void;
              })
            );
          for (const [key, receipt] of pauses) {
            yield* attempt(() =>
              withGate(
                receipt.scope,
                pause(receipt.scope, receipt.id, receipt.ids, receipt.cancelId)
              ).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (pauses.get(key) === receipt) pauses.delete(key);
                  })
                )
              )
            );
          }
          for (const [id, receipt] of releases) {
            yield* attempt(() =>
              release(receipt).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (releases.get(id) === receipt) releases.delete(id);
                  })
                )
              )
            );
          }
          for (const [id, receipt] of settlements) {
            yield* attempt(() =>
              settle(receipt.batch, receipt.outcome, receipt.cause).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (settlements.get(id) === receipt) settlements.delete(id);
                  })
                )
              )
            );
          }
          if (failures.reasons.length) return yield* Effect.failCause(failures);
        });
        yield* Effect.addFinalizer(() => retrySettlements().pipe(Effect.orDie));
        // Count waiters as well as holders: never replace a lock while anyone owns a reference.
        const withGate = <A, E, R>(s: InboxScope, effect: Effect.Effect<A, E, R>) =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              const key = inboxScopeKey(s);
              let entry = gates.get(key);
              if (!entry) {
                entry = { semaphore: Semaphore.makeUnsafe(1), users: 0 };
                gates.set(key, entry);
              }
              entry.users++;
              return { key, entry };
            }),
            ({ entry }) => entry.semaphore.withPermit(effect),
            ({ key, entry }) =>
              Effect.sync(() => {
                entry.users--;
                if (!entry.users && gates.get(key) === entry) gates.delete(key);
              })
          );
        const wake = Queue.offer(signal, undefined).pipe(Effect.asVoid);
        let busyRetryScheduled = false;
        let busyRetryAttempt = 0;
        const relaunchHolds = new Map<
          string,
          { scope: string; attempt: number; timer?: Fiber.Fiber<void> }
        >();
        const stopTimer = (hold: { timer?: Fiber.Fiber<void> } | undefined) => {
          const timer = hold?.timer;
          if (hold) hold.timer = undefined;
          return timer ? Fiber.interrupt(timer) : Effect.void;
        };
        const dropHold = (intentId: string) =>
          Effect.suspend(() => {
            const hold = relaunchHolds.get(intentId);
            relaunchHolds.delete(intentId);
            return stopTimer(hold);
          });
        const holdRelaunch = (intentId: string, scopeKey: string) =>
          Effect.gen(function* () {
            if (quiesced) return;
            const previous = relaunchHolds.get(intentId);
            yield* stopTimer(previous);
            const hold: { scope: string; attempt: number; timer?: Fiber.Fiber<void> } = {
              scope: scopeKey,
              attempt: previous ? previous.attempt + 1 : 0,
            };
            relaunchHolds.set(intentId, hold);
            hold.timer = yield* Effect.sleep(
              Math.min(RELAUNCH_FIRST_MS * 2 ** hold.attempt, RELAUNCH_MAX_MS)
            ).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  if (relaunchHolds.get(intentId) !== hold) return Effect.void;
                  hold.timer = undefined;
                  return quiesced ? Effect.void : wake;
                })
              ),
              Effect.interruptible,
              Effect.forkIn(scope)
            );
          }).pipe(Effect.uninterruptible);
        const deferBusyScan = Effect.fn('OperationInbox.deferBusyScan')(
          function* () {
            if (quiesced || busyRetryScheduled) return;
            busyRetryScheduled = true;
            const delay = 250 * 2 ** busyRetryAttempt;
            busyRetryAttempt = Math.min(busyRetryAttempt + 1, 3);
            yield* Effect.sleep(delay).pipe(
              // Clear before waking: an old retry must not clear a newer retry.
              Effect.ensuring(
                Effect.sync(() => {
                  busyRetryScheduled = false;
                })
              ),
              Effect.andThen(Effect.suspend(() => (quiesced ? Effect.void : wake))),
              Effect.interruptible,
              Effect.forkIn(scope)
            );
          },
          // Publish the flag and its owned fiber together, even if a caller stops.
          Effect.uninterruptible
        );
        const prepare = Effect.fn('OperationInbox.prepare')(function* (input: InboxInput) {
          return yield* withGate(input, repo.prepare(input, owner));
        });
        const submit = <A>(
          batch: InboxBatch | undefined,
          s: InboxScope,
          id: string,
          start: () => A
        ) =>
          submissionGate.withPermit(
            withGate(
              s,
              Effect.uninterruptible(
                Effect.gen(function* () {
                  if (
                    quiesced ||
                    vetoed.has(inboxScopeKey(s)) ||
                    !(yield* repo.canSubmit(s, id, owner)) ||
                    (batch && (!execution.admit(batch) || !(yield* repo.fence(batch, id))))
                  )
                    return yield* Effect.fail(new InboxAdmissionRejected());
                  // Return a container: do not assimilate the raw Promise into gate ownership.
                  return yield* Effect.try({
                    try: () => ({ value: start() }),
                    catch: (cause) => cause,
                  });
                })
              )
            )
          );
        const scan = Effect.fn('OperationInbox.scan')(function* () {
          if (busyRetryScheduled) return;
          yield* retrySettlements().pipe(Effect.catchCause(reportIndependentFailure));
          if (quiesced) return;
          const pending = yield* repo.pending(workspaceId);
          const live = new Set(pending.map((item) => item.intentId));
          for (const intentId of [...relaunchHolds.keys()])
            if (!live.has(intentId)) yield* dropHold(intentId);
          for (const item of pending) {
            yield* Effect.gen(function* () {
              const key = inboxScopeKey(item.input);
              if (running.has(key) || relaunchHolds.get(item.intentId)?.timer) return;
              const batch = yield* withGate(
                item.input,
                repo.prepare(item.input, owner, item.intentId)
              );
              if (!batch || !execution.ready(batch)) return;
              running.add(key);
              yield* Effect.suspend(() => execution.launch(batch)).pipe(
                Effect.catchCause(report),
                Effect.ensuring(
                  Effect.sync(() => running.delete(key)).pipe(
                    Effect.andThen(repo.pending(workspaceId)),
                    Effect.flatMap((items) =>
                      (items.some((candidate) => candidate.intentId === item.intentId)
                        ? holdRelaunch(item.intentId, key)
                        : dropHold(item.intentId)
                      ).pipe(
                        Effect.andThen(
                          items.some(
                            (candidate) =>
                              inboxScopeKey(candidate.input) === key &&
                              candidate.input.inputId !== batch.inputId
                          )
                            ? wake
                            : Effect.void
                        )
                      )
                    ),
                    Effect.catchCause(report)
                  )
                ),
                Effect.forkIn(scope)
              );
            }).pipe(Effect.catchCause(reportIndependentFailure));
          }
          busyRetryAttempt = 0;
        });
        yield* Effect.forever(
          Queue.take(signal).pipe(
            Effect.flatMap(() => scan()),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.failCause(cause)
                : report(cause).pipe(
                    Effect.andThen(storageBusy(cause) ? deferBusyScan() : Effect.void)
                  )
            )
          )
        ).pipe(Effect.forkScoped);
        yield* wake;
        return OperationInbox.of({
          adopt: Effect.fn('OperationInbox.adopt')(function* (
            previous: InboxInput,
            next: InboxInput,
            id: string,
            update: () => void,
            binding?: InboxTurnBinding
          ) {
            yield* withGate(
              previous,
              Effect.uninterruptible(
                Effect.gen(function* () {
                  if (!(yield* repo.adopt(previous, next, id, owner, binding)))
                    yield* Effect.fail(new Error('INBOX_HANDOFF_REJECTED'));
                  yield* Effect.sync(update);
                })
              )
            );
          }),
          abandon: (targetWorkspaceId, sessionId, id, unlessActive) =>
            withGate(
              { workspaceId: targetWorkspaceId, sessionId, userId: '' },
              repo.abandon(targetWorkspaceId, sessionId, id, unlessActive)
            ),
          wake,
          quiesce: submissionGate.withPermit(
            Effect.uninterruptible(
              Effect.gen(function* () {
                quiesced = true;
                yield* Effect.sync(() => execution.quiesce?.());
                yield* repo.deactivate(workspaceId, owner);
              })
            )
          ),
          cancelExecution: (s, id, reason) =>
            withGate(s, repo.cancelExecution(s, id, owner, reason)),
          prepare,
          submit,
          guard: (scopes, body) => {
            const ordered = [...new Map(scopes.map((s) => [inboxScopeKey(s), s])).entries()]
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([, s]) => s);
            const guarded = Effect.gen(function* () {
              if (quiesced) return yield* Effect.fail(new InboxAdmissionRejected());
              return yield* body;
            });
            return ordered.reduceRight((effect, s) => withGate(s, effect), guarded);
          },
          accept: Effect.fn('OperationInbox.accept')(function* (
            i: InboxInput,
            beforeAccept?: Effect.Effect<boolean, unknown>
          ) {
            return yield* withGate(
              i,
              Effect.gen(function* () {
                if (beforeAccept && !(yield* beforeAccept)) return false;
                for (const [key, receipt] of pauses) {
                  if (inboxScopeKey(receipt.scope) !== inboxScopeKey(i)) continue;
                  yield* repo.pause(receipt.scope, receipt.id, receipt.ids, receipt.cancelId);
                  if (pauses.get(key) === receipt) pauses.delete(key);
                }
                return yield* repo.accept(i);
              }).pipe(
                Effect.tap((accepted) =>
                  Effect.sync(() => {
                    if (accepted && resumesInbox(i)) vetoed.delete(inboxScopeKey(i));
                  })
                ),
                Effect.uninterruptible
              )
            );
          }),
          begin: Effect.fn('OperationInbox.begin')(function* (s: InboxScope, id: string) {
            return yield* withGate(s, repo.begin(s, id, owner));
          }),
          withdraw: Effect.fn('OperationInbox.withdraw')(function* (i: InboxInput, id: string) {
            return yield* withGate(i, repo.withdraw(i, id));
          }),
          pause: Effect.fn('OperationInbox.pause')(function* (
            s: InboxScope,
            id: string,
            pending?: InboxStopInputs | (() => InboxStopInputs),
            cancelId?: string
          ) {
            return yield* withGate(
              s,
              Effect.gen(function* () {
                const key = JSON.stringify([inboxScopeKey(s), cancelId ?? `legacy:${id}`]);
                // Read the local publication set inside admission, at the same
                // boundary as Stop. A failed write retries exactly this set.
                const ids =
                  pauses.get(key)?.ids ?? (typeof pending === 'function' ? pending() : pending);
                const receipt = { scope: s, id, ids, cancelId };
                pauses.set(key, receipt);
                const paused = yield* Effect.suspend(() =>
                  repo.pause(s, id, ids, cancelId, owner)
                ).pipe(Effect.tapCause(() => Effect.sync(() => vetoed.add(inboxScopeKey(s)))));
                if (pauses.get(key) === receipt) pauses.delete(key);
                return paused;
              }).pipe(Effect.uninterruptible)
            );
          }),
          release: Effect.fn('OperationInbox.release')(function* (event: InboxRelease) {
            // Private retry receipt: storage fixes its watermark, never the caller's event.
            const e = { ...event };
            const key = JSON.stringify([e.workspaceId, e.sessionId, e.executionId]);
            releases.set(key, e);
            yield* withGate(
              e,
              Effect.suspend(() => repo.release(e)).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (releases.get(key) === e) releases.delete(key);
                  })
                ),
                Effect.tapCause(() =>
                  Effect.sync(() => {
                    if (e.releaseWatermark === undefined) e.outcome = 'failed';
                  })
                )
              )
            );
            for (const hold of relaunchHolds.values())
              if (hold.scope === inboxScopeKey(e)) yield* stopTimer(hold);
            yield* wake;
          }),
          recoverSettlements: retrySettlements,
          settle: Effect.fn('OperationInbox.settle')(function* (
            batch: InboxBatch,
            outcome: 'submitted' | 'unknown' | 'settled',
            cause?: string
          ) {
            const receipt = { batch, outcome, cause };
            settlements.set(batch.batchId, receipt);
            // A failed local write must not abandon the actual provider request.
            // Retry only the observed settlement, never transport submission.
            yield* Effect.suspend(() => repo.settle(batch, outcome, cause)).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (settlements.get(batch.batchId) === receipt) settlements.delete(batch.batchId);
                })
              ),
              Effect.catchCause((failure) =>
                report(failure).pipe(Effect.andThen(storageBusy(failure) ? deferBusyScan() : wake))
              )
            );
          }),
        });
      })
    );
  }
}
