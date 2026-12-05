import { Context, Effect, Layer, Result } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { LedgerFeed } from '../../src/index';
import {
  LedgerFeedSource,
  LedgerJoinSource,
  LedgerLogError,
  WorkspaceScope,
} from '../../src/services';
import { joinFromAnchor, rejoinFromAnchor } from '../../src/internal/ledger/join';
import { sqliteLedgerFeedStore, sqliteLedgerPinStore } from '../../src/adapters/node-sqlite';
import { describe, expect, it } from 'vitest';
import * as Bytes from '../../src/internal/foundation/bytes';
import {
  decodeRetainedCbor,
  encodeRetainedCbor,
  MAX_RETAINED_STATE_BYTES,
} from '../../src/internal/foundation/cbor';
import {
  authenticateBackwardChain,
  joinAnchorOf,
  resolveAdmissionAnchor,
  verifyCheckpointJoin,
} from '../../src/internal/ledger/checkpoint-join';
import { ledgerStateDigest, verifyLedger, extendLedger } from '../../src/internal/ledger/replay';
import vector from '../ledger-v2-vector.json';

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const code = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result) ? (result.failure as { readonly code?: string }).code : 'ok';
const records = vector.records.map(fromHex);
const hashOf = (position: number) =>
  Result.getOrThrow(Bytes.recordHash(fromHex(vector.recordHashes[position]!)));
const genesis = Result.getOrThrow(Bytes.genesisHash(fromHex(vector.genesis.recordHash)));
const full = Result.getOrThrow(
  verifyLedger({ anchor: genesis, records, checkpoint: { head: hashOf(129), length: 130 } })
);
const snapshot = fromHex(vector.snapshotV7.snapshotHex);
const budget = 130 * 4096;
const join = (overrides: Partial<Parameters<typeof verifyCheckpointJoin>[0]> = {}) =>
  verifyCheckpointJoin({
    genesis,
    position: 129,
    checkpointRecord: records[129]!,
    checkpointHash: hashOf(129),
    snapshot,
    budget,
    ...overrides,
  });

describe('checkpoint join (formats-v1 §4.7, §7–§8)', () => {
  it('joins at the checkpoint with the same head, length and state as full replay', () => {
    const view = Result.getOrThrow(join());
    expect(view.length).toBe(130);
    expect(view.historyStart).toBe(128);
    expect(view.head.equals(hashOf(129))).toBe(true);
    expect(toHex(Result.getOrThrow(ledgerStateDigest(view)).toBytes())).toBe(
      toHex(Result.getOrThrow(ledgerStateDigest(full)).toBytes())
    );
    expect(view.inspectState().devices.size).toBe(full.inspectState().devices.size);
  });

  it('refuses a wrong anchor hash, snapshot, position or budget', () => {
    expect(code(join({ checkpointHash: hashOf(128) }))).toBe('checkpoint-mismatch');
    const tampered = new Uint8Array(snapshot);
    tampered[tampered.length - 1]! ^= 1;
    expect(code(join({ snapshot: tampered }))).not.toBe('ok');
    expect(code(join({ position: 258 }))).toBe('checkpoint-mismatch');
    expect(code(join({ position: 128 }))).toBe('canonical');
    expect(code(join({ budget: snapshot.length - 1 }))).toBe('oversize');
    expect(code(join({ checkpointRecord: records[128]! }))).toBe('checkpoint-mismatch');
  });

  it('accepts an unpinned first-use checkpoint only on its own digest', () => {
    expect(code(join({ checkpointHash: undefined }))).toBe('ok');
  });

  it('retains pre-anchor history authenticated backward from the checkpoint', () => {
    const view = Result.getOrThrow(join({ preAnchor: records.slice(100, 129) }));
    expect(view.historyStart).toBe(100);
    expect(code(join({ preAnchor: records.slice(100, 128) }))).toBe('checkpoint-mismatch');
    const swapped = records.slice(100, 129);
    [swapped[3], swapped[4]] = [swapped[4]!, swapped[3]!];
    expect(code(join({ preAnchor: swapped }))).toBe('wrong-parent');
  });

  it('authenticates a chain backward and rejects a gap', () => {
    expect(
      Result.getOrThrow(authenticateBackwardChain(records.slice(5, 10), hashOf(9))).map((hash) =>
        toHex(hash.toBytes())
      )
    ).toEqual(vector.recordHashes.slice(5, 10));
    expect(code(authenticateBackwardChain([records[5]!, records[7]!], hashOf(7)))).toBe(
      'wrong-parent'
    );
  });

  it('resolves an account-pairing admission back to its checkpoint anchor', () => {
    const admitBob = vector.keyedPositions.admitBob;
    const resolved = Result.getOrThrow(
      resolveAdmissionAnchor({
        admissionRecordHash: hashOf(admitBob),
        start: 0,
        records: records.slice(0, admitBob + 1),
      })
    );
    expect(resolved.position).toBe(0);
    expect(toHex(resolved.checkpointHash.toBytes())).toBe(toHex(genesis.toBytes()));
    const genesisView = Result.getOrThrow(
      verifyLedger({
        anchor: genesis,
        records: [resolved.checkpointRecord],
        checkpoint: { head: hashOf(0), length: 1 },
      })
    );
    const admitted = Result.getOrThrow(
      extendLedger(genesisView, resolved.suffix, { head: hashOf(admitBob), length: admitBob + 1 })
    );
    expect(admitted.head.equals(hashOf(admitBob))).toBe(true);
    expect(
      code(
        resolveAdmissionAnchor({
          admissionRecordHash: hashOf(admitBob),
          start: 0,
          records: records.slice(0, admitBob),
        })
      )
    ).toBe('checkpoint-mismatch');
    expect(
      code(
        resolveAdmissionAnchor({
          admissionRecordHash: hashOf(admitBob),
          start: 129,
          records: records.slice(0, admitBob + 1),
        })
      )
    ).toBe('canonical');
  });

  it('keeps the join anchor and rejoins from it after a local format change', () => {
    const view = Result.getOrThrow(join());
    expect(Result.getOrThrow(joinAnchorOf(full))).toBe(null);
    const anchor = Result.getOrThrow(joinAnchorOf(view))!;
    expect(anchor.position).toBe(128);
    expect(anchor.head.equals(hashOf(128))).toBe(true);
    expect(toHex(anchor.stateDigest.toBytes())).toBe(vector.snapshotV7.stateDigest);
    const rejoined = Result.getOrThrow(join({ checkpointHash: undefined, anchorState: anchor }));
    expect(rejoined.head.equals(hashOf(129))).toBe(true);
    expect(
      code(join({ checkpointHash: undefined, anchorState: { ...anchor, head: hashOf(127) } }))
    ).toBe('checkpoint-mismatch');
  });

  it('opens and reopens a LedgerFeed from the checkpoint origin and refuses a wrong anchor', async () => {
    const directory = mkdtempSync(joinPath(tmpdir(), 'checkpoint-feed-'));
    const stores = Layer.mergeAll(
      sqliteLedgerFeedStore({ path: joinPath(directory, 'feed.sqlite'), mode: 'create-or-open' }),
      sqliteLedgerPinStore({ path: joinPath(directory, 'pin.sqlite'), mode: 'create-or-open' })
    ).pipe(Layer.provideMerge(Layer.succeed(WorkspaceScope, { genesis })));
    const source = Layer.succeed(LedgerFeedSource, {
      readAfter: (offset: string) =>
        Effect.succeed({ requestOffset: offset, nextOffset: offset, records: [], upToDate: true }),
    });
    const open = (checkpointHash: Bytes.RecordHash) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(
              LedgerFeed.layer({
                origin: {
                  kind: 'checkpoint',
                  checkpoint: {
                    join: {
                      genesis,
                      position: 129,
                      checkpointRecord: records[129]!,
                      checkpointHash,
                      snapshot,
                      budget,
                    },
                    offset: 'after-129',
                  },
                },
                expected: { head: hashOf(129), length: 130 },
                budget: { maxRecords: 1000, maxBytes: 8_000_000 },
              }).pipe(Layer.provide(stores), Layer.provide(source))
            );
            const state = yield* Context.get(ctx, LedgerFeed).current();
            return {
              head: state.view.head,
              length: state.view.length,
              offset: state.offset,
              anchor: Result.getOrThrow(joinAnchorOf(state.view)),
            };
          })
        )
      );
    try {
      const first = await open(hashOf(129));
      expect(first.length).toBe(130);
      expect(first.offset).toBe('after-129');
      expect(first.anchor?.position).toBe(128);
      const again = await open(hashOf(129));
      expect(again.head.equals(first.head)).toBe(true);
      await expect(open(hashOf(127))).rejects.toMatchObject({ _tag: 'LedgerFeedError' });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  describe('joinFromAnchor', () => {
    const budgets: number[] = [];
    const sourceLayer = Layer.succeed(LedgerJoinSource, {
      readRecords: (fromIndex: number, limit: number) =>
        Effect.succeed({
          records: records.slice(fromIndex, fromIndex + limit),
          tip: { head: hashOf(129), length: 130 },
          nextOffset: `at-${Math.min(fromIndex + limit, 130)}`,
        }),
      readSnapshot: (stateDigest: Bytes.StateDigest, budget: number) => {
        budgets.push(budget);
        return toHex(stateDigest.toBytes()) === vector.snapshotV7.stateDigest
          ? Effect.succeed(new Uint8Array(snapshot))
          : Effect.fail(new LedgerLogError({}));
      },
    });
    const run = <A, E>(effect: Effect.Effect<A, E, LedgerJoinSource>) =>
      Effect.runPromise(Effect.result(effect.pipe(Effect.provide(sourceLayer))));

    it('joins from each anchor kind with the right budget and origin', async () => {
      budgets.length = 0;
      const atGenesis = Result.getOrThrow(await run(joinFromAnchor({ kind: 'genesis', genesis })));
      expect(atGenesis.view.length).toBe(1);
      expect(atGenesis.origin.kind).toBe('genesis');
      const atCheckpoint = Result.getOrThrow(
        await run(
          joinFromAnchor({
            kind: 'checkpoint',
            genesis,
            position: 129,
            checkpointHash: hashOf(129),
          })
        )
      );
      expect(atCheckpoint.view.length).toBe(130);
      expect(
        atCheckpoint.origin.kind === 'checkpoint' && atCheckpoint.origin.checkpoint.offset
      ).toBe('at-130');
      const firstUse = Result.getOrThrow(await run(joinFromAnchor({ kind: 'first-use', genesis })));
      expect(firstUse.view.head.equals(hashOf(129))).toBe(true);
      expect(budgets).toEqual([130 * 4096, 32 * 1024 * 1024]);
      const anchor = Result.getOrThrow(joinAnchorOf(atCheckpoint.view))!;
      const rejoined = Result.getOrThrow(await run(rejoinFromAnchor(genesis, anchor)));
      expect(rejoined.view.head.equals(hashOf(129))).toBe(true);
    });

    it('walks an account-pairing admission back to its anchor and checks the hint', async () => {
      const admitBob = vector.keyedPositions.admitBob;
      const joined = Result.getOrThrow(
        await run(
          joinFromAnchor(
            { kind: 'admission', genesis, admissionRecordHash: hashOf(admitBob) },
            { admissionPositionHint: admitBob }
          )
        )
      );
      expect(joined.view.length).toBe(admitBob + 1);
      expect(joined.view.head.equals(hashOf(admitBob))).toBe(true);
      const wrongHint = await run(
        joinFromAnchor(
          { kind: 'admission', genesis, admissionRecordHash: hashOf(admitBob) },
          { admissionPositionHint: admitBob + 1 }
        )
      );
      expect(code(wrongHint)).toBe('checkpoint-mismatch');
    });

    it('refuses a checkpoint whose record does not match the pinned hash before fetching its snapshot', async () => {
      budgets.length = 0;
      const result = await run(
        joinFromAnchor({ kind: 'checkpoint', genesis, position: 129, checkpointHash: hashOf(1) })
      );
      expect(code(result)).toBe('checkpoint-mismatch');
      expect(budgets).toEqual([]);
    });

    it('rejoinFromAnchor verifies anchorState head and stateDigest before fetching the snapshot', async () => {
      const atCheckpoint = Result.getOrThrow(
        await run(
          joinFromAnchor({
            kind: 'checkpoint',
            genesis,
            position: 129,
            checkpointHash: hashOf(129),
          })
        )
      );
      const anchor = Result.getOrThrow(joinAnchorOf(atCheckpoint.view))!;
      budgets.length = 0;
      const wrongHead = await run(rejoinFromAnchor(genesis, { ...anchor, head: hashOf(1) }));
      expect(code(wrongHead)).toBe('checkpoint-mismatch');
      expect(budgets).toEqual([]);
      const wrongDigest = await run(
        rejoinFromAnchor(genesis, {
          ...anchor,
          stateDigest: Result.getOrThrow(Bytes.stateDigest(new Uint8Array(32).fill(0xaa))),
        })
      );
      expect(code(wrongDigest)).toBe('checkpoint-mismatch');
      expect(budgets).toEqual([]);
    });

    it('rebuilds from the checkpoint anchor offset instead of genesis (-1) when expected head is newer', async () => {
      const rejoined = Result.getOrThrow(
        await run(
          joinFromAnchor({
            kind: 'checkpoint',
            genesis,
            position: 129,
            checkpointHash: hashOf(129),
          })
        )
      );
      const directory = mkdtempSync(joinPath(tmpdir(), 'lody-checkpoint-rebuild-'));
      const requestedOffsets: string[] = [];
      try {
        const scopeLayer = Layer.succeed(WorkspaceScope, { genesis });
        const stores = Layer.mergeAll(
          scopeLayer,
          sqliteLedgerFeedStore({ path: joinPath(directory, 'feed.sqlite'), mode: 'create' }).pipe(
            Layer.provide(scopeLayer)
          ),
          sqliteLedgerPinStore({ path: joinPath(directory, 'pin.sqlite'), mode: 'create' }).pipe(
            Layer.provide(scopeLayer)
          )
        );
        const feedSource = Layer.succeed(LedgerFeedSource, {
          readAfter: (offset) => {
            requestedOffsets.push(offset);
            return Effect.fail({ _tag: 'LedgerFeedError', code: 'native-unavailable' } as never);
          },
        });
        const outcome = await Effect.runPromise(
          Effect.result(
            Effect.scoped(
              Layer.build(
                LedgerFeed.layer({
                  origin: rejoined.origin,
                  expected: { head: hashOf(129), length: 132 },
                  budget: { maxRecords: 1000, maxBytes: 8_000_000 },
                }).pipe(Layer.provide(stores), Layer.provide(feedSource))
              )
            )
          )
        );
        expect(Result.isFailure(outcome)).toBe(true);
        expect(requestedOffsets).toEqual(['at-130']);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('carries the 128-record / 8 MiB first-use suffix budget into LedgerFeed and rejects oversize suffixes before verifying', async () => {
      const firstUse = Result.getOrThrow(await run(joinFromAnchor({ kind: 'first-use', genesis })));
      expect(firstUse.suffixBudget).toEqual({ maxRecords: 128, maxBytes: 8 * 1024 * 1024 });
      const directory = mkdtempSync(joinPath(tmpdir(), 'lody-first-use-suffix-'));
      try {
        const scopeLayer = Layer.succeed(WorkspaceScope, { genesis });
        const stores = Layer.mergeAll(
          scopeLayer,
          sqliteLedgerFeedStore({ path: joinPath(directory, 'feed.sqlite'), mode: 'create' }).pipe(
            Layer.provide(scopeLayer)
          ),
          sqliteLedgerPinStore({ path: joinPath(directory, 'pin.sqlite'), mode: 'create' }).pipe(
            Layer.provide(scopeLayer)
          )
        );
        const feedSource = Layer.succeed(LedgerFeedSource, {
          readAfter: () => Effect.die('unexpected read'),
        });
        const accepted = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const ctx = yield* Layer.build(
                LedgerFeed.layer({
                  origin: firstUse.origin,
                  expected: { head: firstUse.view.head, length: firstUse.view.length },
                  budget: { maxRecords: 16384, maxBytes: 32 * 1024 * 1024 },
                }).pipe(Layer.provide(stores), Layer.provide(feedSource))
              );
              const feed = Context.get(ctx, LedgerFeed);
              return yield* Effect.result(
                feed.accept(
                  {
                    requestOffset: 'at-130',
                    nextOffset: 'at-259',
                    records: Array.from({ length: 129 }, () => new Uint8Array([1, 2, 3])),
                    upToDate: true,
                  },
                  { head: hashOf(129), length: 259 }
                )
              );
            })
          )
        );
        expect(code(accepted)).toBe('read-too-large');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('allows retained-state CBOR encoding and decoding above 64 MiB under an explicit budget', () => {
      const over64MiB = new Uint8Array(MAX_RETAINED_STATE_BYTES + 1);
      expect(Result.isFailure(encodeRetainedCbor([over64MiB]))).toBe(true);
      const largeBudget = MAX_RETAINED_STATE_BYTES + 1024;
      const encoded = Result.getOrThrow(encodeRetainedCbor([over64MiB], largeBudget));
      expect(Result.isFailure(decodeRetainedCbor(encoded))).toBe(true);
      const decoded = Result.getOrThrow(decodeRetainedCbor(encoded, encoded.byteLength));
      expect(Array.isArray(decoded) && (decoded[0] as Uint8Array).byteLength).toBe(
        MAX_RETAINED_STATE_BYTES + 1
      );
    });
  });
});
