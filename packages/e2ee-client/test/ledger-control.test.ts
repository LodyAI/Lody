import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, Effect, Layer, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  sqliteLedgerFeedStore,
  sqliteLedgerPinStore,
  sqliteSubmissionJournal,
} from '@lody/e2ee-core/adapters/node-sqlite';
import {
  commitEpochKey,
  exportVerifiedState,
  hashRecordBytes,
  prepareLedgerCommand,
  prepareLedgerRecord,
  sealHistoryPacket,
  signLedgerRecord,
  verifyLedger,
} from '@lody/e2ee-core/protocol';
import { Bytes, LedgerSubmission, VerifiedLedger } from '@lody/e2ee-core';
import {
  LedgerFeedSource,
  LedgerFeedStore,
  LedgerPinStore,
  LedgerViewSource,
  LedgerViewSourceError,
  SubmissionJournal,
  LedgerLog,
  LedgerLogError,
  LedgerSync,
  WorkspaceScope,
} from '@lody/e2ee-core/services';
import { encodeCbor } from '../../e2ee-core/src/internal/foundation/cbor';
import { disposeEpochKey } from '../../e2ee-core/src/internal/foundation/epoch-key';
import { envelopeFixture } from '../../e2ee-core/test/keys/fixture';
import { personalLedgerControl } from '../src/ledger';
import {
  persistedRecoveryLedger,
  persistedRecoveryLedgerWithOffset,
} from '../src/recovery-restore';
import { captureHistoryPages } from '../src/admission';
import { capturePage } from '../src/runtime-input';
import { type PersonalPairingOffer } from '../src/pairing';

const hex = (a: Uint8Array) => Buffer.from(a).toString('hex');
const ok = Result.getOrThrow;

async function setupLedgerControlFixture(workspaceId: string) {
  const dir = await mkdtemp(join(tmpdir(), 'e2ee-ledger-control-'));
  const f = envelopeFixture();
  const rotatedKey = ok(Bytes.epochKey(new Uint8Array(32).fill(0x51)));
  const records: Uint8Array[] = f.records();
  const initialOffset = `opaque/${records.length}`;
  const offer: PersonalPairingOffer = {
    version: 1,
    workspaceId,
    genesisHash: hex(f.context.genesis.toBytes()),
    genesisRecordHex: hex(f.genesisRecord),
    endorser: hex(f.owner.raw),
    membershipId: '0a'.repeat(16),
    pairingSessionId: '11'.repeat(16),
  };
  const verified = { view: f.view() };
  const approval = {
    kind: 'checkpoint' as const,
    offer,
    origin: {
      kind: 'genesis' as const,
      record: new Uint8Array(f.genesisRecord),
      suffix: {
        records: records.slice(1).map((record) => new Uint8Array(record)),
        offset: initialOffset,
      },
    },
    view: verified.view,
  };
  const nextBody = ok(
    encodeCbor([
      verified.view.head.toBytes(),
      f.owner.deviceId.toBytes(),
      [
        7,
        1,
        ok(commitEpochKey(f.context.genesis, 1, rotatedKey)).toBytes(),
        ok(
          sealHistoryPacket({
            genesis: f.context.genesis,
            epoch: 1,
            currentKey: rotatedKey,
            previousKey: f.secret,
          })
        ),
      ],
    ])
  );
  const nextRecord = await Effect.runPromise(
    signLedgerRecord(ok(prepareLedgerRecord(verified.view, nextBody)), f.owner.ledgerSigner)
  );
  const ws = Layer.succeed(WorkspaceScope, { genesis: f.context.genesis });
  const stores = (suffix: string) =>
    Layer.mergeAll(
      ws,
      sqliteLedgerFeedStore({
        path: join(dir, `feed-${suffix}.sqlite`),
        mode: 'create-or-open',
      }).pipe(Layer.provide(ws)),
      sqliteLedgerPinStore({
        path: join(dir, `pins-${suffix}.sqlite`),
        mode: 'create-or-open',
      }).pipe(Layer.provide(ws)),
      sqliteSubmissionJournal({ path: join(dir, `journal-${suffix}.sqlite`) }).pipe(
        Layer.provide(ws)
      )
    );
  const cleanup = async () => {
    disposeEpochKey(rotatedKey);
    disposeEpochKey(f.secret);
    await rm(dir, { recursive: true, force: true });
  };
  return { f, records, initialOffset, verified, approval, nextRecord, stores, cleanup };
}

describe('personalLedgerControl suffix readFrom', () => {
  it('synthesizes incremental readFrom over LedgerFeedSource when LedgerLog omits readFrom and respects preferFeedSuffix', async () => {
    const fx = await setupLedgerControlFixture('workspace-A');
    try {
      let fullReads = 0;
      const afterOffsets: string[] = [];
      const feedSource = Layer.succeed(LedgerFeedSource, {
        readAfter: (offset) =>
          Effect.sync(() => {
            afterOffsets.push(offset);
            const start = Number(offset.split('/')[1] ?? '0');
            return {
              requestOffset: offset,
              nextOffset: `opaque/${fx.records.length}`,
              records: fx.records.slice(start),
              upToDate: true,
            };
          }),
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(
              personalLedgerControl({ approval: fx.approval }).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    fx.stores('1'),
                    feedSource,
                    Layer.succeed(LedgerLog, {
                      read: () =>
                        Effect.sync(() => {
                          fullReads++;
                          return {
                            records: fx.records.slice(),
                            checkpoint: {
                              head: hashRecordBytes(fx.records.at(-1)!),
                              length: fx.records.length,
                            },
                          };
                        }),
                      appendCas: () => Effect.fail(new LedgerLogError({})),
                    })
                  )
                )
              )
            );
            const log = Context.get(ctx, LedgerLog);
            const sync = Context.get(ctx, LedgerSync);
            expect(log.readFrom).toBeDefined();

            fx.records.push(fx.nextRecord);
            const suffix = yield* log.readFrom!(fx.f.context.genesis, fx.verified.view);
            expect(fullReads).toBe(0);
            expect(afterOffsets).toEqual([fx.initialOffset]);
            expect(suffix.records.map(hex)).toEqual([hex(fx.nextRecord)]);
            expect(suffix.checkpoint.length).toBe(fx.records.length);
            expect((yield* sync.current()).view.length).toBe(fx.records.length);
          })
        )
      );

      const allView = ok(
        verifyLedger({
          anchor: fx.f.context.genesis,
          records: fx.records,
          checkpoint: { head: hashRecordBytes(fx.records.at(-1)!), length: fx.records.length },
        })
      );
      for (const preferFeedSuffix of [false, true]) {
        let injectedCalls = 0;
        afterOffsets.length = 0;
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const ctx = yield* Layer.build(
                personalLedgerControl({ approval: fx.approval, preferFeedSuffix }).pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      fx.stores(preferFeedSuffix ? '3' : '2'),
                      feedSource,
                      Layer.succeed(LedgerLog, {
                        readFrom: (_anchor, base) =>
                          Effect.sync(() => {
                            injectedCalls++;
                            return {
                              records: fx.records.slice(base.length),
                              checkpoint: { head: allView.head, length: fx.records.length },
                            };
                          }),
                        read: () => Effect.fail(new LedgerLogError({})),
                        appendCas: () => Effect.fail(new LedgerLogError({})),
                      })
                    )
                  )
                )
              );
              const suffix = yield* Context.get(ctx, LedgerLog).readFrom!(
                fx.f.context.genesis,
                fx.verified.view
              );
              expect(suffix.records.map(hex)).toEqual([hex(fx.nextRecord)]);
              expect(injectedCalls).toBe(preferFeedSuffix ? 0 : 1);
              expect(afterOffsets).toEqual(preferFeedSuffix ? [fx.initialOffset] : []);
            })
          )
        );
      }
    } finally {
      await fx.cleanup();
    }
  });
});

describe('personalLedgerControl submission recovery', () => {
  it('after a restart, settles an uncertain append from the retained feed frame without a full log read', async () => {
    const fx = await setupLedgerControlFixture('workspace-B');
    try {
      let fullReads = 0;
      const feedSource = Layer.succeed(LedgerFeedSource, {
        readAfter: (offset) =>
          Effect.sync(() => {
            const start = Number(offset.split('/')[1] ?? '0');
            return {
              requestOffset: offset,
              nextOffset: `opaque/${fx.records.length}`,
              records: fx.records.slice(start),
              upToDate: true,
            };
          }),
      });
      const log = Layer.succeed(LedgerLog, {
        read: () =>
          Effect.suspend(() => {
            fullReads++;
            return Effect.fail(new LedgerLogError({}));
          }),
        appendCas: () => Effect.fail(new LedgerLogError({})),
      });
      const attempt = <A, E>(
        use: (submission: LedgerSubmission['Service']) => Effect.Effect<A, E>
      ) =>
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const ctx = yield* Layer.build(
                personalLedgerControl({ approval: fx.approval }).pipe(
                  Layer.provide(Layer.mergeAll(fx.stores('r'), feedSource, log))
                )
              );
              const sync = Context.get(ctx, LedgerSync);
              const ports = Layer.succeedContext(
                Context.pick(LedgerLog, LedgerPinStore, LedgerFeedStore, SubmissionJournal)(ctx)
              );
              const ws = Layer.succeed(WorkspaceScope, { genesis: fx.f.context.genesis });
              const verified = VerifiedLedger.layer.pipe(
                Layer.provide(ports),
                Layer.provide(ws),
                Layer.provide(
                  Layer.succeed(LedgerViewSource, {
                    current: () =>
                      sync.refresh().pipe(
                        Effect.map((state) => state.view),
                        Effect.mapError((cause) => new LedgerViewSourceError({ cause }))
                      ),
                  })
                )
              );
              const built = yield* Layer.build(
                LedgerSubmission.layer.pipe(
                  Layer.provideMerge(verified),
                  Layer.provide(ports),
                  Layer.provide(ws)
                )
              );
              return yield* use(Context.get(built, LedgerSubmission));
            })
          )
        );
      const uncertain = await attempt((submission) =>
        Effect.result(submission.submit(fx.nextRecord))
      );
      expect(Result.isFailure(uncertain)).toBe(true);
      // The append landed after all; only the restarted process learns of it.
      fx.records.push(fx.nextRecord);
      const settled = await attempt((submission) => submission.resume());
      expect(settled?.outcome).toBe('Committed');
      expect(fullReads).toBe(0);
    } finally {
      await fx.cleanup();
    }
  });

  it('captures a ledger longer than 256 pages and larger than 32 MiB', () => {
    const recordsHex = Array.from({ length: 129 }, () => 'aa'.repeat(1024));
    const pages = Array.from({ length: 257 }, (_, index) => ({
      workspaceId: 'ws-1',
      genesisHash: '11'.repeat(32),
      checkpoint: { length: 257 * 129, headHash: '22'.repeat(32) },
      startIndex: index * 129,
      recordsHex,
      position: `pos/${index}`,
      nextCursor: index === 256 ? null : `cursor/${index}`,
    }));
    const captured = captureHistoryPages(pages);
    expect(Result.isSuccess(captured) && captured.success.length).toBe(257);
  });

  it('accepts 129-record pages in captureHistoryPages and personalLedgerControl refresh', async () => {
    const pageOf = (count: number) => [
      {
        workspaceId: 'ws-1',
        genesisHash: '11'.repeat(32),
        checkpoint: { length: count, headHash: '22'.repeat(32) },
        startIndex: 0,
        recordsHex: Array.from({ length: count }, () => 'aa'),
        position: `pos/${count}`,
        nextCursor: null,
      },
    ];
    expect(Result.isSuccess(captureHistoryPages(pageOf(129)))).toBe(true);
    expect(Result.isFailure(captureHistoryPages(pageOf(130)))).toBe(true);
    expect(Result.isSuccess(capturePage(pageOf(129)[0]))).toBe(true);
    expect(Result.isFailure(capturePage(pageOf(130)[0]))).toBe(true);

    const fx = await setupLedgerControlFixture('workspace-129');
    try {
      const feedSource = Layer.succeed(LedgerFeedSource, {
        readAfter: (offset) =>
          Effect.succeed({
            requestOffset: offset,
            nextOffset: 'opaque/129',
            records: Array.from({ length: 129 }, () => fx.nextRecord),
            upToDate: true,
          }),
      });
      const log = Layer.succeed(LedgerLog, {
        read: () => Effect.fail(new LedgerLogError({})),
        appendCas: () => Effect.fail(new LedgerLogError({})),
      });
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(
              personalLedgerControl({ approval: fx.approval }).pipe(
                Layer.provide(Layer.mergeAll(fx.stores('129'), feedSource, log))
              )
            );
            return yield* Effect.result(Context.get(ctx, LedgerSync).refresh());
          })
        )
      );
      // 129 records must pass the page-count check (failing only on ledger chain verification, not read-too-large).
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect((result.failure as { code?: string })?.code).not.toBe('read-too-large');
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('5D-1: resumes paged catch-up from persisted pin after mid-catch-up interruption without re-reading earlier pages', async () => {
    const fx = await setupLedgerControlFixture('workspace-resume');
    try {
      const { LedgerFeedError } = await import('@lody/e2ee-core');
      fx.records.push(fx.nextRecord);
      const seenOffsets: string[] = [];
      let failOnce = true;
      const feedSource = Layer.succeed(LedgerFeedSource, {
        readAfter: (offset) =>
          Effect.suspend(() => {
            seenOffsets.push(offset);
            const start = Number(offset.split('/')[1] ?? '0');
            if (start === fx.records.length && failOnce) {
              failOnce = false;
              return Effect.fail(new LedgerFeedError({ code: 'native-unavailable' }));
            }
            const slice = fx.records.slice(start, start + 1);
            const nextPos = start + slice.length;
            return Effect.succeed({
              requestOffset: offset,
              nextOffset: `opaque/${nextPos}`,
              records: slice,
              upToDate: nextPos >= fx.records.length && !failOnce,
            });
          }),
      });
      const log = Layer.succeed(LedgerLog, {
        read: () => Effect.fail(new LedgerLogError({})),
        appendCas: () => Effect.fail(new LedgerLogError({})),
      });
      const stores = fx.stores('resume');
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(
              personalLedgerControl({ approval: fx.approval }).pipe(
                Layer.provide(Layer.mergeAll(stores, feedSource, log))
              )
            );
            const sync = Context.get(ctx, LedgerSync);
            // First refresh persists page 1 (nextRecord) then fails on the follow-up page.
            const first = yield* Effect.result(sync.refresh());
            expect(Result.isFailure(first)).toBe(true);
            // Second refresh resumes from the persisted pin offset without re-reading fx.initialOffset.
            const second = yield* sync.refresh();
            expect(second.view.length).toBe(fx.records.length);
            expect(seenOffsets).toEqual([
              fx.initialOffset,
              `opaque/${fx.records.length}`,
              `opaque/${fx.records.length}`,
            ]);
          })
        )
      );
    } finally {
      await fx.cleanup();
    }
  });

  it('5D-2: persistedRecoveryLedger persists progress across interruptions, sends cursor-only continuations, and verifies pre-anchor head', async () => {
    const fx = await setupLedgerControlFixture('workspace-rec-5d2');
    try {
      const allRecords = [...fx.records, fx.nextRecord];
      const finalHead = hex(hashRecordBytes(allRecords.at(-1)!).toBytes());
      const mem = new Map<string, Uint8Array>();
      const local = {
        read: (key: string) => Effect.sync(() => mem.get(key)?.slice() ?? null),
        compareAndSwap: (key: string, expected: Uint8Array | null, next: Uint8Array) =>
          Effect.sync(() => {
            const cur = mem.get(key) ?? null;
            const same =
              cur === null
                ? expected === null
                : expected !== null &&
                  cur.length === expected.length &&
                  cur.every((b, i) => b === expected[i]);
            if (!same) return 'Conflict' as const;
            mem.set(key, next.slice());
            return 'Committed' as const;
          }),
        list: (prefix: string) =>
          Effect.sync(() =>
            [...mem.entries()]
              .filter(([k]) => k.startsWith(prefix))
              .map(([key, value]) => ({ key, value: value.slice() }))
          ),
      };
      const queries: Array<{ fromIndex?: number; limit?: number; cursor?: string }> = [];
      let failAtIndex = 1;
      const readPage = (
        query: { readonly fromIndex: number; readonly limit: number } | { readonly cursor: string }
      ) =>
        Effect.suspend(() => {
          queries.push(query);
          const start = 'cursor' in query ? Number(query.cursor) : query.fromIndex;
          if (start === failAtIndex) {
            failAtIndex = -1;
            return Effect.fail(new Error('network_interrupted'));
          }
          const slice = allRecords.slice(start, start + 1);
          const end = start + slice.length;
          return Effect.succeed({
            startIndex: start,
            recordsHex: slice.map(hex),
            nextCursor: end < allRecords.length ? String(end) : null,
            checkpoint: { headHash: finalHead, length: allRecords.length },
          });
        });

      const expectedTip = { head: hashRecordBytes(allRecords[0]!), length: 1 };
      const runOnce = (tip = expectedTip) =>
        Effect.runPromise(
          Effect.result(
            persistedRecoveryLedger({
              workspaceId: 'workspace-rec-5d2',
              genesis: fx.f.context.genesis,
              local,
              expectedTip: tip,
              readPage,
            })()
          )
        );

      // First attempt persists index 0 then fails at index 1.
      const first = await runOnce();
      expect(Result.isFailure(first)).toBe(true);
      expect(mem.has('restore-ledger/workspace-rec-5d2/meta')).toBe(true);

      // Second attempt resumes from fromIndex: 1 (never re-reads index 0) and sends cursor-only continuations.
      const second = await runOnce();
      expect(Result.isSuccess(second)).toBe(true);
      if (Result.isSuccess(second)) {
        expect(second.success.length).toBe(allRecords.length);
      }
      expect(queries[0]).toEqual({ fromIndex: 0, limit: 129 });
      expect(queries[1]).toEqual({ cursor: '1' });
      expect(queries[2]).toEqual({ fromIndex: 1, limit: 129 });
      for (const q of queries.slice(3)) {
        expect('cursor' in q && !('checkpoint' in q)).toBe(true);
      }

      // Mismatched pre-anchor expectedTip must fail closed with authentication.
      const badTip = { head: hashRecordBytes(allRecords[1]!), length: 1 };
      const rejected = await runOnce(badTip);
      expect(Result.isFailure(rejected)).toBe(true);
    } finally {
      await fx.cleanup();
    }
  });

  it('5D P1-1: personalLedgerControl pins round checkpoint and rejects mid-round head shift or truncated terminal page', async () => {
    const fx = await setupLedgerControlFixture('workspace-p1-1');
    try {
      const all = [...fx.records, fx.nextRecord];
      const finalTip = { head: hashRecordBytes(all.at(-1)!), length: all.length };
      const shiftedTip = { head: hashRecordBytes(all[1]!), length: all.length };
      let step = 0;
      const runWithSource = (
        label: string,
        readAfter: (offset: string) => Effect.Effect<any, any>
      ) =>
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const ctx = yield* Layer.build(
                personalLedgerControl({ approval: fx.approval }).pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      fx.stores(label),
                      Layer.succeed(LedgerFeedSource, { readAfter }),
                      Layer.succeed(LedgerLog, {
                        read: () => Effect.fail(new LedgerLogError({})),
                        appendCas: () => Effect.fail(new LedgerLogError({})),
                      })
                    )
                  )
                )
              );
              return yield* Effect.result(Context.get(ctx, LedgerSync).refresh());
            })
          )
        );

      const shifted = await runWithSource('shifted', (offset) =>
        Effect.sync(() => {
          step++;
          if (step === 1) {
            return {
              requestOffset: offset,
              nextOffset: `p1:workspace-p1-1:${fx.records.length}:mid:0`,
              records: [],
              upToDate: false,
              startIndex: fx.records.length,
              checkpoint: finalTip,
            };
          }
          return {
            requestOffset: offset,
            nextOffset: `p1:workspace-p1-1:${all.length}:end:0`,
            records: [fx.nextRecord],
            upToDate: true,
            startIndex: fx.records.length,
            checkpoint: shiftedTip,
          };
        })
      );
      expect(Result.isFailure(shifted)).toBe(true);

      const truncated = await runWithSource('truncated', (offset) =>
        Effect.succeed({
          requestOffset: offset,
          nextOffset: `p1:workspace-p1-1:${fx.records.length}:short:0`,
          records: [],
          upToDate: true,
          startIndex: fx.records.length,
          checkpoint: finalTip,
        })
      );
      expect(Result.isFailure(truncated)).toBe(true);
    } finally {
      await fx.cleanup();
    }
  });

  it('5D P1-3: persistedRecoveryLedger preserves anti-rollback pin on chunk read failure and verifies tips before committing', async () => {
    const fx = await setupLedgerControlFixture('workspace-p1-3');
    try {
      const allRecords = [...fx.records, fx.nextRecord];
      const fullHead = hex(hashRecordBytes(allRecords.at(-1)!).toBytes());
      const shorterRecords = allRecords.slice(0, allRecords.length - 1);
      const shorterHead = hex(hashRecordBytes(shorterRecords.at(-1)!).toBytes());
      const mem = new Map<string, Uint8Array>();
      const local = {
        read: (key: string) => Effect.sync(() => mem.get(key)?.slice() ?? null),
        compareAndSwap: (key: string, expected: Uint8Array | null, next: Uint8Array) =>
          Effect.sync(() => {
            const cur = mem.get(key) ?? null;
            const same =
              cur === null
                ? expected === null
                : expected !== null &&
                  cur.length === expected.length &&
                  cur.every((b, i) => b === expected[i]);
            if (!same) return 'Conflict' as const;
            mem.set(key, next.slice());
            return 'Committed' as const;
          }),
        list: (prefix: string) =>
          Effect.sync(() =>
            [...mem.entries()]
              .filter(([k]) => k.startsWith(prefix))
              .map(([key, value]) => ({ key, value: value.slice() }))
          ),
        delete: (key: string) =>
          Effect.sync(() => {
            mem.delete(key);
          }),
      };

      const initial = await Effect.runPromise(
        Effect.result(
          persistedRecoveryLedger({
            workspaceId: 'workspace-p1-3',
            genesis: fx.f.context.genesis,
            local,
            readPage: (query) => {
              const start = 'cursor' in query ? Number(query.cursor) : query.fromIndex;
              const slice = allRecords.slice(start);
              return Effect.succeed({
                startIndex: start,
                recordsHex: slice.map(hex),
                nextCursor: null,
                checkpoint: { headHash: fullHead, length: allRecords.length },
              });
            },
          })()
        )
      );
      expect(Result.isSuccess(initial)).toBe(true);
      const savedMetaBefore = mem.get('restore-ledger/workspace-p1-3/meta')!.slice();

      for (const k of [...mem.keys()]) {
        if (k.includes('/c/')) mem.delete(k);
      }

      const rollback = await Effect.runPromise(
        Effect.result(
          persistedRecoveryLedger({
            workspaceId: 'workspace-p1-3',
            genesis: fx.f.context.genesis,
            local,
            readPage: (query) => {
              const start = 'cursor' in query ? Number(query.cursor) : query.fromIndex;
              const slice = shorterRecords.slice(start, start + 1);
              const end = start + slice.length;
              return Effect.succeed({
                startIndex: start,
                recordsHex: slice.map(hex),
                nextCursor: end < shorterRecords.length ? String(end) : null,
                checkpoint: { headHash: shorterHead, length: shorterRecords.length },
              });
            },
          })()
        )
      );
      expect(Result.isFailure(rollback)).toBe(true);
      expect(mem.get('restore-ledger/workspace-p1-3/meta')).toEqual(savedMetaBefore);

      const rebuilt = await Effect.runPromise(
        Effect.result(
          persistedRecoveryLedger({
            workspaceId: 'workspace-p1-3',
            genesis: fx.f.context.genesis,
            local,
            readPage: (query) => {
              const start = 'cursor' in query ? Number(query.cursor) : query.fromIndex;
              const slice = allRecords.slice(start, start + 1);
              const end = start + slice.length;
              return Effect.succeed({
                startIndex: start,
                recordsHex: slice.map(hex),
                nextCursor: end < allRecords.length ? String(end) : null,
                checkpoint: { headHash: fullHead, length: allRecords.length },
              });
            },
          })()
        )
      );
      expect(Result.isSuccess(rebuilt)).toBe(true);
    } finally {
      await fx.cleanup();
    }
  });

  it('5D P1-5: personalLedgerControl compacts via feed.rebase() when approaching feed byte budget and continues catch-up', async () => {
    const fx = await setupLedgerControlFixture('workspace-p1-5');
    try {
      const r1 = fx.nextRecord;
      const viewAfterR1 = Result.getOrThrow(
        verifyLedger({
          anchor: fx.f.context.genesis,
          records: [...fx.records, r1],
          checkpoint: { head: hashRecordBytes(r1), length: fx.records.length + 1 },
        })
      );
      const r2 = await Effect.runPromise(
        signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(viewAfterR1, fx.f.owner.deviceId, {
              _tag: 'RevokeDevice',
              target: fx.f.phone.deviceId,
            })
          ),
          fx.f.owner.ledgerSigner
        )
      );
      const tightBudget = { maxBytes: r1.length + 128, maxStateBytes: 1024 * 1024 };
      let pageIdx = 0;
      const pages = [
        {
          nextOffset: `p1:workspace-p1-5:${fx.records.length + 1}:p1:0`,
          records: [r1],
          upToDate: false,
          startIndex: fx.records.length,
        },
        {
          nextOffset: `p1:workspace-p1-5:${fx.records.length + 2}:p2:0`,
          records: [r2],
          upToDate: true,
          startIndex: fx.records.length + 1,
        },
      ];
      const finalTip = { head: hashRecordBytes(r2), length: fx.records.length + 2 };

      const state = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(
              personalLedgerControl({ approval: fx.approval, budget: tightBudget }).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    fx.stores('p1-5'),
                    Layer.succeed(LedgerFeedSource, {
                      readAfter: (offset) =>
                        Effect.sync(() => {
                          const p = pages[pageIdx++]!;
                          return {
                            requestOffset: offset,
                            nextOffset: p.nextOffset,
                            records: p.records,
                            upToDate: p.upToDate,
                            startIndex: p.startIndex,
                            checkpoint: finalTip,
                          };
                        }),
                    }),
                    Layer.succeed(LedgerLog, {
                      read: () => Effect.fail(new LedgerLogError({})),
                      appendCas: () => Effect.fail(new LedgerLogError({})),
                    })
                  )
                )
              )
            );
            return yield* Context.get(ctx, LedgerSync).refresh();
          })
        )
      );
      expect(state.view.length).toBe(fx.records.length + 2);
      expect(state.view.head.equals(hashRecordBytes(r2))).toBe(true);
    } finally {
      await fx.cleanup();
    }
  });

  it('5D P1-8: persistedRecoveryLedger allows idempotent chunk rewrites, reconciles meta CAS conflicts, and reclaims old chunks', async () => {
    const fx = await setupLedgerControlFixture('workspace-p1-8');
    try {
      const allRecords = [...fx.records, fx.nextRecord];
      const finalHead = hex(hashRecordBytes(allRecords.at(-1)!).toBytes());
      const mem = new Map<string, Uint8Array>();
      let failMetaOnceWithWinner = false;
      const deletedKeys: string[] = [];
      const local = {
        read: (key: string) => Effect.sync(() => mem.get(key)?.slice() ?? null),
        compareAndSwap: (key: string, expected: Uint8Array | null, next: Uint8Array) =>
          Effect.sync(() => {
            if (key.endsWith('/meta') && failMetaOnceWithWinner) {
              failMetaOnceWithWinner = false;
              // Simulate another tab committing the same page first (CAS conflict with valid continuation).
              mem.set(key, next.slice());
              return 'Conflict' as const;
            }
            const cur = mem.get(key) ?? null;
            const same =
              cur === null
                ? expected === null
                : expected !== null &&
                  cur.length === expected.length &&
                  cur.every((b, i) => b === expected[i]);
            if (!same) return 'Conflict' as const;
            mem.set(key, next.slice());
            return 'Committed' as const;
          }),
        list: (prefix: string) =>
          Effect.sync(() =>
            [...mem.entries()]
              .filter(([k]) => k.startsWith(prefix))
              .map(([key, value]) => ({ key, value: value.slice() }))
          ),
        delete: (key: string) =>
          Effect.sync(() => {
            deletedKeys.push(key);
            mem.delete(key);
          }),
      };

      // Pre-seed an identical half-written chunk for gen=1, length=1 (simulating crash before meta commit).
      const firstView = Result.getOrThrow(
        verifyLedger({
          anchor: fx.f.context.genesis,
          records: [allRecords[0]!],
          checkpoint: { head: hashRecordBytes(allRecords[0]!), length: 1 },
        })
      );
      const firstExport = Result.getOrThrow(exportVerifiedState(firstView));
      const halfChunkKey = `restore-ledger/workspace-p1-8/c/1/1/${hex(firstView.head.toBytes()).slice(0, 16)}/0`;
      mem.set(halfChunkKey, firstExport.bytes.slice());

      // Trigger a meta CAS conflict on the first commit as well.
      failMetaOnceWithWinner = true;

      const view = await Effect.runPromise(
        persistedRecoveryLedger({
          workspaceId: 'workspace-p1-8',
          genesis: fx.f.context.genesis,
          local,
          persistEveryPages: 1,
          readPage: (query) => {
            const start = 'cursor' in query ? Number(query.cursor) : query.fromIndex;
            const slice = allRecords.slice(start, start + 1);
            const end = start + slice.length;
            return Effect.succeed({
              startIndex: start,
              recordsHex: slice.map(hex),
              nextCursor: end < allRecords.length ? String(end) : null,
              checkpoint: { headHash: finalHead, length: allRecords.length },
            });
          },
        })()
      );
      expect(view.length).toBe(allRecords.length);
      // Old chunks must have been reclaimed after newer generations committed.
      expect(deletedKeys.length).toBeGreaterThan(0);
      const remainingChunks = [...mem.keys()].filter((k) => k.includes('/c/'));
      expect(remainingChunks.length).toBe(1);
    } finally {
      await fx.cleanup();
    }
  });

  it('5D P1-4, P1-6 & P1-7: persistedRecoveryLedger checks stateDigest, resets cursor on concurrent advance, and fails on storage error', async () => {
    const fx = await setupLedgerControlFixture('workspace-p1-467');
    try {
      const allRecords = [...fx.records, fx.nextRecord];
      const finalHead = hex(hashRecordBytes(allRecords.at(-1)!).toBytes());
      const mem = new Map<string, Uint8Array>();
      let failStorageWrite = false;
      let injectConcurrentAdvance = false;
      const local = {
        read: (key: string) => Effect.sync(() => mem.get(key)?.slice() ?? null),
        compareAndSwap: (key: string, expected: Uint8Array | null, next: Uint8Array) =>
          Effect.suspend(() => {
            if (failStorageWrite) return Effect.fail(new Error('disk_full'));
            if (key.endsWith('/meta') && injectConcurrentAdvance) {
              injectConcurrentAdvance = false;
              const aheadView = Result.getOrThrow(
                verifyLedger({
                  anchor: fx.f.context.genesis,
                  records: allRecords.slice(0, 2),
                  checkpoint: { head: hashRecordBytes(allRecords[1]!), length: 2 },
                })
              );
              const aheadExport = Result.getOrThrow(exportVerifiedState(aheadView));
              const aheadHead = hex(aheadView.head.toBytes());
              mem.set(
                `restore-ledger/workspace-p1-467/c/2/2/${aheadHead.slice(0, 16)}/0`,
                aheadExport.bytes.slice()
              );
              mem.set(
                key,
                new TextEncoder().encode(
                  JSON.stringify({
                    v: 1,
                    genesis: hex(fx.f.context.genesis.toBytes()),
                    gen: 2,
                    length: 2,
                    head: aheadHead,
                    stateDigest: hex(aheadExport.stateDigest.toBytes()),
                    chunkCount: 1,
                    totalBytes: aheadExport.bytes.byteLength,
                  })
                )
              );
              return Effect.succeed('Conflict' as const);
            }
            const cur = mem.get(key) ?? null;
            const same =
              cur === null
                ? expected === null
                : expected !== null &&
                  cur.length === expected.length &&
                  cur.every((b, i) => b === expected[i]);
            if (!same) return Effect.succeed('Conflict' as const);
            mem.set(key, next.slice());
            return Effect.succeed('Committed' as const);
          }),
        list: (prefix: string) =>
          Effect.sync(() =>
            [...mem.entries()]
              .filter(([k]) => k.startsWith(prefix))
              .map(([key, value]) => ({ key, value: value.slice() }))
          ),
        delete: (key: string) =>
          Effect.sync(() => {
            mem.delete(key);
          }),
      };

      const queries: Array<{ fromIndex?: number; limit?: number; cursor?: string }> = [];
      const readPage = (
        query: { readonly fromIndex: number; readonly limit: number } | { readonly cursor: string }
      ) =>
        Effect.sync(() => {
          queries.push(query);
          const start = 'cursor' in query ? Number(query.cursor) : query.fromIndex;
          const slice = allRecords.slice(start, start + 1);
          const end = start + slice.length;
          return {
            startIndex: start,
            recordsHex: slice.map(hex),
            nextCursor: end < allRecords.length ? String(end) : null,
            checkpoint: { headHash: finalHead, length: allRecords.length },
          };
        });

      failStorageWrite = true;
      const failedWrite = await Effect.runPromise(
        Effect.result(
          persistedRecoveryLedger({
            workspaceId: 'workspace-p1-467',
            genesis: fx.f.context.genesis,
            local,
            readPage,
          })()
        )
      );
      expect(Result.isFailure(failedWrite)).toBe(true);
      if (Result.isFailure(failedWrite)) {
        expect((failedWrite.failure as { code?: string }).code).toBe('storage');
      }
      failStorageWrite = false;

      queries.length = 0;
      injectConcurrentAdvance = true;
      const advanced = await Effect.runPromise(
        persistedRecoveryLedger({
          workspaceId: 'workspace-p1-467',
          genesis: fx.f.context.genesis,
          local,
          persistEveryPages: 1,
          readPage,
        })()
      );
      expect(advanced.length).toBe(allRecords.length);
      expect(queries[0]).toEqual({ fromIndex: 0, limit: 129 });
      expect(queries[1]).toEqual({ fromIndex: 2, limit: 129 });

      const metaKey = 'restore-ledger/workspace-p1-467/meta';
      const metaObj = JSON.parse(new TextDecoder().decode(mem.get(metaKey)!));
      metaObj.stateDigest = '00'.repeat(32);
      mem.set(metaKey, new TextEncoder().encode(JSON.stringify(metaObj)));
      queries.length = 0;
      const replayed = await Effect.runPromise(
        persistedRecoveryLedger({
          workspaceId: 'workspace-p1-467',
          genesis: fx.f.context.genesis,
          local,
          readPage,
        })()
      );
      expect(replayed.length).toBe(allRecords.length);
      expect(queries[0]).toEqual({ fromIndex: 0, limit: 129 });
    } finally {
      await fx.cleanup();
    }
  });

  it('5D P1-4: malformed odd-length or non-hex stateDigest keeps persisted (length, head) anti-rollback pin', async () => {
    const fx = await setupLedgerControlFixture('workspace-p1-4');
    try {
      const allRecords = [...fx.records, fx.nextRecord];
      const finalHead = hex(hashRecordBytes(allRecords.at(-1)!).toBytes());
      const shorterRecords = allRecords.slice(0, allRecords.length - 1);
      const shorterHead = hex(hashRecordBytes(shorterRecords.at(-1)!).toBytes());
      const mem = new Map<string, Uint8Array>();
      const local = {
        read: (key: string) => Effect.sync(() => mem.get(key)?.slice() ?? null),
        compareAndSwap: (key: string, expected: Uint8Array | null, next: Uint8Array) =>
          Effect.sync(() => {
            const cur = mem.get(key) ?? null;
            const same =
              cur === null
                ? expected === null
                : expected !== null &&
                  cur.length === expected.length &&
                  cur.every((b, i) => b === expected[i]);
            if (!same) return 'Conflict' as const;
            mem.set(key, next.slice());
            return 'Committed' as const;
          }),
        list: (prefix: string) =>
          Effect.sync(() =>
            [...mem.entries()]
              .filter(([k]) => k.startsWith(prefix))
              .map(([key, value]) => ({ key, value: value.slice() }))
          ),
        delete: (key: string) =>
          Effect.sync(() => {
            mem.delete(key);
          }),
      };

      const seeded = await Effect.runPromise(
        persistedRecoveryLedger({
          workspaceId: 'workspace-p1-4',
          genesis: fx.f.context.genesis,
          local,
          readPage: (query) => {
            const start = 'cursor' in query ? Number(query.cursor) : query.fromIndex;
            const slice = allRecords.slice(start);
            return Effect.succeed({
              startIndex: start,
              recordsHex: slice.map(hex),
              nextCursor: null,
              checkpoint: { headHash: finalHead, length: allRecords.length },
            });
          },
        })()
      );
      expect(seeded.length).toBe(allRecords.length);

      const metaKey = 'restore-ledger/workspace-p1-4/meta';
      for (const mutate of [
        (m: Record<string, unknown>) => {
          m.stateDigest = 'abc';
        },
        (m: Record<string, unknown>) => {
          m.stateDigest = 'zz'.repeat(32);
        },
        (m: Record<string, unknown>) => {
          m.stateDigest = null;
        },
        (m: Record<string, unknown>) => {
          m.stateDigest = 42;
          m.chunkCount = null;
        },
      ]) {
        const metaObj = JSON.parse(new TextDecoder().decode(mem.get(metaKey)!)) as Record<
          string,
          unknown
        >;
        mutate(metaObj);
        mem.set(metaKey, new TextEncoder().encode(JSON.stringify(metaObj)));

        const rollback = await Effect.runPromise(
          Effect.result(
            persistedRecoveryLedger({
              workspaceId: 'workspace-p1-4',
              genesis: fx.f.context.genesis,
              local,
              readPage: (query) => {
                const start = 'cursor' in query ? Number(query.cursor) : query.fromIndex;
                const slice = shorterRecords.slice(start);
                return Effect.succeed({
                  startIndex: start,
                  recordsHex: slice.map(hex),
                  nextCursor: null,
                  checkpoint: { headHash: shorterHead, length: shorterRecords.length },
                });
              },
            })()
          )
        );
        expect(Result.isFailure(rollback)).toBe(true);

        const queries: Array<{ fromIndex?: number; limit?: number; cursor?: string }> = [];
        const rebuilt = await Effect.runPromise(
          persistedRecoveryLedger({
            workspaceId: 'workspace-p1-4',
            genesis: fx.f.context.genesis,
            local,
            readPage: (query) => {
              queries.push(query);
              const start = 'cursor' in query ? Number(query.cursor) : query.fromIndex;
              const slice = allRecords.slice(start);
              return Effect.succeed({
                startIndex: start,
                recordsHex: slice.map(hex),
                nextCursor: null,
                checkpoint: { headHash: finalHead, length: allRecords.length },
              });
            },
          })()
        );
        expect(rebuilt.length).toBe(allRecords.length);
        expect(queries[0]).toEqual({ fromIndex: 0, limit: 129 });
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('5D P1-6: persistedRecoveryLedgerWithOffset keeps (view, offset) atomic when a shorter concurrent writer commits first', async () => {
    const fx = await setupLedgerControlFixture('workspace-p1-6');
    try {
      const allRecords = [...fx.records, fx.nextRecord];
      const finalHead = hex(hashRecordBytes(allRecords.at(-1)!).toBytes());
      const shorterRecords = allRecords.slice(0, 1);
      const shorterHead = hex(hashRecordBytes(shorterRecords[0]!).toBytes());
      const shorterView = Result.getOrThrow(
        verifyLedger({
          anchor: fx.f.context.genesis,
          records: shorterRecords,
          checkpoint: { head: hashRecordBytes(shorterRecords[0]!), length: 1 },
        })
      );
      const shorterExport = Result.getOrThrow(exportVerifiedState(shorterView));
      const mem = new Map<string, Uint8Array>();
      let injectShorterWriter = true;
      const local = {
        read: (key: string) => Effect.sync(() => mem.get(key)?.slice() ?? null),
        compareAndSwap: (key: string, expected: Uint8Array | null, next: Uint8Array) =>
          Effect.sync(() => {
            if (key.endsWith('/meta') && injectShorterWriter) {
              injectShorterWriter = false;
              mem.set('restore-ledger/workspace-p1-6/c/1/0', shorterExport.bytes);
              mem.set(
                key,
                new TextEncoder().encode(
                  JSON.stringify({
                    v: 1,
                    genesis: hex(fx.f.context.genesis.toBytes()),
                    gen: 1,
                    length: 1,
                    head: shorterHead,
                    stateDigest: hex(shorterExport.stateDigest.toBytes()),
                    chunkCount: 1,
                    totalBytes: shorterExport.bytes.byteLength,
                    offset: 'p1:workspace-p1-6:1:stale:0',
                  })
                )
              );
              return 'Conflict' as const;
            }
            const cur = mem.get(key) ?? null;
            const same =
              cur === null
                ? expected === null
                : expected !== null &&
                  cur.length === expected.length &&
                  cur.every((b, i) => b === expected[i]);
            if (!same) return 'Conflict' as const;
            mem.set(key, next.slice());
            return 'Committed' as const;
          }),
        list: (prefix: string) =>
          Effect.sync(() =>
            [...mem.entries()]
              .filter(([k]) => k.startsWith(prefix))
              .map(([key, value]) => ({ key, value: value.slice() }))
          ),
        delete: (key: string) =>
          Effect.sync(() => {
            mem.delete(key);
          }),
      };

      const result = await Effect.runPromise(
        persistedRecoveryLedgerWithOffset({
          workspaceId: 'workspace-p1-6',
          genesis: fx.f.context.genesis,
          local,
          readPage: (query) => {
            const start = 'cursor' in query ? Number(query.cursor) : query.fromIndex;
            const slice = allRecords.slice(start);
            return Effect.succeed({
              startIndex: start,
              recordsHex: slice.map(hex),
              nextCursor: null,
              checkpoint: { headHash: finalHead, length: allRecords.length },
              position: `p1:workspace-p1-6:${allRecords.length}:final:0`,
            });
          },
        })()
      );
      expect(result.view.length).toBe(allRecords.length);
      expect(result.offset).toBe(`p1:workspace-p1-6:${allRecords.length}:final:0`);
    } finally {
      await fx.cleanup();
    }
  });
});
