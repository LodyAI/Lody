import { own } from '../lifecycle';
import { Clock, Context, Effect, Layer, Result, Schema, Semaphore } from 'effect';
import { LedgerPinStore, LedgerViewSource, type UpgradeHalt } from '../../services/ledger';
import { recordHash } from '../foundation/bytes';
import { epochHistoryPacket } from './replay';
import { makeEpochWriteGrace } from './epoch-write-grace';
import { WorkspaceScope } from '../../services/workspace';
import { hasVerifiedTip, requireLedgerContinuation, type LedgerView } from './index';

/**
 * The ledger view a workflow may act on was rejected.
 *
 * - `rollback`: the view does not extend what this device already accepted
 *   (in this process or durably pinned before restart), or it belongs to
 *   another workspace. Treat as a possible attack; never act on the view.
 * - `source`: the {@link LedgerViewSource} failed to produce a view.
 * - `storage`/`corrupt`: the pin store failed.
 * - `upgrade-required`: verification durably stopped at a capability this code does
 *   not support; nothing may be authorized until an upgraded client verifies past it.
 *
 * @category Errors
 */
export class VerifiedLedgerError extends Schema.TaggedError<VerifiedLedgerError>()(
  'VerifiedLedgerError',
  {
    reason: Schema.Literals(['rollback', 'source', 'storage', 'corrupt', 'upgrade-required']),
    cause: Schema.optional(Schema.Defect()),
  }
) {}

const reject = (reason: VerifiedLedgerError['reason'], cause?: unknown) =>
  new VerifiedLedgerError({ reason, cause });

/**
 * The halt an `upgrade-required` verdict anywhere in a failure's cause chain names:
 * `undefined` when there is no such verdict, `null` when it carries no record hash.
 */
export function upgradeHaltOf(cause: unknown): UpgradeHalt | null | undefined {
  for (let depth = 0, at = cause; at && typeof at === 'object' && depth < 8; depth++) {
    const value = at as { code?: unknown; position?: unknown; head?: unknown; cause?: unknown };
    if (value.code === 'upgrade-required') {
      const head = recordHash(value.head);
      return typeof value.position === 'number' &&
        Number.isSafeInteger(value.position) &&
        Result.isSuccess(head)
        ? { position: value.position, head: head.success }
        : null;
    }
    at = value.cause;
  }
  return undefined;
}

/**
 * The single rollback/fork guard every workflow uses before acting on ledger
 * state.
 *
 * `current()` fetches a view from {@link LedgerViewSource}, then requires that
 * it is a genuine library-verified view of this workspace, that it extends the
 * newest view observed in this process, and that it contains the durably pinned
 * checkpoint. It then advances the pin. `ensureCurrent(view)` repeats the
 * in-process check for a view obtained earlier, so a workflow can refuse to
 * persist work derived from a view that something newer has superseded.
 *
 * Passing these checks proves freshness only relative to this device's own
 * history; global freshness still depends on the ledger log not hiding records.
 *
 * @category Workflows
 */
export class VerifiedLedger extends Context.Service<
  VerifiedLedger,
  {
    /** Verify workspace, continuation and the durable pin before returning a view; source failures leave the pin unchanged. */
    current(): Effect.Effect<LedgerView, VerifiedLedgerError>;
    /** Reject a view superseded by this process's observed history, or any view while the durable
     * authorization halt stands (re-read on every call); performs no source read or pin write. */
    ensureCurrent(view: LedgerView): Effect.Effect<void, VerifiedLedgerError>;
    /** Local, durable <=15 minute budget after observing a newer published epoch. No source/network read
     * and no write permission; missing storage/clock continuity refuses retained-key writes. */
    readonly canWriteRetainedEpoch?: (epoch: number) => Effect.Effect<boolean>;
    /** Remaining milliseconds in the local durable <=15 minute retained-epoch budget, or `0` when
     * disallowed or expired. No source/network read and no write permission. */
    readonly retainedEpochGraceRemainingMs?: (epoch: number) => Effect.Effect<number>;
    /** The durable `upgrade-required` stop position, or `null`; no source read. Hosts show "update Lody" while set. */
    upgradeRequired(): Effect.Effect<number | null, VerifiedLedgerError>;
  }
>()('@lody/e2ee-core/VerifiedLedger') {
  /** Requires {@link WorkspaceScope}, {@link LedgerViewSource} and {@link LedgerPinStore}. */
  static readonly layer = Layer.effect(
    VerifiedLedger,
    Effect.gen(function* () {
      const { genesis } = yield* WorkspaceScope;
      const source = own(yield* LedgerViewSource);
      const pins = own(yield* LedgerPinStore);
      const serial = yield* Semaphore.make(1);
      const grace = makeEpochWriteGrace(pins, yield* Clock.Clock);
      let observed: LedgerView | undefined;
      let firstPinRead = true;

      const continues = (view: LedgerView) =>
        Result.isSuccess(requireLedgerContinuation(view, view)) &&
        view.genesis.equals(genesis) &&
        (!observed || Result.isSuccess(requireLedgerContinuation(observed, view)));

      const accept = Effect.fnUntraced(function* (view: LedgerView) {
        if (!continues(view)) return yield* reject('rollback');
        yield* grace.capture(view.inspectState().epoch.number);
        // Keep genuine knowledge even if persisting the pin fails below.
        observed = view;
        const pin = yield* pins
          .read()
          .pipe(
            Effect.mapError((error) =>
              reject(error.reason === 'corrupt' ? 'corrupt' : 'storage', error)
            )
          );
        if (pin) {
          const contained = hasVerifiedTip(view, pin);
          if (Result.isFailure(contained) || !contained.success) return yield* reject('rollback');
        }
        yield* grace.observe(view.inspectState().epoch.number, firstPinRead && pin !== null);
        firstPinRead = false;
        if (pin && pin.length === view.length && pin.head.equals(view.head)) return undefined;
        yield* pins
          .write({ head: view.head, length: view.length })
          .pipe(
            Effect.mapError((error) =>
              reject(error.reason === 'corrupt' ? 'corrupt' : 'storage', error)
            )
          );
        return undefined;
      });

      const haltRead = () =>
        pins.upgradeRequired
          .read()
          .pipe(
            Effect.mapError((error) =>
              reject(error.reason === 'corrupt' ? 'corrupt' : 'storage', error)
            )
          );
      /** Refuses while any durable halt stands. Only a freshly accepted view (`clear`) removes
       * halts, earliest first and each only once `view` verifies its exact record (or completes
       * an endorsed checkpoint join past `halt.position`); a halt recorded meanwhile stays.
       * `ensureCurrent` removes none, so any remaining halt refuses. Read on every call, never
       * cached per instance. */
      const admitHalt = Effect.fnUntraced(function* (view: LedgerView, clear: boolean) {
        for (let cleared = 0; cleared < 1024; cleared++) {
          const halt = yield* haltRead();
          if (halt === null) return undefined;
          const verifiedPast = hasVerifiedTip(view, {
            head: halt.head,
            length: halt.position + 1,
          });
          const clearedByCheckpoint =
            view.verification === 'endorsed-snapshot' &&
            view.historyStart > halt.position &&
            view.length > halt.position;
          if (
            !clear ||
            (!clearedByCheckpoint && (Result.isFailure(verifiedPast) || !verifiedPast.success))
          )
            return yield* reject('upgrade-required');
          yield* pins.upgradeRequired
            .clear(halt)
            .pipe(Effect.mapError((error) => reject('storage', error)));
        }
        return yield* reject('upgrade-required');
      });
      const ensureCurrent = Effect.fnUntraced(function* (view: LedgerView) {
        if (!continues(view)) return yield* reject('rollback');
        return yield* admitHalt(view, false);
      });
      /** A source failure that is itself an `upgrade-required` verdict records the halt. */
      const stoppedSource = (cause: unknown) =>
        Effect.gen(function* () {
          const halt = upgradeHaltOf(cause);
          if (halt === undefined) return reject('source', cause);
          if (halt !== null)
            yield* pins.upgradeRequired
              .record(halt)
              .pipe(Effect.mapError((error) => reject('storage', error)));
          return reject('upgrade-required', cause);
        });
      const isRetainedEpoch = (epoch: number) =>
        Number.isSafeInteger(epoch) &&
        epoch >= 0 &&
        Boolean(observed) &&
        epoch < observed!.inspectState().epoch.number &&
        !Result.getOrThrow(epochHistoryPacket(observed!, epoch)).abandoned;
      const retainedEpochGraceRemainingMs = Effect.fn(
        '@lody/e2ee-core/VerifiedLedger.retainedEpochGraceRemainingMs'
      )((epoch: number) =>
        serial.withPermit(
          Effect.suspend(() =>
            isRetainedEpoch(epoch) ? grace.remaining(epoch) : Effect.succeed(0)
          )
        )
      );
      return VerifiedLedger.of({
        upgradeRequired: Effect.fn('@lody/e2ee-core/VerifiedLedger.upgradeRequired')(function* () {
          return (yield* haltRead())?.position ?? null;
        }),
        retainedEpochGraceRemainingMs,
        canWriteRetainedEpoch: Effect.fn('@lody/e2ee-core/VerifiedLedger.canWriteRetainedEpoch')(
          (epoch: number) =>
            serial.withPermit(
              Effect.suspend(() =>
                isRetainedEpoch(epoch) ? grace.allowed(epoch) : Effect.succeed(false)
              )
            )
        ),
        current: Effect.fn('@lody/e2ee-core/VerifiedLedger.current')(function* () {
          const view = yield* source
            .current()
            .pipe(
              Effect.catch((cause) =>
                stoppedSource(cause).pipe(Effect.flatMap((error) => Effect.fail(error)))
              )
            );
          // Start at genuine observation, before waiting for another local pin operation.
          if (continues(view)) yield* grace.capture(view.inspectState().epoch.number);
          yield* serial.withPermit(accept(view));
          yield* admitHalt(view, true);
          return view;
        }),
        ensureCurrent: Effect.fn('@lody/e2ee-core/VerifiedLedger.ensureCurrent')(function* (view) {
          return yield* serial.withPermit(ensureCurrent(view));
        }),
      });
    })
  );
}
