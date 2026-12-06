import { Chunk, Context, Effect, Layer, Result } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { LedgerFeed, VerifiedLedger } from '../../src/index';
import {
  LedgerFeedSource,
  LedgerFeedStore,
  LedgerJoinSource,
  LedgerLogError,
  LedgerPinStore,
  LedgerViewSource,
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
  decodeSnapshotV7,
  encodeRetainedStateV7,
  encodeSnapshotV7,
  type RetainedStateV7,
} from '../../src/internal/ledger/state-v7';
import { exportVerifiedState, internalViewState } from '../../src/internal/ledger/replay';
import { encodeRetainedState } from '../../src/internal/ledger/snapshot-codec';
import { hashRecordBytes } from '../../src/internal/ledger/records';
import Database from 'better-sqlite3';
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
      expect(joined.origin.kind === 'genesis' && joined.origin.suffix?.records.length).toBe(
        admitBob
      );
      expect(joined.origin.kind === 'genesis' && joined.origin.suffix?.offset).toBe(
        `at-${admitBob + 1}`
      );
      // Opening LedgerFeed with the returned admission origin uses its verified suffix with zero reads.
      const dir = mkdtempSync(joinPath(tmpdir(), 'lody-admission-origin-'));
      try {
        const scopeLayer = Layer.succeed(WorkspaceScope, { genesis });
        const stores = Layer.mergeAll(
          scopeLayer,
          sqliteLedgerFeedStore({ path: joinPath(dir, 'feed.sqlite'), mode: 'create' }).pipe(
            Layer.provide(scopeLayer)
          ),
          sqliteLedgerPinStore({ path: joinPath(dir, 'pin.sqlite'), mode: 'create' }).pipe(
            Layer.provide(scopeLayer)
          )
        );
        const feedSource = Layer.succeed(LedgerFeedSource, {
          readAfter: () => Effect.die('unexpected read'),
        });
        const state = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const ctx = yield* Layer.build(
                LedgerFeed.layer({
                  origin: joined.origin,
                  expected: { head: joined.view.head, length: joined.view.length },
                  budget: { maxRecords: 1000, maxBytes: 8_000_000 },
                }).pipe(Layer.provide(stores), Layer.provide(feedSource))
              );
              return yield* Context.get(ctx, LedgerFeed).current();
            })
          )
        );
        expect(state.view.length).toBe(admitBob + 1);
        expect(state.offset).toBe(`at-${admitBob + 1}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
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

    it('rejects an over-budget retained origin before restoring and rebuilds a corrupted checkpoint suffix from the checkpoint anchor', async () => {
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
      const exported = Result.getOrThrow(exportVerifiedState(atCheckpoint.view));
      const dir = mkdtempSync(joinPath(tmpdir(), 'lody-corrupt-suffix-'));
      try {
        const scopeLayer = Layer.succeed(WorkspaceScope, { genesis });
        const feedPath = joinPath(dir, 'feed.sqlite');
        const pinPath = joinPath(dir, 'pin.sqlite');
        const stores = (mode: 'create' | 'open') =>
          Layer.mergeAll(
            scopeLayer,
            sqliteLedgerFeedStore({ path: feedPath, mode }).pipe(Layer.provide(scopeLayer)),
            sqliteLedgerPinStore({ path: pinPath, mode }).pipe(Layer.provide(scopeLayer))
          );
        const tooBig = await Effect.runPromise(
          Effect.result(
            Effect.scoped(
              Layer.build(
                LedgerFeed.layer({
                  origin: { kind: 'retained', state: exported, offset: 'at-130' },
                  expected: { head: atCheckpoint.view.head, length: atCheckpoint.view.length },
                  budget: { maxRecords: 1000, maxBytes: 100 },
                }).pipe(
                  Layer.provide(stores('create')),
                  Layer.provide(
                    Layer.succeed(LedgerFeedSource, {
                      readAfter: () => Effect.die('unexpected read'),
                    })
                  )
                )
              )
            )
          )
        );
        expect(code(tooBig)).toBe('read-too-large');
        expect(code(exportVerifiedState(atCheckpoint.view, 100))).toBe('oversize');
        let copiedHashes = 0;
        const baseState = internalViewState(atCheckpoint.view)!;
        const sentinelHash = {
          toBytes: () => {
            copiedHashes++;
            return new Uint8Array(32);
          },
        } as unknown as Bytes.RecordHash;
        const longState = {
          ...baseState,
          hashes: Chunk.fromIterable(Array.from({ length: 100_000 }, () => sentinelHash)),
        };
        expect(code(encodeRetainedState(longState, 100))).toBe('oversize');
        expect(copiedHashes).toBe(0);
        expect(
          code(encodeSnapshotV7(Result.getOrThrow(decodeSnapshotV7(snapshot)).tables, 100))
        ).toBe('oversize');
        const tightGenesisSuffix = await Effect.runPromise(
          Effect.result(
            Effect.scoped(
              Layer.build(
                LedgerFeed.layer({
                  origin: {
                    kind: 'genesis',
                    record: records[0]!,
                    suffix: { records: [records[1]!], offset: 'after-1' },
                  },
                  expected: { head: hashRecordBytes(records[1]!), length: 2 },
                  budget: {
                    maxRecords: 100,
                    maxBytes: records[0]!.length + records[1]!.length - 1,
                  },
                }).pipe(
                  Layer.provide(stores('open')),
                  Layer.provide(
                    Layer.succeed(LedgerFeedSource, {
                      readAfter: () => Effect.die('unexpected read'),
                    })
                  )
                )
              )
            )
          )
        );
        expect(code(tightGenesisSuffix)).toBe('read-too-large');

        await Effect.runPromise(
          Effect.scoped(
            Layer.build(
              LedgerFeed.layer({
                origin: atCheckpoint.origin,
                expected: { head: atCheckpoint.view.head, length: atCheckpoint.view.length },
                budget: { maxRecords: 1000, maxBytes: 8_000_000 },
              }).pipe(
                Layer.provide(stores('open')),
                Layer.provide(
                  Layer.succeed(LedgerFeedSource, {
                    readAfter: () => Effect.die('unexpected read'),
                  })
                )
              )
            )
          )
        );
        const db = new Database(feedPath);
        db.prepare('UPDATE feed_meta SET origin=?, count=131, bytes=? WHERE id=1').run(
          exported.bytes,
          exported.bytes.length + 3
        );
        db.prepare('INSERT INTO feed_records(position, record) VALUES(131, ?)').run(
          new Uint8Array([1, 2, 3])
        );
        db.close();

        const requestedOffsets: string[] = [];
        const rebuildOutcome = await Effect.runPromise(
          Effect.result(
            Effect.scoped(
              Layer.build(
                LedgerFeed.layer({
                  origin: atCheckpoint.origin,
                  expected: { head: atCheckpoint.view.head, length: 131 },
                  budget: { maxRecords: 1000, maxBytes: 8_000_000 },
                }).pipe(
                  Layer.provide(stores('open')),
                  Layer.provide(
                    Layer.succeed(LedgerFeedSource, {
                      readAfter: (offset) => {
                        requestedOffsets.push(offset);
                        return Effect.fail({
                          _tag: 'LedgerFeedError',
                          code: 'native-unavailable',
                        } as never);
                      },
                    })
                  )
                )
              )
            )
          )
        );
        expect(Result.isFailure(rebuildOutcome)).toBe(true);
        expect(requestedOffsets).toEqual(['at-130']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('persists and reopens a > 64 MiB snapshot origin across restart in SQLite', async () => {
      const decoded = Result.getOrThrow(decodeSnapshotV7(snapshot, { budget }));
      const largePosition = 2_098_000;
      const filler = new Uint8Array(32).fill(7);
      const hashes: Uint8Array[] = new Array(largePosition + 1);
      hashes[0] = genesis.toBytes();
      for (let i = 1; i < largePosition; i++) hashes[i] = filler;
      hashes[largePosition] = decoded.tables.head;
      const retained: RetainedStateV7 = {
        tables: { ...decoded.tables, position: largePosition },
        source: { kind: 'full-history' },
        hashesOffset: 0,
        hashes,
        epochPublications: [],
      };
      const largeBytes = Result.getOrThrow(encodeRetainedStateV7(retained));
      expect(largeBytes.byteLength).toBeGreaterThan(MAX_RETAINED_STATE_BYTES);
      const largeHead = Result.getOrThrow(Bytes.recordHash(decoded.tables.head));
      const largeLength = largePosition + 1;
      const largeBudget = largeBytes.byteLength + 1024 * 1024;
      const largeStateDigest = Result.getOrThrow(
        Bytes.recordHash(
          Result.getOrThrow(decodeSnapshotV7(Result.getOrThrow(encodeSnapshotV7(retained.tables))))
            .stateDigest
        )
      );
      const dir = mkdtempSync(joinPath(tmpdir(), 'lody-large-snapshot-'));
      try {
        const scopeLayer = Layer.succeed(WorkspaceScope, { genesis });
        const feedPath = joinPath(dir, 'feed.sqlite');
        const pinPath = joinPath(dir, 'pin.sqlite');
        const openFeed = (mode: 'create' | 'open') =>
          Effect.runPromise(
            Effect.scoped(
              Effect.gen(function* () {
                const stores = Layer.mergeAll(
                  scopeLayer,
                  sqliteLedgerFeedStore({ path: feedPath, mode }).pipe(Layer.provide(scopeLayer)),
                  sqliteLedgerPinStore({ path: pinPath, mode }).pipe(Layer.provide(scopeLayer))
                );
                const ctx = yield* Layer.build(
                  LedgerFeed.layer({
                    origin: {
                      kind: 'retained',
                      state: {
                        bytes: largeBytes,
                        genesis,
                        head: largeHead,
                        length: largeLength,
                        stateDigest: largeStateDigest,
                      },
                      offset: 'after-large',
                    },
                    expected: { head: largeHead, length: largeLength },
                    budget: { maxRecords: 1000, maxBytes: largeBudget },
                  }).pipe(
                    Layer.provide(stores),
                    Layer.provide(
                      Layer.succeed(LedgerFeedSource, {
                        readAfter: () => Effect.die('unexpected read'),
                      })
                    )
                  )
                );
                const current = yield* Context.get(ctx, LedgerFeed).current();
                return {
                  length: current.view.length,
                  head: current.view.head,
                  offset: current.offset,
                };
              })
            )
          );
        const first = await openFeed('create');
        expect(first.length).toBe(largeLength);
        expect(first.head.equals(largeHead)).toBe(true);
        const reopened = await openFeed('open');
        expect(reopened.length).toBe(largeLength);
        expect(reopened.head.equals(largeHead)).toBe(true);
        expect(reopened.offset).toBe('after-large');

        const overByteBudget = await Effect.runPromise(
          Effect.result(
            Effect.scoped(
              Effect.gen(function* () {
                const ctx = yield* Layer.build(
                  sqliteLedgerFeedStore({ path: feedPath, mode: 'open' }).pipe(
                    Layer.provide(scopeLayer)
                  )
                );
                const store = Context.get(ctx, LedgerFeedStore);
                const tail = yield* store.tail();
                expect(tail?.count).toBe(largeLength);
                expect(tail?.bytes).toBe(largeBytes.byteLength);
                return yield* store.load(1000, 1024);
              })
            )
          )
        );
        expect(Result.isFailure(overByteBudget) && overByteBudget.failure.reason).toBe('capacity');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);

    it('clears a durable upgradeRequired halt when an upgraded client completes an endorsed checkpoint join past the halt position', async () => {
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
      expect(atCheckpoint.view.verification).toBe('endorsed-snapshot');
      expect(atCheckpoint.view.historyStart).toBe(128);
      const dir = mkdtempSync(joinPath(tmpdir(), 'lody-halt-clear-checkpoint-'));
      try {
        const scopeLayer = Layer.succeed(WorkspaceScope, { genesis });
        const pinLayer = sqliteLedgerPinStore({
          path: joinPath(dir, 'pin.sqlite'),
          mode: 'create',
        }).pipe(Layer.provide(scopeLayer));
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const ctx = yield* Layer.build(
                VerifiedLedger.layer.pipe(
                  Layer.provideMerge(scopeLayer),
                  Layer.provideMerge(pinLayer),
                  Layer.provide(
                    Layer.succeed(LedgerViewSource, {
                      current: () => Effect.succeed(atCheckpoint.view),
                    })
                  )
                )
              );
              const pins = Context.get(ctx, LedgerPinStore);
              const verified = Context.get(ctx, VerifiedLedger);
              const olderHalt = {
                position: 50,
                head: Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0x55))),
              };
              yield* pins.upgradeRequired.record(olderHalt);
              expect(yield* verified.upgradeRequired()).toBe(50);

              const current = yield* verified.current();
              expect(current.length).toBe(130);
              expect(yield* verified.upgradeRequired()).toBeNull();

              const futureHalt = {
                position: 129,
                head: Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0x77))),
              };
              yield* pins.upgradeRequired.record(futureHalt);
              const blocked = yield* Effect.result(verified.current());
              expect(Result.isFailure(blocked) && blocked.failure.reason).toBe('upgrade-required');
              expect(yield* verified.upgradeRequired()).toBe(129);
            })
          )
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
