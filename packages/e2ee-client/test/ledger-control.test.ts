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
  hashRecordBytes,
  prepareLedgerRecord,
  sealHistoryPacket,
  signLedgerRecord,
  signLedgerSnapshot,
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
import { persistedRecoveryLedger } from '../src/recovery-restore';
import { captureHistoryPages } from '../src/admission';
import { capturePage } from '../src/runtime-input';
import { verifyPersonalApproval, type PersonalPairingOffer } from '../src/pairing';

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
  const invitation = {
    workspaceId: offer.workspaceId,
    ...(await Effect.runPromise(signLedgerSnapshot({ signer: f.owner.signer, ledger: f.ledger }))),
    offset: initialOffset,
  };
  const verified = ok(verifyPersonalApproval(offer, invitation));
  const approval = {
    kind: 'snapshot' as const,
    offer,
    invitation,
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
});
