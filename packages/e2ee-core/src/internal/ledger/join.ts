import { Effect, Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import { LedgerJoinSource } from '../../services/ledger';
import type { LedgerLogError } from '../../services/errors';
import { LedgerError } from './errors';
import { decodeRecord, hashRecordBytes } from './records';
import { extendLedger, verifyLedger, type LedgerView } from './replay';
import { EMAIL_FIRST_USE_SNAPSHOT_BUDGET_BYTES, snapshotDownloadBudget } from './snapshot-archive';
import {
  resolveAdmissionAnchor,
  verifyCheckpointJoin,
  type JoinAnchor,
  type JoinAnchorState,
} from './checkpoint-join';
import type { LedgerFeedOrigin } from './ledger-feed';

/** The result of {@link joinFromAnchor}: a feed origin to keep and the view it verified. */
export interface LedgerJoin {
  /** Pass on every open as `LedgerFeed.layer({ origin })`; it is verified again each time. */
  readonly origin: Extract<LedgerFeedOrigin, { kind: 'genesis' | 'checkpoint' }>;
  /** The verified view: at the anchor, or at the admission record for an `admission` anchor. */
  readonly view: LedgerView;
  /** Mandatory suffix limit for unauthenticated first-use joins (128 records / 8 MiB). */
  readonly suffixBudget?: { readonly maxRecords: number; readonly maxBytes: number };
}

const FIRST_USE_SUFFIX_BUDGET = Object.freeze({
  maxRecords: 128,
  maxBytes: 8 * 1024 * 1024,
});
const fail = (code: LedgerError['code']) => Effect.fail(new LedgerError({ code }));
const latestCheckpoint = (length: number) => Math.floor((length - 1) / 129) * 129;

const readExact = Effect.fnUntraced(function* (fromIndex: number, count: number) {
  const source = yield* LedgerJoinSource;
  const records: Uint8Array[] = [];
  let nextOffset = '';
  while (records.length < count) {
    const page = yield* source.readRecords(
      fromIndex + records.length,
      Math.min(129, count - records.length)
    );
    if (page.records.length === 0) return yield* fail('wrong-parent');
    records.push(...page.records.map((record) => new Uint8Array(record)));
    nextOffset = page.nextOffset;
  }
  if (records.length !== count) return yield* fail('wrong-parent');
  return { records, nextOffset };
});

const genesisJoin = Effect.fnUntraced(function* (
  genesis: Bytes.GenesisHash,
  suffixBudget?: { readonly maxRecords: number; readonly maxBytes: number }
) {
  const { records, nextOffset } = yield* readExact(0, 1);
  const record = records[0]!;
  const view = yield* Effect.fromResult(
    verifyLedger({
      anchor: genesis,
      records: [record],
      checkpoint: { head: hashRecordBytes(record), length: 1 },
    })
  );
  void nextOffset;
  return {
    origin: {
      kind: 'genesis' as const,
      record,
      ...(suffixBudget ? { suffixBudget } : {}),
    },
    view,
    ...(suffixBudget ? { suffixBudget } : {}),
  };
});

const checkpointJoin = Effect.fnUntraced(function* (input: {
  readonly genesis: Bytes.GenesisHash;
  readonly position: number;
  readonly checkpointHash?: Bytes.RecordHash | undefined;
  readonly anchorState?: JoinAnchorState | undefined;
  readonly budget: number;
  readonly suffixBudget?: { readonly maxRecords: number; readonly maxBytes: number };
}) {
  const { records, nextOffset } = yield* readExact(input.position, 1);
  const checkpointRecord = records[0]!;
  const body = (yield* Effect.fromResult(decodeRecord(checkpointRecord))).body;
  if (
    body.type !== 'ordinary' ||
    body.operation.type !== 'checkpoint' ||
    body.operation.parentPosition !== input.position - 1
  )
    return yield* fail('checkpoint-mismatch');
  if (input.checkpointHash && !hashRecordBytes(checkpointRecord).equals(input.checkpointHash))
    return yield* fail('checkpoint-mismatch');
  if (
    input.anchorState &&
    (input.anchorState.position !== input.position - 1 ||
      !input.anchorState.head.equals(body.previousHash) ||
      !input.anchorState.stateDigest.equals(body.operation.stateDigest))
  )
    return yield* fail('checkpoint-mismatch');
  const snapshot = yield* (yield* LedgerJoinSource).readSnapshot(
    body.operation.stateDigest,
    input.budget
  );
  const join = {
    genesis: input.genesis,
    position: input.position,
    checkpointRecord,
    checkpointHash: input.checkpointHash,
    anchorState: input.anchorState,
    snapshot,
    budget: input.budget,
  };
  const view = yield* Effect.fromResult(verifyCheckpointJoin(join));
  return {
    origin: {
      kind: 'checkpoint' as const,
      checkpoint: {
        join,
        offset: nextOffset,
        ...(input.suffixBudget ? { suffixBudget: input.suffixBudget } : {}),
      },
    },
    view,
    ...(input.suffixBudget ? { suffixBudget: input.suffixBudget } : {}),
  };
});

/**
 * Joins a workspace from an anchor its entry path authenticated (specs/e2ee/snapshot-join.md):
 *
 * - `genesis`: the genesis record, checked against the genesis hash.
 * - `checkpoint`: the checkpoint record at the pinned position and hash, and its snapshot under
 *   `B = (p + 1) * 4,096 B`.
 * - `admission`: records from the nearest checkpoint through the admission record, located by
 *   the untrusted `admissionPositionHint` and authenticated backward from the MAC-bound hash;
 *   the view is extended to the admission record, which the caller then checks admits it.
 * - `first-use`: the server's latest checkpoint and snapshot under the 32 MiB first-use budget,
 *   pinned by its own digest only. Its suffix belongs to a feed with at most 128 records / 8 MiB.
 *
 * The returned origin starts the device's `LedgerFeed`; catch-up then pages from its offset.
 */
export const joinFromAnchor = Effect.fn('@lody/e2ee-core/LedgerJoin.joinFromAnchor')(function* (
  anchor: JoinAnchor,
  options: { readonly admissionPositionHint?: number } = {}
): Effect.fn.Return<LedgerJoin, LedgerError | LedgerLogError, LedgerJoinSource> {
  const genesis = yield* Effect.fromResult(
    Result.mapError(
      Bytes.genesisHash(anchor.genesis.toBytes()),
      (error) => new LedgerError({ code: error.code })
    )
  );
  switch (anchor.kind) {
    case 'genesis':
      return (yield* genesisJoin(genesis)) satisfies LedgerJoin;
    case 'checkpoint': {
      if (anchor.position === 0) {
        const expected = anchor.checkpointHash.toBytes();
        const actual = genesis.toBytes();
        if (expected.length !== actual.length || expected.some((b, i) => b !== actual[i]))
          return yield* fail('checkpoint-mismatch');
        return (yield* genesisJoin(genesis)) satisfies LedgerJoin;
      }
      const budget = yield* Effect.fromResult(snapshotDownloadBudget(anchor.position));
      return (yield* checkpointJoin({
        genesis,
        position: anchor.position,
        checkpointHash: anchor.checkpointHash,
        budget,
      })) satisfies LedgerJoin;
    }
    case 'first-use': {
      const source = yield* LedgerJoinSource;
      const { tip } = yield* source.readRecords(0, 1);
      if (!Number.isSafeInteger(tip.length) || tip.length < 1) return yield* fail('wrong-parent');
      const position = latestCheckpoint(tip.length);
      if (position === 0)
        return (yield* genesisJoin(genesis, FIRST_USE_SUFFIX_BUDGET)) satisfies LedgerJoin;
      return (yield* checkpointJoin({
        genesis,
        position,
        budget: EMAIL_FIRST_USE_SNAPSHOT_BUDGET_BYTES,
        suffixBudget: FIRST_USE_SUFFIX_BUDGET,
      })) satisfies LedgerJoin;
    }
    case 'admission': {
      const hint = options.admissionPositionHint;
      if (hint === undefined || !Number.isSafeInteger(hint) || hint < 1)
        return yield* fail('canonical');
      const start = latestCheckpoint(hint);
      const { records, nextOffset } = yield* readExact(start, hint - start + 1);
      const resolved = yield* Effect.fromResult(
        resolveAdmissionAnchor({ admissionRecordHash: anchor.admissionRecordHash, start, records })
      );
      const joined =
        start === 0
          ? yield* genesisJoin(genesis)
          : yield* checkpointJoin({
              genesis,
              position: start,
              checkpointHash: resolved.checkpointHash,
              budget: yield* Effect.fromResult(snapshotDownloadBudget(start)),
            });
      const view = yield* Effect.fromResult(
        extendLedger(joined.view, resolved.suffix, {
          head: anchor.admissionRecordHash,
          length: hint + 1,
        })
      );
      const origin: LedgerJoin['origin'] =
        resolved.suffix.length > 0
          ? joined.origin.kind === 'checkpoint'
            ? {
                kind: 'checkpoint',
                checkpoint: {
                  ...joined.origin.checkpoint,
                  suffix: { records: resolved.suffix, offset: nextOffset },
                },
              }
            : {
                kind: 'genesis',
                record: joined.origin.record,
                suffix: { records: resolved.suffix, offset: nextOffset },
                ...(joined.origin.suffixBudget ? { suffixBudget: joined.origin.suffixBudget } : {}),
              }
          : joined.origin;
      return { origin, view } satisfies LedgerJoin;
    }
  }
});

/**
 * Rebuilds a checkpoint-join feed origin from this device's retained join anchor
 * (`joinAnchorOf`) after a local storage format change, instead of replaying from genesis:
 * the checkpoint at `anchor.position + 1` must follow exactly the retained head and carry the
 * retained digest, and its snapshot is fetched under `B = (p + 1) * 4,096 B`.
 */
export const rejoinFromAnchor = Effect.fn('@lody/e2ee-core/LedgerJoin.rejoinFromAnchor')(function* (
  genesis: Bytes.GenesisHash,
  anchor: JoinAnchorState
) {
  const position = anchor.position + 1;
  const budget = yield* Effect.fromResult(snapshotDownloadBudget(position));
  return (yield* checkpointJoin({
    genesis,
    position,
    anchorState: anchor,
    budget,
  })) satisfies LedgerJoin;
});
