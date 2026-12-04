import { own } from '../lifecycle';
import { Brand, Context, Effect, Layer, Ref, Schema, Semaphore, Result, Option } from 'effect';
import type { GenesisHash } from '../foundation/bytes';
import { bytesEqual } from '../foundation/cbor';
import {
  decodeRecord,
  extendLedger,
  checkAdmissionEvidence,
  extendLedgerEffect,
  hashRecordBytes,
  hasVerifiedCheckpoint,
  isSelfServiceRecord,
  verifyLedgerEffect,
  verifiedRecordLength,
  type LedgerCheckpoint,
  type LedgerError,
  type LedgerView,
} from '../ledger';
import { LedgerLogError, type LocalStoreError } from '../../services/errors';
import {
  LedgerLog,
  SubmissionJournal,
  type SubmissionEntry,
  type SubmissionOutcome,
  type SubmissionResult,
} from '../../services/ledger';
import { VerifiedLedger } from '../ledger/verified-ledger';
import { WorkspaceScope } from '../../services/workspace';
import { LedgerFeedStore } from '../../services/stores';

/** Branded proof of a pre-CAS inspection for a specific submission turn. */
export type PreCasInspection = {
  readonly outcome: SubmissionOutcome | null;
  readonly checkpoint: LedgerCheckpoint;
} & Brand.Brand<'PreCasInspection'>;
const PreCasInspection = Brand.nominal<PreCasInspection>();

type VerifiedLedgerPrefix = {
  readonly records: readonly Uint8Array[];
  readonly view: LedgerView;
};

/**
 * A submission could not proceed.
 *
 * - `busy`: another record is already in flight (or the journal moved
 *   concurrently); finish or acknowledge it first.
 * - `rollback`: the log no longer contains a checkpoint this device observed.
 * - `missing-parent`: the log does not contain the record's parent.
 * - `ordinary-only`: genesis records are never submitted.
 * - `corrupt`: the journal disagrees with the log about a recorded outcome.
 * - `unconfirmed`: the append's outcome is still unknown; call `resume` later.
 *
 * @category Errors
 */
export class SubmissionError extends Schema.TaggedError<SubmissionError>()('SubmissionError', {
  reason: Schema.Literals([
    'storage',
    'busy',
    'rollback',
    'missing-parent',
    'ordinary-only',
    'corrupt',
    'unconfirmed',
  ]),
  /** The failed append, for allowlisted diagnostics only; it never proves an outcome. */
  cause: Schema.optional(Schema.Defect()),
}) {}
const fail = (reason: SubmissionError['reason']) => new SubmissionError({ reason });
const fromStore = (error: LocalStoreError) =>
  fail(error.reason === 'conflict' ? 'busy' : error.reason === 'corrupt' ? 'corrupt' : 'storage');

/** Every failure a submission step can report. */
export type SubmissionFailure = SubmissionError | LedgerLogError | LedgerError;

/**
 * Submit signed ledger records to the {@link LedgerLog} exactly once.
 *
 * One record per workspace is in flight at a time. `submit` saves the original
 * in {@link SubmissionJournal}, appends it with compare-and-swap at its parent
 * and reads the log back to decide `Committed` (these exact bytes are in the
 * log) or `Conflict` (another record took the parent). A fresh self-service
 * original explicitly refused before CAS may release its slot at its unchanged
 * first-attempt revision. Other failures and interruptions keep the original for
 * `resume`, which is the only retry path:
 * it never re-signs. Finite: no timer or background retry.
 *
 * @category Workflows
 */
export class LedgerSubmission extends Context.Service<
  LedgerSubmission,
  {
    /**
     * Submit `record`, or continue it if it is already the one in flight. An
     * admission (tag 1/4) must carry its exact possession `evidence`, whose digest
     * is the record's `possessionDigest`; every other record carries none
     * (`bad-proof` otherwise). Both are journaled together and resent unchanged.
     */
    submit(
      record: Uint8Array,
      evidence?: Uint8Array | null
    ): Effect.Effect<SubmissionResult, SubmissionFailure>;
    /** Continue the in-flight submission, if any. */
    resume(): Effect.Effect<SubmissionResult | null, SubmissionFailure>;
    /** Release a finished result so the next record can be submitted. */
    acknowledge(result: SubmissionResult): Effect.Effect<void, SubmissionError>;
    /** The journal's current entry (pending or finished original), without contacting the log. */
    pending(): Effect.Effect<SubmissionEntry, SubmissionError>;
  }
>()('@lody/e2ee-core/LedgerSubmission') {
  /** Requires {@link WorkspaceScope}, {@link SubmissionJournal} and {@link LedgerLog}. */
  static readonly layer = Layer.effect(
    LedgerSubmission,
    Effect.gen(function* () {
      const anchor: GenesisHash = (yield* WorkspaceScope).genesis;
      const journal = own(yield* SubmissionJournal);
      const log = own(yield* LedgerLog);
      const verifiedOpt = yield* Effect.serviceOption(VerifiedLedger);
      const feedOpt = Option.map(yield* Effect.serviceOption(LedgerFeedStore), own);
      const store = <A>(effect: Effect.Effect<A, LocalStoreError>) =>
        effect.pipe(Effect.mapError(fromStore));

      const serial = Semaphore.makeUnsafe(1);
      const cachedPrefixRef = yield* Ref.make<VerifiedLedgerPrefix | null>(null);
      const parentViewRef = yield* Ref.make<LedgerView | null>(null);

      const inspect = Effect.fnUntraced(function* (
        record: Uint8Array,
        pin: LedgerCheckpoint | null
      ) {
        const decoded = yield* Effect.fromResult(decodeRecord(record));
        if (decoded.body.type !== 'ordinary') return yield* fail('ordinary-only');
        const parent = decoded.body.previousHash;
        if (Option.isSome(verifiedOpt)) {
          const current = yield* verifiedOpt.value
            .current()
            .pipe(Effect.mapError((cause) => new LedgerLogError({ cause })));
          const held = yield* Effect.fromResult(
            verifiedRecordLength(current, hashRecordBytes(record))
          );
          const recordAt = Option.isSome(feedOpt) ? feedOpt.value.recordAt : undefined;
          if (held !== null && recordAt && (!pin || pin.length >= current.historyStart)) {
            const frame = yield* recordAt(held).pipe(
              Effect.mapError((cause) => new LedgerLogError({ cause }))
            );
            if (frame) {
              if (pin && !(yield* Effect.fromResult(hasVerifiedCheckpoint(current, pin))))
                return yield* fail('rollback');
              return PreCasInspection({
                outcome: bytesEqual(frame, record) ? 'Committed' : 'Conflict',
                checkpoint: { head: current.head, length: current.length },
              });
            }
          }
          const known = yield* Ref.get(parentViewRef);
          const base = current.head.equals(parent)
            ? current
            : known?.head.equals(parent) && known.genesis.equals(current.genesis)
              ? known
              : null;
          if (log.readFrom && base && (!pin || pin.length >= base.historyStart)) {
            yield* Ref.set(parentViewRef, base);
            const incoming = yield* log.readFrom(anchor, base);
            const suffix: Uint8Array[] = [];
            for (const bytes of incoming.records)
              suffix.push((yield* Effect.fromResult(decodeRecord(bytes))).recordBytes);
            const view = yield* extendLedgerEffect(base, suffix, incoming.checkpoint);
            if (pin) {
              const included = hasVerifiedCheckpoint(view, pin);
              if (Result.isFailure(included) || !included.success) return yield* fail('rollback');
            }
            yield* Effect.fromResult(
              extendLedger(base, [record], {
                head: hashRecordBytes(record),
                length: base.length + 1,
              })
            );
            const outcome: SubmissionOutcome | null = suffix.some((bytes) =>
              bytesEqual(bytes, record)
            )
              ? 'Committed'
              : view.head.equals(parent)
                ? null
                : 'Conflict';
            return PreCasInspection({
              outcome,
              checkpoint: { head: view.head, length: view.length },
            });
          }
        }
        const incoming = yield* log.read(anchor);
        // Parsing bounds each copy and detaches arrays owned by an asynchronous host.
        const records: Uint8Array[] = [];
        for (const bytes of incoming.records)
          records.push((yield* Effect.fromResult(decodeRecord(bytes))).recordBytes);
        const parentIndex = records.findIndex((bytes) => hashRecordBytes(bytes).equals(parent));
        if (parentIndex < 0) return yield* fail('missing-parent');
        // Authenticate the predecessor once, then verify only the remote suffix.
        // The pending operation must still be valid at its original parent.
        const cachedPrefix = yield* Ref.get(cachedPrefixRef);
        const canExtendCached =
          cachedPrefix !== null &&
          cachedPrefix.records.length <= parentIndex + 1 &&
          cachedPrefix.records.every((bytes, index) => bytesEqual(bytes, records[index]!));
        const predecessor = canExtendCached
          ? cachedPrefix.records.length === parentIndex + 1 && cachedPrefix.view.head.equals(parent)
            ? cachedPrefix.view
            : yield* extendLedgerEffect(
                cachedPrefix.view,
                records.slice(cachedPrefix.records.length, parentIndex + 1),
                { head: parent, length: parentIndex + 1 }
              )
          : yield* verifyLedgerEffect({
              anchor,
              records: records.slice(0, parentIndex + 1),
              checkpoint: { head: parent, length: parentIndex + 1 },
            });
        const view = yield* extendLedgerEffect(
          predecessor,
          records.slice(parentIndex + 1),
          incoming.checkpoint
        );
        yield* Ref.set(cachedPrefixRef, { records: records.slice(), view });
        if (
          pin &&
          (records.length < pin.length ||
            !hashRecordBytes(records[pin.length - 1]!).equals(pin.head))
        )
          return yield* fail('rollback');
        yield* Effect.fromResult(
          extendLedger(predecessor, [record], {
            head: hashRecordBytes(record),
            length: parentIndex + 2,
          })
        );
        const found = records.some((bytes) => bytesEqual(bytes, record));
        const outcome: SubmissionOutcome | null = found
          ? 'Committed'
          : view.head.equals(parent)
            ? null
            : 'Conflict';
        return PreCasInspection({ outcome, checkpoint: { head: view.head, length: view.length } });
      });

      const recover = Effect.fnUntraced(function* (
        expectedRecord?: Uint8Array,
        creationRevision?: number,
        prepared?: PreCasInspection
      ): Effect.fn.Return<SubmissionResult | null, SubmissionFailure> {
        const entry = yield* store(journal.load(anchor));
        if (expectedRecord && (!entry.record || !bytesEqual(entry.record, expectedRecord)))
          return yield* fail('busy');
        if (!entry.record) return null;
        const record = entry.record;
        let checked = prepared ?? (yield* inspect(record, entry.checkpoint));
        if (entry.outcome) {
          if (checked.outcome !== entry.outcome) return yield* fail('corrupt');
          yield* store(
            journal.finish(anchor, record, entry.outcome, entry.checkpoint, checked.checkpoint)
          );
          return { outcome: entry.outcome, record: new Uint8Array(record) };
        }
        if (!checked.outcome) {
          const attemptRevision = yield* store(
            journal.observe(anchor, record, entry.checkpoint, checked.checkpoint)
          );
          // Even a typed lost-response failure requires readback. An interruption leaves
          // the saved original bytes for the next owning Scope to recover.
          const appended = yield* Effect.result(
            log.appendCas(
              anchor,
              checked.checkpoint,
              new Uint8Array(record),
              entry.evidence && new Uint8Array(entry.evidence)
            )
          );
          if (
            Result.isFailure(appended) &&
            appended.failure.reason === 'self-service-rate-limited' &&
            creationRevision !== undefined &&
            attemptRevision === creationRevision + 1
          ) {
            if (
              isSelfServiceRecord(yield* Effect.fromResult(decodeRecord(record))) &&
              (yield* store(
                journal.rejectUnsent(anchor, record, checked.checkpoint, attemptRevision)
              ))
            )
              return yield* appended.failure;
          }
          checked = yield* inspect(record, checked.checkpoint);
          if (!checked.outcome)
            return yield* new SubmissionError({
              reason: 'unconfirmed',
              ...(Result.isFailure(appended) ? { cause: appended.failure } : {}),
            });
          const observed = yield* store(journal.load(anchor));
          yield* store(
            journal.finish(anchor, record, checked.outcome, observed.checkpoint, checked.checkpoint)
          );
        } else {
          yield* store(
            journal.finish(anchor, record, checked.outcome, entry.checkpoint, checked.checkpoint)
          );
        }
        return { outcome: checked.outcome, record: new Uint8Array(record) };
      });

      const acknowledge = Effect.fn('@lody/e2ee-core/LedgerSubmission.acknowledge')(function* (
        result: SubmissionResult
      ) {
        return yield* serial.withPermit(store(journal.acknowledge(anchor, result)));
      });

      return LedgerSubmission.of({
        submit: Effect.fn('@lody/e2ee-core/LedgerSubmission.submit')(function* (
          input: Uint8Array,
          evidenceInput: Uint8Array | null = null
        ) {
          return yield* serial.withPermit(
            Effect.gen(function* () {
              const record = (yield* Effect.fromResult(decodeRecord(input))).recordBytes;
              const evidence = evidenceInput && new Uint8Array(evidenceInput);
              yield* Effect.fromResult(checkAdmissionEvidence(record, evidence));
              const entry = yield* store(journal.load(anchor));
              if (entry.record && !bytesEqual(entry.record, record)) return yield* fail('busy');
              let creationRevision: number | undefined;
              let prepared: PreCasInspection | undefined;
              if (!entry.record) {
                prepared = yield* inspect(record, entry.checkpoint);
                creationRevision =
                  (yield* store(journal.prepare(anchor, record, evidence))) ?? undefined;
              }
              const result = yield* recover(record, creationRevision, prepared);
              if (!result) return yield* fail('corrupt');
              return result;
            })
          );
        }),
        resume: Effect.fn('@lody/e2ee-core/LedgerSubmission.resume')(function* () {
          return yield* serial.withPermit(recover());
        }),
        // Keep the pre-tracing contract: detach input at invocation, before
        // Effect.fn's lazy body runs or the caller mutates the result.
        acknowledge: (result) =>
          acknowledge({
            outcome: result.outcome,
            record: new Uint8Array(result.record),
          }),
        pending: Effect.fn('@lody/e2ee-core/LedgerSubmission.pending')(function* () {
          return yield* store(journal.load(anchor));
        }),
      });
    })
  );
}
