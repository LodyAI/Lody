import { LedgerError } from './errors';
import { VerifiedLedger, upgradeHaltOf } from './verified-ledger';
import { own } from '../lifecycle';
import { Context, Effect, Layer, Option, Result, Semaphore } from 'effect';
import * as Bytes from '../foundation/bytes';
import { bytesEqual, decodeRetainedCbor, MAX_FEED_ORIGIN_BYTES } from '../foundation/cbor';
import {
  LedgerFeedSource,
  LedgerFeedInvalidation,
  LedgerViewSource,
  LedgerPinStore,
} from '../../services/ledger';
import { claimedRetainedHead } from './state-v7';
import { verifyCheckpointJoin, type CheckpointJoinInput } from './checkpoint-join';
import { LedgerViewSourceError } from '../../services/errors';
import { LedgerFeedStore, type LedgerFeedTail } from '../../services/stores';
import { WorkspaceScope } from '../../services/workspace';
import type { LocalStoreError } from '../../services/errors';
import {
  LedgerFeedError,
  prepareLedgerPageEffect,
  validLedgerOffset,
  type LedgerFeedState,
  type LedgerReadPage,
} from './feed-page';
import {
  exportVerifiedState,
  restoreVerifiedState,
  hasVerifiedTip,
  type RetainedLedgerState,
  extendLedger,
  extendLedgerEffect,
  hashRecordBytes,
  verifyLedger,
  verifyLedgerEffect,
  type LedgerTip,
  type LedgerView,
} from './index';
import {
  verifyLedgerSnapshot,
  type SnapshotTrust,
  type VerifiedViewSnapshotTrust,
} from './snapshot';

const fail = (code: LedgerFeedError['code']) => new LedgerFeedError({ code });
const fromStore = (error: LocalStoreError) =>
  fail(
    error.reason === 'closed'
      ? 'closed'
      : error.reason === 'storage'
        ? 'storage'
        : error.reason === 'conflict'
          ? 'conflict'
          : error.reason === 'capacity'
            ? 'read-too-large'
            : 'corrupt'
  );
const toLedgerError = (error: {
  readonly code: string;
  readonly position?: number;
  readonly head?: Uint8Array;
}) =>
  new LedgerFeedError({
    code:
      error.code === 'native-unavailable' || error.code === 'upgrade-required'
        ? error.code
        : 'wrong-parent',
    ...(error.position === undefined ? {} : { position: error.position }),
    ...(error.head === undefined ? {} : { head: error.head }),
  });

/**
 * An endorsed snapshot a feed starts from instead of genesis. `trust` qualifies
 * the endorser and is supplied independently on every open; stored bytes and
 * transport offsets never select an endorser or grant authority.
 */
export interface SnapshotFeedOrigin {
  readonly bytes: Uint8Array;
  readonly trust: SnapshotTrust | VerifiedViewSnapshotTrust;
  /** Source offset right after the snapshot's last record. */
  readonly offset: string;
}

/**
 * A checkpoint a feed starts from instead of genesis (specs/e2ee/snapshot-join.md): the join
 * input whose anchor the entry path authenticated, verified again on every open, and the source
 * offset right after the checkpoint record. Stored bytes and offsets never select the anchor.
 */
export interface CheckpointFeedOrigin {
  readonly join: CheckpointJoinInput;
  readonly offset: string;
  /** Optional already-verified suffix immediately following the checkpoint (e.g. account pairing admission). */
  readonly suffix?: { readonly records: readonly Uint8Array[]; readonly offset: string };
  /** Optional mandatory suffix limit (e.g. email first-use: 128 records / 8 MiB). */
  readonly suffixBudget?: { readonly maxRecords: number; readonly maxBytes: number };
}

/** Where a {@link LedgerFeed} starts: genesis, a checkpoint join, an endorsed snapshot, or this caller's retained state and source position. */
export type LedgerFeedOrigin =
  | {
      readonly kind: 'genesis';
      readonly record: Uint8Array;
      /** Optional already-verified suffix immediately following genesis (e.g. account pairing admission). */
      readonly suffix?: { readonly records: readonly Uint8Array[]; readonly offset: string };
      readonly suffixBudget?: { readonly maxRecords: number; readonly maxBytes: number };
    }
  | { readonly kind: 'checkpoint'; readonly checkpoint: CheckpointFeedOrigin }
  | { readonly kind: 'snapshot'; readonly snapshot: SnapshotFeedOrigin }
  | { readonly kind: 'retained'; readonly state: RetainedLedgerState; readonly offset: string };

/** Options of {@link LedgerFeed.layer}. */
export interface LedgerFeedOptions {
  readonly origin: LedgerFeedOrigin;
  /**
   * The checkpoint the stored feed must end at, chosen independently of the
   * store (for example from {@link LedgerPinStore} or the application's own
   * record). On first use it must equal the origin.
   */
  readonly expected: LedgerTip;
  /** maxRecords bounds appended records after the verified origin; rebase resets that suffix budget. maxBytes bounds the suffix (or total when maxStateBytes is omitted); maxStateBytes separately caps the serialized verified state. */
  readonly budget: {
    readonly maxRecords: number;
    readonly maxBytes: number;
    readonly maxStateBytes?: number;
  };
}

const tailOf = (state: LedgerFeedState, bytes: number): LedgerFeedTail => ({
  head: state.view.head.toBytes(),
  count: state.view.length,
  offset: state.offset,
  bootstrap: state.bootstrap,
  bytes,
});
const sameTail = (a: LedgerFeedTail, b: LedgerFeedTail) =>
  bytesEqual(a.head, b.head) &&
  a.count === b.count &&
  a.offset === b.offset &&
  a.bootstrap === b.bootstrap &&
  a.bytes === b.bytes;

const verifyOrigin = (
  anchor: Bytes.GenesisHash,
  origin: LedgerFeedOrigin,
  maxBytes: number,
  maxRecords: number
) =>
  Result.try({
    try: () => {
      const checkSuffixBeforeCopy = (
        baseBytes: number,
        suffix: { readonly records: readonly Uint8Array[]; readonly offset: string }
      ) => {
        if (!validLedgerOffset(suffix.offset)) throw fail('invalid-frame');
        if (!Array.isArray(suffix.records) || suffix.records.length > maxRecords)
          throw fail('read-too-large');
        let total = baseBytes;
        for (const record of suffix.records) {
          if (!(record instanceof Uint8Array) || record.length < 1 || record.length > 8192)
            throw fail('invalid-frame');
          total += record.length;
          if (total > maxBytes) throw fail('read-too-large');
        }
        return suffix.records.map((record) => new Uint8Array(record));
      };
      if (origin.kind === 'genesis') {
        const record = origin.record;
        if (!(record instanceof Uint8Array) || record.length < 1 || record.length > 8192)
          throw fail('invalid-frame');
        if (record.length > maxBytes) throw fail('read-too-large');
        const bytes = new Uint8Array(record);
        const baseView = Result.getOrThrow(
          verifyLedger({
            anchor,
            records: [bytes],
            checkpoint: { head: hashRecordBytes(bytes), length: 1 },
          })
        );
        if (origin.suffix && origin.suffix.records.length > 0) {
          const copied = checkSuffixBeforeCopy(bytes.length, origin.suffix);
          const view = Result.getOrThrow(
            extendLedger(baseView, copied, {
              head: hashRecordBytes(copied.at(-1)!),
              length: baseView.length + copied.length,
            })
          );
          const exported = exportVerifiedState(view, maxBytes);
          if (Result.isFailure(exported)) {
            throw exported.failure.code === 'oversize' ? fail('read-too-large') : exported.failure;
          }
          if (exported.success.bytes.length > maxBytes) throw fail('read-too-large');
          return {
            bytes: new Uint8Array(exported.success.bytes),
            view,
            offset: origin.suffix.offset,
            bootstrap: false,
          };
        }
        return { bytes, view: baseView, offset: '-1', bootstrap: true };
      }
      if (origin.kind === 'checkpoint') {
        const source = origin.checkpoint;
        const join = source.join;
        if (
          !(join.snapshot instanceof Uint8Array) ||
          join.snapshot.length < 1 ||
          join.snapshot.length > maxBytes ||
          !validLedgerOffset(source.offset)
        )
          throw fail('invalid-frame');
        if (!anchor.equals(join.genesis)) throw fail('wrong-parent');
        const baseView = Result.getOrThrow(
          verifyCheckpointJoin({ ...join, budget: Math.min(join.budget, maxBytes) })
        );
        if (source.suffix && source.suffix.records.length > 0) {
          const copied = checkSuffixBeforeCopy(join.snapshot.length, source.suffix);
          const view = Result.getOrThrow(
            extendLedger(baseView, copied, {
              head: hashRecordBytes(copied.at(-1)!),
              length: baseView.length + copied.length,
            })
          );
          const exported = exportVerifiedState(view, maxBytes);
          if (Result.isFailure(exported)) {
            throw exported.failure.code === 'oversize' ? fail('read-too-large') : exported.failure;
          }
          if (exported.success.bytes.length > maxBytes) throw fail('read-too-large');
          return {
            bytes: new Uint8Array(exported.success.bytes),
            view,
            offset: source.suffix.offset,
            bootstrap: false,
          };
        }
        return {
          bytes: new Uint8Array(join.snapshot),
          view: baseView,
          offset: source.offset,
          bootstrap: false,
        };
      }
      if (origin.kind === 'retained') {
        if (!validLedgerOffset(origin.offset)) throw fail('retained-cache-invalid');
        if (!(origin.state.bytes instanceof Uint8Array) || origin.state.bytes.length < 1)
          throw fail('retained-cache-invalid');
        if (origin.state.bytes.length > maxBytes) throw fail('read-too-large');
        const restored = restoreVerifiedState({ ...origin.state, budget: maxBytes });
        if (Result.isFailure(restored)) {
          if (
            restored.failure.code === 'upgrade-required' ||
            restored.failure.code === 'native-unavailable'
          )
            throw toLedgerError(restored.failure);
          throw fail('retained-cache-invalid');
        }
        if (!anchor.equals(restored.success.genesis)) throw fail('retained-cache-invalid');
        return {
          bytes: new Uint8Array(origin.state.bytes),
          view: restored.success,
          offset: origin.offset,
          bootstrap: false,
        };
      }
      const source = origin.snapshot;
      if (
        !(source.bytes instanceof Uint8Array) ||
        source.bytes.length < 1 ||
        source.bytes.length > maxBytes ||
        !validLedgerOffset(source.offset)
      )
        throw fail('invalid-frame');
      const bytes = new Uint8Array(source.bytes);
      const trustSource = source.trust;
      // A genuine token has private identity. Rebuilding its public shape would
      // discard provenance; external facts instead receive independent copies.
      const trust =
        trustSource.source === 'verified-view'
          ? trustSource
          : Object.freeze({
              source: trustSource.source,
              genesis: Result.getOrThrow(Bytes.genesisHash(trustSource.genesis.toBytes())),
              endorser: Result.getOrThrow(Bytes.signingPublicKey(trustSource.endorser.toBytes())),
              head: Result.getOrThrow(Bytes.recordHash(trustSource.head.toBytes())),
              length: trustSource.length,
              headSignature: Result.getOrThrow(
                Bytes.signature(trustSource.headSignature.toBytes())
              ),
              membershipId: Result.getOrThrow(
                Bytes.membershipId(trustSource.membershipId.toBytes())
              ),
              role: trustSource.role,
              kind: trustSource.kind,
              ...(trustSource.stateDigest
                ? {
                    stateDigest: Result.getOrThrow(
                      Bytes.recordHash(trustSource.stateDigest.toBytes())
                    ),
                  }
                : {}),
            });
      const view = Result.getOrThrow(
        verifyLedgerSnapshot({ snapshot: bytes, trust, budget: maxBytes })
      );
      if (!anchor.equals(view.genesis)) throw fail('wrong-parent');
      return { bytes, view, offset: source.offset, bootstrap: false };
    },
    catch: (error) =>
      error instanceof LedgerFeedError
        ? error
        : error instanceof LedgerError
          ? toLedgerError(error)
          : fail('wrong-parent'),
  });

/**
 * The application's local, verified copy of the ledger, kept up to date from
 * {@link LedgerFeedSource} pages.
 *
 * On open retained state is restored and every stored suffix byte is re-verified up to the
 * independently supplied `expected` checkpoint. `accept(page, checkpoint)`
 * verifies a page against the current view and appends it durably before the
 * new view is returned. Provide {@link LedgerFeed.viewSource} to feed the
 * verified view to every workflow.
 *
 * @category Workflows
 */
export class LedgerFeed extends Context.Service<
  LedgerFeed,
  {
    /** Return the verified in-memory view and durable position; a closed owner fails with LedgerFeedError. */
    current(): Effect.Effect<LedgerFeedState, LedgerFeedError>;
    /** Persist the verified pin first, then atomically replace the origin with the current retained v5 state. Save the returned local-only origin for reopen. */
    rebase(): Effect.Effect<
      Extract<LedgerFeedOrigin, { kind: 'retained' }>,
      LedgerFeedError,
      VerifiedLedger
    >;
    /** Verify one page against the independently supplied checkpoint, then atomically persist records and position. */
    accept(
      page: LedgerReadPage,
      checkpoint: LedgerTip
    ): Effect.Effect<LedgerFeedState, LedgerFeedError>;
  }
>()('@lody/e2ee-core/LedgerFeed') {
  /** Requires {@link WorkspaceScope} and {@link LedgerFeedStore}. */
  static readonly layer = (options: LedgerFeedOptions) =>
    Layer.effect(
      LedgerFeed,
      Effect.gen(function* () {
        const anchor = (yield* WorkspaceScope).genesis;
        const store = own(yield* LedgerFeedStore);
        const invalidation = Option.map(yield* Effect.serviceOption(LedgerFeedInvalidation), own);
        const budget = { ...options.budget };
        const stateMaxBytes = budget.maxStateBytes ?? budget.maxBytes;
        if (
          !Number.isSafeInteger(budget.maxRecords) ||
          budget.maxRecords < 1 ||
          budget.maxRecords > 1_000_000 ||
          !Number.isSafeInteger(budget.maxBytes) ||
          budget.maxBytes < 1 ||
          budget.maxBytes > MAX_FEED_ORIGIN_BYTES ||
          !Number.isSafeInteger(stateMaxBytes) ||
          stateMaxBytes < budget.maxBytes ||
          stateMaxBytes > MAX_FEED_ORIGIN_BYTES
        )
          return yield* fail('invalid-frame');
        const separateStateBudget = budget.maxStateBytes !== undefined;
        const originSuffixBudget =
          options.origin.kind === 'checkpoint'
            ? options.origin.checkpoint.suffixBudget
            : options.origin.kind === 'genesis'
              ? options.origin.suffixBudget
              : undefined;
        if (
          originSuffixBudget !== undefined &&
          (!Number.isSafeInteger(originSuffixBudget.maxRecords) ||
            originSuffixBudget.maxRecords < 1 ||
            !Number.isSafeInteger(originSuffixBudget.maxBytes) ||
            originSuffixBudget.maxBytes < 1)
        )
          return yield* fail('invalid-frame');
        const effectiveMaxRecords = originSuffixBudget
          ? Math.min(budget.maxRecords, originSuffixBudget.maxRecords)
          : budget.maxRecords;
        const effectiveMaxSuffixBytes = originSuffixBudget
          ? Math.min(budget.maxBytes, originSuffixBudget.maxBytes)
          : budget.maxBytes;
        let expected = {
          head: yield* Effect.fromResult(Bytes.recordHash(options.expected.head.toBytes())),
          length: options.expected.length,
        };
        if (!Number.isSafeInteger(expected.length) || expected.length < 1)
          return yield* fail('invalid-frame');
        const local = <A>(effect: Effect.Effect<A, LocalStoreError>) =>
          effect.pipe(Effect.mapError(fromStore));
        // The pin is independent of the disposable feed cache and is never reset.
        const pins = yield* Effect.serviceOption(LedgerPinStore);
        if (Option.isSome(pins)) {
          const pin = yield* local(pins.value.read());
          if (pin && pin.length >= expected.length) {
            if (pin.length === expected.length && !pin.head.equals(expected.head))
              return yield* fail('local-evidence-conflict');
            expected = pin;
          }
        }
        const loadOrInitOrigin = Effect.fnUntraced(function* () {
          let retained = options.origin.kind === 'retained';
          let originResult = verifyOrigin(
            anchor,
            options.origin,
            stateMaxBytes,
            effectiveMaxRecords
          );
          const callerOriginResult = originResult;
          if (
            Result.isFailure(originResult) &&
            originResult.failure.code === 'upgrade-required' &&
            Option.isSome(pins)
          )
            yield* local(
              pins.value.upgradeRequired.record({
                position: expected.length - 1,
                head: expected.head,
              })
            );
          if (
            Result.isFailure(originResult) &&
            !(retained && originResult.failure.code === 'retained-cache-invalid')
          )
            return yield* originResult.failure;
          const loadMaxBytes = separateStateBudget
            ? Math.min(MAX_FEED_ORIGIN_BYTES, stateMaxBytes + effectiveMaxSuffixBytes)
            : budget.maxBytes;
          const loaded = yield* Effect.result(local(store.load(budget.maxRecords, loadMaxBytes)));
          if (Result.isFailure(loaded) && loaded.failure.code !== 'corrupt')
            return yield* loaded.failure;
          let contents = Result.isSuccess(loaded) ? loaded.success : null;
          // A successful rebase commits its local origin and suffix in one store transaction.
          // Recover that origin even if the process died before returning it to its caller.
          if (
            contents &&
            contents.origin.length <= stateMaxBytes &&
            (Result.isFailure(originResult) ||
              !bytesEqual(contents.origin, originResult.success.bytes))
          ) {
            const root = decodeRetainedCbor(contents.origin, stateMaxBytes);
            const claimedHead = Result.isSuccess(root)
              ? claimedRetainedHead(root.success)
              : undefined;
            if (claimedHead) {
              const head = Bytes.recordHash(claimedHead);
              if (Result.isSuccess(head)) {
                const restored = restoreVerifiedState({
                  bytes: contents.origin,
                  genesis: anchor,
                  head: head.success,
                  length: contents.originCount,
                  budget: stateMaxBytes,
                });
                if (Result.isSuccess(restored)) {
                  originResult = Result.succeed({
                    bytes: new Uint8Array(contents.origin),
                    view: restored.success,
                    offset: contents.records.length === 0 ? contents.tail.offset : '-1',
                    bootstrap: false,
                  });
                  retained = true;
                }
              }
            }
          }
          return { retained, originResult, callerOriginResult, loaded, contents };
        });

        const verifyLocalSuffix = Effect.fnUntraced(function* (
          loadedState: Effect.Success<ReturnType<typeof loadOrInitOrigin>>
        ) {
          let { retained, originResult, contents } = loadedState;
          const { callerOriginResult, loaded } = loadedState;
          let preverified: LedgerView | undefined;
          let invalidSuffix = false;
          if (contents && Result.isSuccess(originResult)) {
            const base = originResult.success,
              tail = contents.tail;
            const hash = Bytes.recordHash(tail.head);
            invalidSuffix =
              contents.originCount !== base.view.length ||
              tail.count !== base.view.length + contents.records.length ||
              tail.bytes !==
                contents.origin.length +
                  contents.records.reduce((sum, row) => sum + row.length, 0) ||
              !validLedgerOffset(tail.offset) ||
              (tail.bootstrap &&
                (!base.bootstrap || tail.offset !== '-1' || contents.records.length !== 0));
            if (!invalidSuffix && Result.isSuccess(hash)) {
              const checked = yield* Effect.result(
                base.bootstrap
                  ? verifyLedgerEffect({
                      anchor,
                      records: [base.bytes, ...contents.records],
                      checkpoint: { head: hash.success, length: tail.count },
                    })
                  : extendLedgerEffect(base.view, contents.records, {
                      head: hash.success,
                      length: tail.count,
                    })
              );
              if (Result.isSuccess(checked)) preverified = checked.success;
              else if (
                checked.failure.code === 'native-unavailable' ||
                checked.failure.code === 'upgrade-required'
              )
                return yield* toLedgerError(checked.failure);
              else invalidSuffix = true;
            } else invalidSuffix = true;
          }
          const missingPin =
            preverified &&
            preverified.length >= expected.length &&
            !Result.getOrElse(hasVerifiedTip(preverified, expected), () => false);
          const needsRebuild =
            missingPin ||
            invalidSuffix ||
            Result.isFailure(loaded) ||
            Result.isFailure(originResult) ||
            (!retained &&
              Result.isSuccess(originResult) &&
              expected.length > (contents?.tail.count ?? originResult.success.view.length)) ||
            (contents !== null &&
              Result.isSuccess(originResult) &&
              !bytesEqual(contents.origin, originResult.success.bytes)) ||
            (Result.isSuccess(originResult) &&
              originResult.success.view.length > expected.length &&
              !Result.getOrElse(hasVerifiedTip(originResult.success.view, expected), () => false));
          if (needsRebuild) {
            const source = yield* Effect.serviceOption(LedgerFeedSource);
            const storedTail = yield* local(store.tail());
            if (Option.isNone(source) || (storedTail && !store.rebuild))
              return yield* fail('retained-cache-invalid');
            const target =
              storedTail && storedTail.count > expected.length
                ? {
                    length: storedTail.count,
                    head: yield* Effect.fromResult(Bytes.recordHash(storedTail.head)).pipe(
                      Effect.mapError(toLedgerError)
                    ),
                  }
                : expected;
            if (
              storedTail &&
              storedTail.count === expected.length &&
              !bytesEqual(storedTail.head, expected.head.toBytes())
            )
              return yield* fail('local-evidence-conflict');
            const checkpointBase =
              options.origin.kind === 'checkpoint' && Result.isSuccess(callerOriginResult)
                ? callerOriginResult.success
                : undefined;
            let offset = checkpointBase ? checkpointBase.offset : '-1';
            let rebuilt: LedgerView | undefined = checkpointBase?.view;
            let rebuiltRecords = 0;
            let rebuiltBytes = 0;
            while ((rebuilt?.length ?? 0) < target.length) {
              const remaining = originSuffixBudget
                ? originSuffixBudget.maxRecords - rebuiltRecords
                : 129;
              if (remaining < 1) return yield* fail('read-too-large');
              const page = yield* source.value.readAfter(offset, {
                maxRecords: Math.min(129, remaining),
              });
              if (
                page.requestOffset !== offset ||
                !validLedgerOffset(page.nextOffset) ||
                !Array.isArray(page.records) ||
                page.records.length === 0 ||
                page.records.length > 4096
              )
                return yield* fail('invalid-frame');
              if (page.nextOffset === offset) return yield* fail('invalid-offset');
              if (
                originSuffixBudget &&
                rebuiltRecords + page.records.length > originSuffixBudget.maxRecords
              )
                return yield* fail('read-too-large');
              const incoming: Uint8Array[] = [];
              let pageBytes = 0;
              for (const record of page.records) {
                if (!(record instanceof Uint8Array) || record.length < 1 || record.length > 8192)
                  return yield* fail('invalid-frame');
                pageBytes += record.length;
                if (pageBytes > 16 * 1024 * 1024) return yield* fail('read-too-large');
                rebuiltBytes += record.length;
                if (originSuffixBudget && rebuiltBytes > originSuffixBudget.maxBytes)
                  return yield* fail('read-too-large');
                incoming.push(new Uint8Array(record));
              }
              rebuiltRecords += incoming.length;
              const pageHead = hashRecordBytes(incoming[incoming.length - 1]!);
              rebuilt = rebuilt
                ? yield* extendLedgerEffect(rebuilt, incoming, {
                    length: rebuilt.length + incoming.length,
                    head: pageHead,
                  }).pipe(Effect.mapError(toLedgerError))
                : yield* verifyLedgerEffect({
                    anchor,
                    records: incoming,
                    checkpoint: { length: incoming.length, head: pageHead },
                  }).pipe(Effect.mapError(toLedgerError));
              offset = page.nextOffset;
            }
            if (!rebuilt) return yield* fail('local-evidence-conflict');
            const evidence = [expected, target];
            if (storedTail)
              evidence.push({
                length: storedTail.count,
                head: yield* Effect.fromResult(Bytes.recordHash(storedTail.head)).pipe(
                  Effect.mapError(toLedgerError)
                ),
              });
            for (const point of evidence) {
              const included = hasVerifiedTip(rebuilt, point);
              if (Result.isFailure(included) || !included.success)
                return yield* fail('local-evidence-conflict');
            }
            const saved = yield* Effect.fromResult(
              exportVerifiedState(rebuilt, stateMaxBytes)
            ).pipe(
              Effect.mapError((error) =>
                error.code === 'oversize'
                  ? new LedgerFeedError({ code: 'read-too-large' })
                  : toLedgerError(error)
              )
            );
            if (saved.bytes.length > stateMaxBytes) return yield* fail('read-too-large');
            const next = tailOf({ view: rebuilt, offset, bootstrap: false }, saved.bytes.length);
            yield* local(
              storedTail
                ? store.rebuild!(storedTail, saved.bytes, saved.length, next)
                : store.initialize(saved.bytes, saved.length, next)
            );
            contents = { origin: saved.bytes, originCount: saved.length, tail: next, records: [] };
            originResult = Result.succeed({
              bytes: new Uint8Array(saved.bytes),
              view: rebuilt,
              offset,
              bootstrap: false,
            });
            retained = true;
            preverified = rebuilt;
          }
          const origin = yield* Effect.fromResult(originResult);
          if (
            retained &&
            expected.length === origin.view.length &&
            !expected.head.equals(origin.view.head)
          )
            return yield* fail('local-evidence-conflict');
          if (origin.bytes.length > stateMaxBytes) return yield* fail('read-too-large');
          if (!contents) {
            if (
              !retained &&
              (!expected.head.equals(origin.view.head) || expected.length !== origin.view.length)
            )
              return yield* fail('wrong-parent');
            const tail = tailOf(origin, origin.bytes.length);
            yield* local(store.initialize(origin.bytes, origin.view.length, tail));
            contents = { origin: origin.bytes, originCount: origin.view.length, tail, records: [] };
          }
          const { tail, records } = contents;
          const recordBytes = records.reduce((size, record) => size + record.length, 0);
          const maxInitialBytes = separateStateBudget
            ? origin.bytes.length + effectiveMaxSuffixBytes
            : budget.maxBytes;
          if (
            !bytesEqual(contents.origin, origin.bytes) ||
            contents.originCount !== origin.view.length ||
            !Number.isSafeInteger(tail.count) ||
            tail.count !== origin.view.length + records.length ||
            records.length > budget.maxRecords ||
            !validLedgerOffset(tail.offset) ||
            tail.bytes !== origin.bytes.length + recordBytes ||
            tail.bytes > maxInitialBytes ||
            records.some((record) => record.length < 1 || record.length > 8192) ||
            (tail.bootstrap &&
              (!origin.bootstrap || tail.offset !== '-1' || records.length !== 0)) ||
            (!origin.bootstrap && records.length === 0 && tail.offset !== origin.offset)
          )
            return yield* fail('corrupt');
          const head = Bytes.recordHash(tail.head);
          if (Result.isFailure(head)) return yield* fail('corrupt');
          if (!retained && (!expected.head.equals(head.success) || expected.length !== tail.count))
            return yield* fail('wrong-parent');
          // Authenticate the local suffix against its stored endpoint, then prove the independent pin.
          const view: LedgerView =
            preverified ??
            (origin.bootstrap
              ? yield* verifyLedgerEffect({
                  anchor,
                  records: [origin.bytes, ...records],
                  checkpoint: { head: head.success, length: tail.count },
                }).pipe(Effect.mapError(toLedgerError))
              : yield* extendLedgerEffect(origin.view, records, {
                  head: head.success,
                  length: tail.count,
                }).pipe(Effect.mapError(toLedgerError)));
          return { retained, origin, tail, view };
        });

        const pagedCatchUpWithAutoRebase = Effect.fnUntraced(function* (
          verifiedState: Effect.Success<ReturnType<typeof verifyLocalSuffix>>
        ) {
          let { origin, view } = verifiedState;
          const { retained, tail } = verifiedState;
          let budgetOriginCount = origin.view.length;
          if (retained && view.length < expected.length) {
            const source = yield* Effect.serviceOption(LedgerFeedSource);
            if (Option.isNone(source)) return yield* fail('local-evidence-conflict');
            let pending: LedgerFeedState = { view, offset: tail.offset, bootstrap: false };
            const additions: Uint8Array[] = [];
            let bytes = tail.bytes;
            let pendingSuffixBytes = tail.bytes - origin.bytes.length;
            let needsCompaction = false;
            const maxCatchUpBytes = separateStateBudget ? effectiveMaxSuffixBytes : budget.maxBytes;
            while (pending.view.length < expected.length) {
              const page = yield* source.value.readAfter(pending.offset);
              if (
                !Array.isArray(page.records) ||
                page.records.length === 0 ||
                page.records.length > 4096
              )
                return yield* fail('local-evidence-conflict');
              let pageBytes = 0;
              for (const record of page.records) {
                if (!(record instanceof Uint8Array) || record.length < 1 || record.length > 8192)
                  return yield* fail('invalid-frame');
                pageBytes += record.length;
                if (pageBytes > 16 * 1024 * 1024) return yield* fail('read-too-large');
              }
              const incoming = page.records.map((record) => new Uint8Array(record));
              const checkpoint = {
                head: hashRecordBytes(incoming[incoming.length - 1]!),
                length: pending.view.length + incoming.length,
              };
              const next = yield* prepareLedgerPageEffect(
                pending,
                { ...page, records: incoming },
                checkpoint
              );
              const incomingBytes = incoming.reduce((sum, record) => sum + record.length, 0);
              bytes += incomingBytes;
              pendingSuffixBytes += incomingBytes;
              const overRecords = next.view.length - budgetOriginCount > effectiveMaxRecords;
              const overBytes =
                (separateStateBudget ? pendingSuffixBytes : bytes) > maxCatchUpBytes;
              if (overRecords || overBytes) {
                if (originSuffixBudget) return yield* fail('read-too-large');
                needsCompaction = true;
                additions.length = 0;
              } else if (!needsCompaction) {
                additions.push(...incoming);
              }
              pending = next;
            }
            const included = hasVerifiedTip(pending.view, expected);
            if (Result.isFailure(included) || !included.success)
              return yield* fail('local-evidence-conflict');
            if (needsCompaction) {
              if (!store.rebuild) return yield* fail('read-too-large');
              const saved = yield* Effect.fromResult(
                exportVerifiedState(pending.view, stateMaxBytes)
              ).pipe(
                Effect.mapError((error) =>
                  error.code === 'oversize'
                    ? new LedgerFeedError({ code: 'read-too-large' })
                    : toLedgerError(error)
                )
              );
              if (saved.bytes.length > stateMaxBytes) return yield* fail('read-too-large');
              const nextTail = tailOf(pending, saved.bytes.length);
              yield* local(store.rebuild(tail, saved.bytes, saved.length, nextTail));
              Object.assign(tail, nextTail);
              origin = {
                bytes: new Uint8Array(saved.bytes),
                view: pending.view,
                offset: pending.offset,
                bootstrap: false,
              };
              budgetOriginCount = saved.length;
            } else {
              const nextTail = tailOf(pending, bytes);
              yield* local(store.append(tail, additions, nextTail));
              Object.assign(tail, nextTail);
            }
            view = pending.view;
          }
          if (retained) {
            const included = hasVerifiedTip(view, expected);
            if (Result.isFailure(included) || !included.success)
              return yield* fail('local-evidence-conflict');
          }
          return { origin, tail, view, budgetOriginCount };
        });

        const initialized = yield* loadOrInitOrigin().pipe(
          Effect.flatMap(verifyLocalSuffix),
          Effect.flatMap(pagedCatchUpWithAutoRebase)
        );
        const { origin, tail, view } = initialized;
        let budgetOriginCount = initialized.budgetOriginCount;
        let state: LedgerFeedState = { view, offset: tail.offset, bootstrap: tail.bootstrap },
          totalBytes = tail.bytes,
          suffixBytes = tail.bytes - origin.bytes.length;
        // Verification can yield: reject a concurrent writer at this tail.
        const checkTail = Effect.fnUntraced(function* () {
          const stored = yield* local(store.tail());
          if (!stored || !sameTail(stored, tailOf(state, totalBytes)))
            return yield* fail('conflict');
          return undefined;
        });
        yield* checkTail();
        const serial = yield* Semaphore.make(1);
        const rebase = Effect.fnUntraced(function* () {
          yield* checkTail();
          if (state.bootstrap) return yield* fail('invalid-offset');
          const verified = yield* VerifiedLedger;
          yield* verified.current().pipe(Effect.mapError(() => fail('local-evidence-conflict')));
          yield* verified
            .ensureCurrent(state.view)
            .pipe(Effect.mapError(() => fail('local-evidence-conflict')));
          const saved = yield* Effect.fromResult(
            exportVerifiedState(state.view, stateMaxBytes)
          ).pipe(
            Effect.mapError((error) =>
              error.code === 'oversize'
                ? new LedgerFeedError({ code: 'read-too-large' })
                : toLedgerError(error)
            )
          );
          if (saved.bytes.length > stateMaxBytes) return yield* fail('read-too-large');
          // Never let interruption reverse the required durable ordering.
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* local(
                store.rebase(
                  tailOf(state, totalBytes),
                  saved.bytes,
                  saved.length,
                  tailOf(state, saved.bytes.length)
                )
              );
              totalBytes = saved.bytes.length;
              suffixBytes = 0;
              budgetOriginCount = saved.length;
            })
          );
          return { kind: 'retained' as const, state: saved, offset: state.offset };
        });

        const accept = Effect.fnUntraced(function* (page: LedgerReadPage, checkpoint: LedgerTip) {
          yield* checkTail();
          const observed = state;
          const incoming = page.records;
          if (!Array.isArray(incoming) || incoming.length > 4096)
            return yield* fail('read-too-large');
          // Index once over a captured length: never invoke caller iterators or getters twice.
          const count = incoming.length,
            copied: Uint8Array[] = [];
          const addedCount = observed.bootstrap ? Math.max(0, count - 1) : count;
          if (observed.view.length - budgetOriginCount + addedCount > effectiveMaxRecords)
            return yield* fail('read-too-large');
          let pageBytes = 0,
            addedBytes = 0;
          const maxTotalBytes = separateStateBudget
            ? totalBytes - suffixBytes + effectiveMaxSuffixBytes
            : budget.maxBytes;
          for (let index = 0; index < count; index++) {
            const record = incoming[index];
            if (!(record instanceof Uint8Array) || record.length < 1 || record.length > 8192)
              return yield* fail('invalid-frame');
            pageBytes += record.length;
            if (!observed.bootstrap || index > 0) addedBytes += record.length;
            if (
              pageBytes > 16 * 1024 * 1024 ||
              totalBytes + addedBytes > maxTotalBytes ||
              suffixBytes + addedBytes > effectiveMaxSuffixBytes
            )
              return yield* fail('read-too-large');
            copied.push(new Uint8Array(record));
          }
          if (incoming.length !== count) return yield* fail('invalid-frame');
          const next = yield* prepareLedgerPageEffect(
            observed,
            {
              requestOffset: page.requestOffset,
              nextOffset: page.nextOffset,
              upToDate: page.upToDate,
              records: copied,
            },
            checkpoint
          );
          // A bootstrap page repeats the stored genesis record.
          const additions = copied.slice(observed.bootstrap ? 1 : 0);
          const bytes = additions.reduce((size, record) => size + record.length, totalBytes);
          const nextSuffixBytes = additions.reduce(
            (size, record) => size + record.length,
            suffixBytes
          );
          if (
            next.view.length - budgetOriginCount > effectiveMaxRecords ||
            bytes > maxTotalBytes ||
            nextSuffixBytes > effectiveMaxSuffixBytes
          )
            return yield* fail('read-too-large');
          if (state !== observed) return yield* fail('conflict');
          yield* local(store.append(tailOf(observed, totalBytes), additions, tailOf(next, bytes)));
          state = next;
          totalBytes = bytes;
          suffixBytes = nextSuffixBytes;
          // No yield between publication and retirement of dependent RAM grants.
          if (
            (next.view.length !== observed.view.length ||
              !next.view.head.equals(observed.view.head)) &&
            Option.isSome(invalidation)
          )
            invalidation.value.invalidate();
          return { ...state };
        });

        return LedgerFeed.of({
          rebase: Effect.fn('@lody/e2ee-core/LedgerFeed.rebase')(function* () {
            return yield* serial.withPermit(rebase());
          }),
          current: Effect.fn('@lody/e2ee-core/LedgerFeed.current')(function* () {
            yield* checkTail();
            return { ...state };
          }),
          accept: Effect.fn('@lody/e2ee-core/LedgerFeed.accept')(function* (page, checkpoint) {
            return yield* serial.withPermit(
              accept(page, checkpoint).pipe(
                Effect.tapError((error) => {
                  const halt = upgradeHaltOf(error);
                  return halt && Option.isSome(pins)
                    ? local(pins.value.upgradeRequired.record(halt))
                    : Effect.void;
                })
              )
            );
          }),
        });
      })
    );

  /** {@link LedgerViewSource} backed by the feed's current verified view. */
  static readonly viewSource = Layer.effect(
    LedgerViewSource,
    Effect.gen(function* () {
      const feed = yield* LedgerFeed;
      return LedgerViewSource.of({
        current: () =>
          feed.current().pipe(
            Effect.map((state) => state.view),
            Effect.mapError((cause) => new LedgerViewSourceError({ cause }))
          ),
      });
    })
  );
}
