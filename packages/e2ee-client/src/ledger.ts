import { Context, Effect, Layer, Option, Result } from 'effect';
import {
  LedgerFeed,
  LedgerFeedError,
  VerifiedLedger,
  type LedgerFeedOrigin,
  type LedgerReadPage,
  type WorkspaceInvitationSnapshot,
  type LedgerView,
} from '@lody/e2ee-core';
import {
  Bytes,
  hashRecordBytes,
  snapshotTrustFromView,
  verifyLedgerEffect,
  verifyLedgerSnapshot,
  requireLedgerContinuation,
} from '@lody/e2ee-core/protocol';
import {
  LedgerFeedInvalidation,
  LedgerFeedStore,
  LedgerFeedSource,
  LedgerSync,
  LedgerLog,
  LedgerLogError,
  LedgerPinStore,
  SubmissionJournal,
  WorkspaceScope,
} from '@lody/e2ee-core/services';
import { verifyPersonalApproval, verifyPersonalOffer } from './pairing';
import { fromHex } from './bytes';
import { fail } from './errors';
import type { PersonalApproval } from './platform';

/** First signed snapshot original, retained separately from later identity approvals. It is untrusted until qualified on each open. */
export interface PersonalLedgerOrigin {
  readonly invitation: WorkspaceInvitationSnapshot;
  readonly endorser: Bytes.SigningPublicKey;
}

/** Requalify the unchanged snapshot from its independently replayed signed prefix. */
export const qualifyPersonalLedgerOrigin = Effect.fnUntraced(function* (
  approval: Extract<PersonalApproval, { kind: 'history' }>
) {
  const original = approval.originalOrigin;
  if (!original) return yield* fail('invalid-input');
  const receipt = original.invitation;
  if (receipt.workspaceId !== approval.offer.workspaceId || receipt.length > approval.view.length)
    return yield* fail('history-conflict');
  const prefix = yield* verifyLedgerEffect({
    anchor: approval.view.genesis,
    records: approval.pages
      .flatMap((page) => page.recordsHex)
      .slice(0, receipt.length)
      .map(fromHex),
    checkpoint: { head: receipt.head, length: receipt.length },
  });
  const trust = yield* Effect.fromResult(
    snapshotTrustFromView(prefix, original.endorser, receipt.headSignature)
  );
  const view = yield* Effect.fromResult(
    verifyLedgerSnapshot({ snapshot: receipt.snapshot, trust })
  );
  return {
    view,
    snapshot: { bytes: new Uint8Array(receipt.snapshot), offset: receipt.offset, trust },
  };
});
/** Feed and submission composition over injected ports, preserving a single origin and rollback pin across local identity replacement. */
export const personalLedgerControl = (input: {
  readonly approval: PersonalApproval;
  readonly preferFeedSuffix?: boolean;
  readonly budget?: Partial<NonNullable<Parameters<typeof LedgerFeed.layer>[0]['budget']>>;
}) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const approval = input.approval,
        genesis = (yield* WorkspaceScope).genesis;
      if (!genesis.equals(approval.view.genesis)) return yield* fail('scope-mismatch');
      const store = yield* LedgerFeedStore,
        source = yield* LedgerFeedSource,
        pins = yield* LedgerPinStore,
        submissions = yield* SubmissionJournal,
        log = yield* LedgerLog,
        invalidation = yield* Effect.serviceOption(LedgerFeedInvalidation);
      const readAfter = source.readAfter.bind(source),
        readLog = log.read.bind(log),
        injectedReadFrom = log.readFrom?.bind(log),
        append = log.appendCas.bind(log);
      let origin: LedgerFeedOrigin, originView: LedgerView;
      if (approval.kind === 'snapshot') {
        const verified = yield* Effect.fromResult(
          verifyPersonalApproval(approval.offer, approval.invitation)
        );
        yield* Effect.fromResult(requireLedgerContinuation(verified.view, approval.view));
        origin = { kind: 'snapshot', snapshot: verified.snapshot };
        originView = verified.view;
      } else if (approval.kind === 'checkpoint') {
        yield* Effect.fromResult(requireLedgerContinuation(approval.view, approval.view));
        origin = approval.origin;
        originView = approval.view;
      } else if (approval.kind === 'retained') {
        yield* Effect.fromResult(requireLedgerContinuation(approval.view, approval.view));
        origin = { kind: 'retained', state: approval.state, offset: approval.offset };
        originView = approval.view;
      } else {
        yield* Effect.fromResult(requireLedgerContinuation(approval.view, approval.view));
        if (approval.originalOrigin) {
          const qualified = yield* qualifyPersonalLedgerOrigin(approval);
          originView = qualified.view;
          origin = { kind: 'snapshot', snapshot: qualified.snapshot };
        } else {
          origin = { kind: 'genesis', record: fromHex(approval.offer.genesisRecordHex) };
          originView = yield* Effect.fromResult(verifyPersonalOffer(approval.offer));
        }
        yield* Effect.fromResult(requireLedgerContinuation(originView, approval.view));
      }
      const tail = yield* store.tail();
      const expected = tail
        ? { head: Result.getOrThrow(Bytes.recordHash(tail.head)), length: tail.count }
        : { head: originView.head, length: originView.length };
      const feedDeps = Layer.mergeAll(
        Layer.succeed(WorkspaceScope, { genesis }),
        Layer.succeed(LedgerFeedStore, store),
        Layer.succeed(LedgerFeedSource, source),
        Layer.succeed(LedgerPinStore, pins),
        ...(Option.isSome(invalidation)
          ? [Layer.succeed(LedgerFeedInvalidation, invalidation.value)]
          : [])
      );
      const suffixRecords =
        origin.kind === 'checkpoint'
          ? (origin.checkpoint.suffix?.records ?? [])
          : origin.kind === 'genesis'
            ? (origin.suffix?.records ?? [])
            : [];
      const suffixBytes = suffixRecords.reduce((sum, rec) => sum + rec.byteLength, 0);
      const originBytes = Math.min(
        1_000_000_000,
        (origin.kind === 'checkpoint' ? origin.checkpoint.join.snapshot.byteLength : 0) +
          suffixBytes +
          32 * 1024 * 1024
      );
      const services = yield* Layer.build(
        LedgerFeed.layer({
          origin,
          expected,
          // Counts the suffix after the verified origin, not the absolute ledger sequence.
          budget: {
            maxRecords: Math.max(input.budget?.maxRecords ?? 1_000_000, suffixRecords.length),
            maxBytes: Math.max(input.budget?.maxBytes ?? 32 * 1024 * 1024, originBytes),
            maxStateBytes: Math.max(input.budget?.maxStateBytes ?? 512 * 1024 * 1024, originBytes),
          },
        }).pipe(Layer.provide(feedDeps))
      );
      const feed = Context.get(services, LedgerFeed);
      const verifiedServices = yield* Layer.build(
        VerifiedLedger.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(WorkspaceScope, { genesis }),
              Layer.succeed(LedgerPinStore, pins),
              LedgerFeed.viewSource.pipe(Layer.provide(Layer.succeed(LedgerFeed, feed)))
            )
          )
        )
      );
      const verified = Context.get(verifiedServices, VerifiedLedger);
      const acceptWithCompaction = (
        page: LedgerReadPage,
        checkpoint: { readonly head: Bytes.RecordHash; readonly length: number }
      ) =>
        feed.accept(page, checkpoint).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (!(error instanceof LedgerFeedError) || error.code !== 'read-too-large')
                return yield* error;
              const state = yield* feed.current();
              if (state.bootstrap) return yield* error;
              yield* feed.rebase().pipe(Effect.provideService(VerifiedLedger, verified));
              return yield* feed.accept(page, checkpoint);
            })
          )
        );
      const MAX_PAGE_BYTES = 8 * 1024 * 1024;
      const advanceFeed = Effect.fnUntraced(function* (collectSuffix = false) {
        const suffix: Uint8Array[] = [];
        let suffixBytes = 0;
        let pinnedCheckpoint:
          | { readonly head: Bytes.RecordHash; readonly length: number }
          | undefined;
        while (true) {
          const state = yield* feed.current(),
            page = yield* readAfter(state.offset);
          if (!Array.isArray(page.records) || page.records.length > 129)
            return yield* new LedgerFeedError({ code: 'read-too-large' });
          let pageBytes = 0;
          for (const record of page.records) {
            if (!(record instanceof Uint8Array))
              return yield* new LedgerFeedError({ code: 'invalid-frame' });
            pageBytes += record.length;
          }
          if (pageBytes > MAX_PAGE_BYTES)
            return yield* new LedgerFeedError({ code: 'read-too-large' });
          if (!page.upToDate && page.records.length === 0 && page.nextOffset === state.offset)
            return yield* new LedgerFeedError({ code: 'invalid-frame' });
          const expectedStart = state.bootstrap ? 0 : state.view.length;
          if (page.startIndex !== undefined && page.startIndex !== expectedStart)
            return yield* new LedgerFeedError({ code: 'conflict' });
          const added =
            state.bootstrap && page.records.length ? page.records.slice(1) : page.records;
          const length = state.view.length + added.length;
          const head = page.records.length ? hashRecordBytes(page.records.at(-1)) : state.view.head;
          if (page.checkpoint !== undefined) {
            if (!Number.isSafeInteger(page.checkpoint.length) || page.checkpoint.length < length)
              return yield* new LedgerFeedError({ code: 'conflict' });
            if (!pinnedCheckpoint) {
              pinnedCheckpoint = page.checkpoint;
            } else if (
              page.checkpoint.length !== pinnedCheckpoint.length ||
              !page.checkpoint.head.equals(pinnedCheckpoint.head)
            ) {
              return yield* new LedgerFeedError({ code: 'conflict' });
            }
          }
          if (pinnedCheckpoint && !page.upToDate && length >= pinnedCheckpoint.length)
            return yield* new LedgerFeedError({ code: 'conflict' });
          if (
            pinnedCheckpoint &&
            page.upToDate &&
            (length !== pinnedCheckpoint.length || !head.equals(pinnedCheckpoint.head))
          )
            return yield* new LedgerFeedError({ code: 'conflict' });
          const next = yield* acceptWithCompaction(page, { head, length });
          if (collectSuffix) {
            for (const record of added) {
              suffixBytes += record.length;
              if (suffixBytes > 32 * 1024 * 1024)
                return yield* new LedgerFeedError({ code: 'read-too-large' });
              suffix.push(new Uint8Array(record));
            }
          }
          if (page.upToDate) {
            if (
              pinnedCheckpoint &&
              (next.view.length !== pinnedCheckpoint.length ||
                !next.view.head.equals(pinnedCheckpoint.head))
            )
              return yield* new LedgerFeedError({ code: 'conflict' });
            return { next, suffix };
          }
        }
      });
      const refresh = Effect.fnUntraced(function* () {
        return (yield* advanceFeed(false)).next;
      });
      const readSuffix = Effect.fnUntraced(function* (anchor: Bytes.GenesisHash, base: LedgerView) {
        if (!anchor.equals(genesis)) return yield* new LedgerLogError({});
        const start = yield* feed
          .current()
          .pipe(Effect.mapError((cause) => new LedgerLogError({ cause })));
        if (start.view.length !== base.length || !start.view.head.equals(base.head)) {
          const full = yield* readLog(anchor);
          if (full.records.length < base.length || full.checkpoint.length < base.length)
            return yield* new LedgerLogError({});
          return {
            records: full.records.slice(base.length),
            checkpoint: full.checkpoint,
          };
        }
        const { next, suffix } = yield* advanceFeed(true).pipe(
          Effect.mapError((cause) => new LedgerLogError({ cause }))
        );
        return {
          records: suffix,
          checkpoint: { head: next.view.head, length: next.view.length },
        };
      });
      const readFrom = Effect.fnUntraced(function* (anchor: Bytes.GenesisHash, base: LedgerView) {
        if (!injectedReadFrom) return yield* readSuffix(anchor, base);
        if (input.preferFeedSuffix) {
          const start = yield* Effect.result(feed.current());
          if (
            Result.isSuccess(start) &&
            !start.success.bootstrap &&
            start.success.view.length === base.length &&
            start.success.view.head.equals(base.head)
          ) {
            return yield* readSuffix(anchor, base);
          }
        }
        return yield* injectedReadFrom(anchor, base);
      });
      const current = Effect.fnUntraced(function* () {
        const state = yield* feed.current();
        yield* Effect.fromResult(requireLedgerContinuation(approval.view, state.view));
        return state;
      });
      if (approval.kind === 'history') {
        const local = yield* feed.current();
        if (local.view.length < approval.view.length) {
          yield* Effect.fromResult(requireLedgerContinuation(local.view, approval.view));
          // Acceptance already verified and retained these originals. Feed them
          // through the same verifier/store instead of downloading them again.
          for (const page of approval.pages) {
            const state = yield* feed.current();
            const start = state.bootstrap ? 0 : state.view.length;
            const end = page.startIndex + page.recordsHex.length;
            if (end <= start) continue;
            if (page.startIndex > start) return yield* fail('conflict');
            const records = page.recordsHex.slice(start - page.startIndex).map(fromHex);
            if (!records.length) continue;
            yield* acceptWithCompaction(
              {
                requestOffset: state.offset,
                nextOffset: page.position,
                records,
                upToDate: end === approval.view.length,
              },
              { head: hashRecordBytes(records.at(-1)!), length: end }
            );
          }
        }
        // Re-verified persisted state can satisfy an already installed approval offline.
        yield* current();
      } else if (approval.kind === 'retained') {
        const local = yield* feed.current();
        if (local.view.length < approval.view.length) {
          yield* advanceFeed(false);
        }
        yield* current();
      }
      return Context.make(LedgerSync, {
        current,
        refresh,
        ingest: (page, checkpoint) => acceptWithCompaction(page, checkpoint),
      }).pipe(
        Context.add(LedgerPinStore, pins),
        Context.add(LedgerFeedStore, store),
        Context.add(SubmissionJournal, submissions),
        Context.add(LedgerLog, {
          read: readLog,
          readFrom,
          appendCas: append,
        })
      );
    })
  );
