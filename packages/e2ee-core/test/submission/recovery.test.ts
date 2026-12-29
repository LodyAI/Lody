import { runNativeChild } from '../native-child';
import { mkdtempSync, rmSync, openSync, closeSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { Deferred, Effect, Fiber, Result, Scope, Exit, Tracer, Context, Layer } from 'effect';
import { SubmissionJournal, LedgerLog, LedgerLogError } from '@lody/e2ee-core/services';
import {
  Bytes,
  LedgerFeed,
  VerifiedLedger,
  LedgerSubmission,
  makeWorkspaceRecovery,
  memoryRecoveryEpochKeys,
} from '@lody/e2ee-core';
import { createRecoveryVault } from '../../src/internal/recovery/vault';
import { canonical, parseCanonical } from '../../src/internal/recovery/crypto';
import { prepareDeviceAdmission, prepareLedgerCommand } from '../../src/internal/ledger/admission';
import { prepareLedgerRecord, signLedgerRecord } from '../../src/internal/ledger/signing';
import { type CheckpointJoinInput } from '@lody/e2ee-core/protocol';
import { buildSnapshotArchive } from '@lody/e2ee-core/host';
import {
  decodeRecord,
  extendLedger,
  verifyLedger,
  restoreVerifiedState,
  type LedgerView,
} from '../../src/internal/ledger';
import {
  WorkspaceScope,
  LedgerViewSource,
  LedgerViewSourceError,
  LedgerFeedStore,
} from '../../src/services';
import { sqliteLedgerFeedStore, sqliteLedgerPinStore } from '../../src/adapters/node-sqlite';
import {
  declaration,
  submissionLayer,
  submitRecord,
  resumeSubmission,
  acknowledgeSubmission,
} from './fixture';
import { sqliteSubmissionJournal } from '@lody/e2ee-core/adapters/node-sqlite';
import { openSqliteStore } from '@lody/e2ee-core/internal';
import {
  anchor,
  checkpoint,
  filled,
  genesis,
  host,
  keys,
  owner,
  rotate,
  signed,
  selfAdmission,
  selfAdmissionEvidence,
  xwingPk,
} from './fixture';
import { hashRecordBytes } from '../../src/internal/ledger';
import { admitDeviceOperation } from '../ledger-devices';
import { recoverySubmitOriginal } from '../../src/internal/workspace/index';
import { isCheckpointRecord } from '../../src/internal/submission/checkpoint';
const fixture = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'p09-'));
  const journal = path.join(dir, 'journal.sqlite');
  const remote = host(path.join(dir, 'host.sqlite'));
  return {
    dir,
    journal,
    remote,
    close: () => {
      remote.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
};
const errorCode = <A, E>(r: Result.Result<A, E>) =>
  Result.isFailure(r)
    ? ((r.failure as { reason?: string; code?: string }).reason ??
      (r.failure as { code?: string }).code)
    : 'success';
const using = <A, E, R>(
  f: ReturnType<typeof fixture>,
  effect: Effect.Effect<A, E, R>,
  remote = f.remote.service
) =>
  effect.pipe(
    Effect.provideService(LedgerLog, remote),
    Effect.provide(sqliteSubmissionJournal({ path: f.journal }))
  );

describe('durable submission', () => {
  it.each(['exact', 'later', 'resigned'] as const)(
    'decides a subscription-advanced append by its exact bytes: %s',
    async (mode) => {
      const f = fixture();
      try {
        const original = rotate();
        let records: Uint8Array[] = [genesis, declaration];
        let local = Result.getOrThrow(
          verifyLedger({ anchor, records, checkpoint: checkpoint(records) })
        );
        const resigned = await Effect.runPromise(
          signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerRecord(local, Result.getOrThrow(decodeRecord(original)).bodyBytes)
            ),
            owner.hedgedLedgerSigner(new Uint8Array(32).fill(7))
          )
        );
        expect(Buffer.from(resigned).equals(Buffer.from(original))).toBe(false);
        const later = mode === 'later';
        const remote = LedgerLog.of({
          read: () => Effect.fail(new LedgerLogError({})),
          readFrom: (_anchor, base) =>
            Effect.sync(() => ({
              records: records.slice(base.length),
              checkpoint: checkpoint(records),
            })),
          appendCas: () =>
            Effect.sync(() => {
              records = later
                ? [
                    genesis,
                    declaration,
                    original,
                    signed([hashRecordBytes(original).toBytes(), owner.pk, [9, [1]]]),
                  ]
                : [genesis, declaration, mode === 'resigned' ? resigned : original];
              local = Result.getOrThrow(
                verifyLedger({ anchor, records, checkpoint: checkpoint(records) })
              );
            }),
        });
        await Effect.runPromise(
          Effect.scoped(
            using(
              f,
              Effect.gen(function* () {
                const submission = yield* LedgerSubmission;
                const result = yield* submission.submit(original);
                expect(result.outcome).toBe(mode === 'resigned' ? 'Conflict' : 'Committed');
                yield* submission.acknowledge(result);
                expect((yield* submission.pending()).record).toBeNull();
              }).pipe(Effect.provide(submissionLayer(anchor))),
              remote
            ).pipe(
              Effect.provideService(VerifiedLedger, {
                current: () => Effect.sync(() => local),
                ensureCurrent: () => Effect.void,
                upgradeRequired: () => Effect.succeed(null),
              })
            )
          )
        );
      } finally {
        f.close();
      }
    }
  );

  it.each([
    'committed',
    'conflict',
    'tampered',
    'rollback',
    'rate-limited',
    'rate-limited-tag12',
    'fallback',
  ] as const)('verifies suffix submission at the owned prefix: %s', async (mode) => {
    const f = fixture();
    try {
      const prefix =
        mode === 'rate-limited-tag12'
          ? [genesis, declaration, selfAdmission()]
          : [genesis, declaration];
      const base = Result.getOrThrow(
        verifyLedger({ anchor, records: prefix, checkpoint: checkpoint(prefix) })
      );
      const original =
        mode === 'rate-limited'
          ? selfAdmission()
          : mode === 'rate-limited-tag12'
            ? signed([
                base.head.toBytes(),
                owner.pk,
                [12, keys(2).pk, 1, filled(21), filled(30, 72)],
              ])
            : rotate();
      const evidence = mode === 'rate-limited' ? selfAdmissionEvidence() : null;
      const competing = rotate(undefined, 22);
      let records = prefix;
      let fullReads = 0,
        suffixReads = 0;
      const remote = LedgerLog.of({
        read: () =>
          Effect.sync(() => {
            fullReads++;
            return { records, checkpoint: checkpoint(records) };
          }),
        readFrom: (_anchor, prefix) =>
          Effect.sync(() => {
            suffixReads++;
            expect(prefix.head.equals(base.head)).toBe(true);
            return { records: records.slice(prefix.length), checkpoint: checkpoint(records) };
          }),
        appendCas: () =>
          Effect.suspend(() => {
            if (mode === 'rate-limited' || mode === 'rate-limited-tag12')
              return Effect.fail(
                new LedgerLogError({ reason: 'self-service-rate-limited', retryAt: 100 })
              );
            records = [genesis, declaration, mode === 'conflict' ? competing : original];
            if (mode === 'tampered') {
              records = records.map((r) => r.slice());
              records[2]![records[2]!.length - 1] ^= 1;
            }
            return Effect.void;
          }),
      });
      const ahead = Result.getOrThrow(
        verifyLedger({
          anchor,
          records: [genesis, declaration, competing],
          checkpoint: checkpoint([genesis, declaration, competing]),
        })
      );
      const result = await Effect.runPromise(
        Effect.scoped(
          using(
            f,
            Effect.gen(function* () {
              if (mode === 'rollback') {
                const journal = yield* SubmissionJournal;
                yield* journal.prepare(anchor, original, evidence);
                yield* journal.observe(
                  anchor,
                  original,
                  null,
                  checkpoint([genesis, declaration, competing])
                );
              }
              const submission = yield* LedgerSubmission;
              const result = yield* Effect.result(submission.submit(original, evidence));
              const pending = yield* submission.pending();
              if (mode.startsWith('rate-limited')) expect(pending.record).toBeNull();
              else expect(pending.record).toEqual(original);
              return result;
            }).pipe(Effect.provide(submissionLayer(anchor))),
            remote
          ).pipe(
            Effect.provideService(VerifiedLedger, {
              current: () => Effect.succeed(mode === 'fallback' ? ahead : base),
              ensureCurrent: () => Effect.void,
              upgradeRequired: () => Effect.succeed(null),
            })
          )
        )
      );
      if (mode === 'committed' || mode === 'fallback' || mode === 'conflict') {
        expect(Result.isSuccess(result)).toBe(true);
        if (Result.isSuccess(result))
          expect(result.success.outcome).toBe(mode === 'conflict' ? 'Conflict' : 'Committed');
      } else {
        expect(Result.isFailure(result)).toBe(true);
        if (mode === 'rollback') expect(errorCode(result)).toBe('rollback');
        if (mode === 'tampered') expect(errorCode(result)).toBe('bad-signature');
        if (mode.startsWith('rate-limited'))
          expect(errorCode(result)).toBe('self-service-rate-limited');
      }
      expect(fullReads).toBe(mode === 'fallback' ? 2 : 0);
      expect(suffixReads).toBe(
        mode === 'fallback' ? 0 : mode === 'rollback' || mode.startsWith('rate-limited') ? 1 : 2
      );
    } finally {
      f.remote.db.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it.each(['displaced', 'registration', 'recoverable'] as const)(
    'recovers legacy setup at %s after history retention',
    async (stage) => {
      const f = fixture();
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const ok = Result.getOrThrow;
              const rows = new Map<string, Uint8Array>();
              const entries = new Map<
                string,
                { entryId: string; revision: number; body: Uint8Array }
              >();
              let index: { entryId: string; revision: number; body: Uint8Array } | null = null;
              const local = {
                read: (key: string) => Effect.sync(() => rows.get(key) ?? null),
                compareAndSwap: (key: string, expected: Uint8Array | null, next: Uint8Array) =>
                  Effect.sync(() => {
                    expect(rows.get(key) ?? null).toEqual(expected);
                    rows.set(key, next.slice());
                    return 'Committed' as const;
                  }),
                list: (prefix: string) =>
                  Effect.sync(() =>
                    [...rows]
                      .filter(([key]) => key.startsWith(prefix))
                      .map(([key, value]) => ({ key, value }))
                  ),
              };
              const { vault } = yield* createRecoveryVault({
                locator: 'synthetic',
                local,
                store: {
                  putImmutable: (_id, entry) =>
                    Effect.sync(() => {
                      entries.set(entry.entryId, entry);
                    }),
                  readEntry: (_id, key) => Effect.sync(() => entries.get(key) ?? null),
                  readIndex: () => Effect.sync(() => index),
                  compareAndSwapIndex: (_id, _expected, next) =>
                    Effect.sync(() => {
                      index = next;
                      return 'Committed' as const;
                    }),
                  deleteUnreferenced: () => Effect.void,
                },
              });
              const signer = {
                publicKey: ok(Bytes.signingPublicKey(owner.raw)),
                sign: (bytes: Uint8Array) => Effect.succeed(ok(Bytes.signature(owner.sign(bytes)))),
              };
              const installed = memoryRecoveryEpochKeys();
              yield* Effect.addFinalizer(() => Effect.sync(() => installed.dispose()));
              let conflict = true;
              let compactView: LedgerView | undefined;
              let cachedView: LedgerView | undefined;
              const input = {
                vault,
                local,
                genesis: anchor,
                membershipId: ok(Bytes.membershipId(filled(10, 16))),
                personalSigner: owner.ledgerSigner,
                installed,
                ledger: () =>
                  Effect.sync(() => {
                    if (compactView) return compactView;
                    const records = f.remote.read();
                    const tip = checkpoint(records);
                    if (
                      cachedView &&
                      records.length >= cachedView.length &&
                      hashRecordBytes(records[cachedView.length - 1]!).equals(cachedView.head)
                    ) {
                      cachedView =
                        records.length === cachedView.length
                          ? cachedView
                          : ok(extendLedger(cachedView, records.slice(cachedView.length), tip));
                      return cachedView;
                    }
                    cachedView = ok(verifyLedger({ anchor, records, checkpoint: tip }));
                    return cachedView;
                  }),
                trust: {
                  source: 'synthetic',
                  genesisRecord: genesis,
                  head: Buffer.from(hashRecordBytes(genesis).toBytes()).toString('hex'),
                  length: 1,
                },
                fetchCurrentEnvelope: () => Effect.succeed({ pending: true as const }),
                submitOriginal: (
                  record: Uint8Array,
                  _registration: unknown,
                  evidence: Uint8Array | null
                ) =>
                  conflict
                    ? Effect.succeed({ outcome: 'Conflict' as const, record })
                    : using(
                        f,
                        Effect.gen(function* () {
                          const result = yield* submitRecord(anchor, record, evidence);
                          yield* acknowledgeSubmission(anchor, result);
                          return result;
                        })
                      ),
              };
              f.remote.append(
                yield* signLedgerRecord(
                  ok(
                    prepareLedgerCommand(yield* input.ledger(), owner.deviceId, {
                      _tag: 'DeclareCapabilities',
                      capabilities: [1, 2],
                    })
                  ),
                  owner.ledgerSigner
                )
              );
              const workflow = yield* makeWorkspaceRecovery(input);
              expect((yield* workflow.setup()).outcome).toBe('Conflict');
              const [key, raw] = [...rows].find(([key]) => key.includes('/workspace/'))!;
              const legacy = parseCanonical(raw) as Record<string, unknown>;
              const original = legacy.record as Uint8Array;
              delete legacy.recordPosition;
              rows.set(key, canonical(legacy));
              if (stage !== 'displaced') f.remote.append(original);
              const view = yield* input.ledger();
              const peer = keys(2);
              const { command } = yield* prepareDeviceAdmission({
                genesis: anchor,
                membershipId: input.membershipId,
                kind: 'personal',
                signer: peer.ledgerSigner,
              });
              f.remote.append(
                yield* signLedgerRecord(
                  ok(prepareLedgerCommand(view, owner.deviceId, command)),
                  owner.ledgerSigner
                )
              );
              if (stage !== 'displaced') {
                // The original admission landed, but its early hashes are no longer
                // retained. Exercise both the unfinished and already-finished journal.
                legacy.stage = stage;
                rows.set(key, canonical(legacy));
                let snapOrigin!: {
                  view: LedgerView;
                  join: CheckpointJoinInput;
                };
                const insertRecord = f.remote.db.prepare('INSERT INTO records VALUES(?, ?)');
                let curView = yield* input.ledger();
                const pushRecord = (record: Uint8Array) => {
                  const pos = curView.length;
                  curView = ok(
                    extendLedger(curView, [record], {
                      head: hashRecordBytes(record),
                      length: pos + 1,
                    })
                  );
                  insertRecord.run(pos, record);
                };
                while (f.remote.read().length < 129) {
                  pushRecord(
                    yield* signLedgerRecord(
                      ok(
                        prepareLedgerCommand(curView, owner.deviceId, {
                          _tag: 'DeclareCapabilities',
                          capabilities: [1, 2],
                        })
                      ),
                      owner.ledgerSigner
                    )
                  );
                }
                {
                  const archive = ok(buildSnapshotArchive(curView));
                  const checkpointRecord = yield* signLedgerRecord(
                    ok(prepareLedgerCommand(curView, owner.deviceId, { _tag: 'Checkpoint' })),
                    owner.ledgerSigner
                  );
                  pushRecord(checkpointRecord);
                  snapOrigin = {
                    view: curView,
                    join: {
                      genesis: anchor,
                      position: 129,
                      checkpointRecord,
                      checkpointHash: hashRecordBytes(checkpointRecord),
                      snapshot: archive.snapshotBytes,
                      budget: 130 * 4096,
                    },
                  };
                }
                for (let n = 0; n < 34; n++) {
                  const device = keys(n + 3);
                  const { command: admission } = yield* prepareDeviceAdmission({
                    genesis: anchor,
                    membershipId: input.membershipId,
                    kind: 'personal',
                    signer: device.ledgerSigner,
                  });
                  for (const command of n === 33
                    ? [admission]
                    : [admission, { _tag: 'RevokeDevice', target: device.deviceId } as const]) {
                    pushRecord(
                      yield* signLedgerRecord(
                        ok(prepareLedgerCommand(curView, owner.deviceId, command)),
                        owner.ledgerSigner
                      )
                    );
                  }
                }
                const stores = Layer.mergeAll(
                  sqliteLedgerFeedStore({
                    path: path.join(f.dir, 'feed.sqlite'),
                    mode: 'create-or-open',
                  }),
                  sqliteLedgerPinStore({
                    path: path.join(f.dir, 'pin.sqlite'),
                    mode: 'create-or-open',
                  })
                ).pipe(Layer.provideMerge(Layer.succeed(WorkspaceScope, { genesis: anchor })));
                const context = yield* Layer.build(
                  LedgerFeed.layer({
                    origin: {
                      kind: 'checkpoint',
                      checkpoint: {
                        join: snapOrigin.join,
                        offset: 'retained:snap',
                      },
                    },
                    expected: { head: snapOrigin.view.head, length: snapOrigin.view.length },
                    budget: { maxRecords: 1000, maxBytes: 1_000_000 },
                  }).pipe(Layer.provide(stores))
                );
                const feed = Context.get(context, LedgerFeed);
                yield* feed.accept(
                  {
                    requestOffset: 'retained:snap',
                    nextOffset: 'retained:end',
                    records: f.remote.read().slice(snapOrigin.view.length),
                    upToDate: true,
                  },
                  checkpoint(f.remote.read())
                );
                const verified = VerifiedLedger.layer.pipe(
                  Layer.provide(stores),
                  Layer.provide(
                    Layer.succeed(LedgerViewSource, {
                      current: () =>
                        feed.current().pipe(
                          Effect.map((state) => state.view),
                          Effect.mapError((cause) => new LedgerViewSourceError({ cause }))
                        ),
                    })
                  )
                );
                const saved = yield* feed.rebase().pipe(Effect.provide(verified));
                compactView = ok(restoreVerifiedState(saved.state));
                expect(compactView.historyStart).toBeGreaterThan(2);
                conflict = false;
                const reopened = yield* makeWorkspaceRecovery(input);
                // This fixture deliberately holds R's envelope; setup succeeds up to
                // that independent wait rather than failing on missing old hashes.
                expect(yield* reopened.setup()).toMatchObject({
                  outcome: 'Pending',
                  status: { paired: true },
                });
                const completed = parseCanonical(rows.get(key)!) as Record<string, unknown>;
                expect(completed.record).toBeNull();
                expect(completed.recordPosition).toBeNull();
                expect(completed.recoveryDevice).toBeDefined();
                return;
              }
              const reopened = yield* makeWorkspaceRecovery(input);
              expect((yield* reopened.setup()).outcome).toBe('Conflict');
              const updated = parseCanonical(rows.get(key)!) as Record<string, unknown>;
              expect(updated.recordPosition).toBe(5);
              expect(updated.record).not.toEqual(original);
              conflict = false;
              expect((yield* reopened.setup()).status.paired).toBe(true);
              expect(f.remote.read()).toHaveLength(5);
            })
          )
        );
      } finally {
        f.close();
      }
    }
  );
  it.each(['exact', 'resigned'] as const)(
    'after a restart decides a held append from the local feed frame without re-reading history: %s',
    async (mode) => {
      const f = fixture();
      try {
        const original = rotate();
        const resigned = await Effect.runPromise(
          signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerRecord(
                Result.getOrThrow(
                  verifyLedger({
                    anchor,
                    records: [genesis, declaration],
                    checkpoint: checkpoint([genesis, declaration]),
                  })
                ),
                Result.getOrThrow(decodeRecord(original)).bodyBytes
              )
            ),
            owner.hedgedLedgerSigner(new Uint8Array(32).fill(9))
          )
        );
        const committed = mode === 'exact' ? original : resigned;
        const records: Uint8Array[] = [genesis, declaration];
        let fullReads = 0,
          suffixReads = 0,
          restarted = false;
        const remote = LedgerLog.of({
          read: () =>
            Effect.suspend(() => {
              fullReads++;
              return Effect.fail(new LedgerLogError({}));
            }),
          readFrom: () =>
            Effect.suspend(() =>
              suffixReads++ === 0
                ? Effect.succeed({ records: [], checkpoint: checkpoint([genesis, declaration]) })
                : Effect.fail(new LedgerLogError({}))
            ),
          appendCas: () =>
            Effect.suspend(() => {
              records.push(committed);
              return Effect.fail(new LedgerLogError({}));
            }),
        });
        const local = () => {
          const held = restarted ? records : [genesis, declaration];
          return Result.getOrThrow(
            verifyLedger({ anchor, records: held, checkpoint: checkpoint(held) })
          );
        };
        const feed = LedgerFeedStore.of({
          load: () => Effect.die('unused'),
          tail: () => Effect.die('unused'),
          initialize: () => Effect.die('unused'),
          rebase: () => Effect.die('unused'),
          append: () => Effect.die('unused'),
          recordAt: (count) => Effect.sync(() => records[count - 1] ?? null),
        });
        const attempt = <A, E>(effect: Effect.Effect<A, E, LedgerSubmission>) =>
          Effect.runPromise(
            Effect.scoped(
              using(f, effect.pipe(Effect.provide(submissionLayer(anchor))), remote).pipe(
                Effect.provideService(VerifiedLedger, {
                  current: () => Effect.sync(() => local()),
                  ensureCurrent: () => Effect.void,
                  upgradeRequired: () => Effect.succeed(null),
                }),
                Effect.provideService(LedgerFeedStore, feed)
              )
            )
          );
        const first = await attempt(
          Effect.result(Effect.flatMap(LedgerSubmission, (s) => s.submit(original)))
        );
        expect(Result.isFailure(first)).toBe(true);
        restarted = true;
        const resumed = await attempt(Effect.flatMap(LedgerSubmission, (s) => s.resume()));
        expect(resumed?.outcome).toBe(mode === 'exact' ? 'Committed' : 'Conflict');
        expect(fullReads).toBe(0);
      } finally {
        f.close();
      }
    }
  );

  it('setup resumes a journaled checkpoint signed in an earlier attempt instead of re-signing', async () => {
    const f = fixture();
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const ok = Result.getOrThrow;
            for (let epoch = 1; f.remote.read().length < 129; epoch++) {
              const commitment = filled(200);
              commitment[0] = epoch;
              f.remote.append(
                signed([
                  checkpoint(f.remote.read()).head.toBytes(),
                  owner.pk,
                  [7, epoch, commitment, filled(30, 72)],
                ])
              );
            }
            const rows = new Map<string, Uint8Array>();
            const entries = new Map<
              string,
              { entryId: string; revision: number; body: Uint8Array }
            >();
            let index: { entryId: string; revision: number; body: Uint8Array } | null = null;
            const local = {
              read: (key: string) => Effect.sync(() => rows.get(key) ?? null),
              compareAndSwap: (key: string, _expected: Uint8Array | null, next: Uint8Array) =>
                Effect.sync(() => {
                  rows.set(key, next.slice());
                  return 'Committed' as const;
                }),
              list: (prefix: string) =>
                Effect.sync(() =>
                  [...rows]
                    .filter(([key]) => key.startsWith(prefix))
                    .map(([key, value]) => ({ key, value }))
                ),
            };
            const { vault } = yield* createRecoveryVault({
              locator: 'synthetic',
              local,
              store: {
                putImmutable: (_id, entry) =>
                  Effect.sync(() => {
                    entries.set(entry.entryId, entry);
                  }),
                readEntry: (_id, key) => Effect.sync(() => entries.get(key) ?? null),
                readIndex: () => Effect.sync(() => index),
                compareAndSwapIndex: (_id, _expected, next) =>
                  Effect.sync(() => {
                    index = next;
                    return 'Committed' as const;
                  }),
                deleteUnreferenced: () => Effect.void,
              },
            });
            const installed = memoryRecoveryEpochKeys();
            yield* Effect.addFinalizer(() => Effect.sync(() => installed.dispose()));
            let nonce = 0;
            const hedged = {
              ...owner.ledgerSigner,
              signControl: (ctx: Uint8Array, message: Uint8Array) =>
                owner
                  .hedgedLedgerSigner(new Uint8Array(32).fill(++nonce))
                  .signControl(ctx, message),
            };
            let lose = true;
            const remote = LedgerLog.of({
              ...f.remote.service,
              appendCas: (anchor, expected, record, evidence) =>
                lose
                  ? Effect.sync(() => {
                      lose = false;
                    }).pipe(Effect.andThen(Effect.fail(new LedgerLogError())))
                  : f.remote.service.appendCas(anchor, expected, record, evidence),
            });
            const control = {
              resume: () => using(f, resumeSubmission(anchor), remote),
              executeOriginal: (record: Uint8Array, evidence: Uint8Array | null) =>
                using(f, submitRecord(anchor, record, evidence), remote),
              acknowledge: (result: { outcome: 'Committed' | 'Conflict'; record: Uint8Array }) =>
                using(f, acknowledgeSubmission(anchor, result), remote),
            };
            const workflow = yield* makeWorkspaceRecovery({
              vault,
              local,
              genesis: anchor,
              membershipId: ok(Bytes.membershipId(filled(10, 16))),
              personalSigner: hedged,
              installed,
              ledger: () =>
                Effect.sync(() =>
                  ok(
                    verifyLedger({
                      anchor,
                      records: f.remote.read(),
                      checkpoint: checkpoint(f.remote.read()),
                    })
                  )
                ),
              trust: {
                source: 'synthetic',
                genesisRecord: genesis,
                head: Buffer.from(hashRecordBytes(genesis).toBytes()).toString('hex'),
                length: 1,
              },
              fetchCurrentEnvelope: () => Effect.succeed({ pending: true as const }),
              submitOriginal: recoverySubmitOriginal(
                control,
                () => Effect.void,
                () => new Error('configuration')
              ),
            });
            expect(Result.isFailure(yield* Effect.result(workflow.setup()))).toBe(true);
            expect(f.remote.read()).toHaveLength(129);
            const pending = (yield* using(
              f,
              Effect.flatMap(SubmissionJournal, (journal) => journal.load(anchor)),
              remote
            )).record!;
            expect(isCheckpointRecord(pending)).toBe(true);
            expect(yield* workflow.setup()).toMatchObject({ status: { paired: true } });
            const after = f.remote.read();
            expect(after[129]).toEqual(pending);
            const admission = ok(decodeRecord(after[130]!)).body;
            expect(admission.type === 'ordinary' && admission.operation.type).toBe('admitDevice');
            expect(nonce).toBeGreaterThan(2);
          })
        )
      );
    } finally {
      f.close();
    }
  });

  it("never adopts an admitted recovery device whose signing key differs from R, even with R's transport and encryption keys", async () => {
    const f = fixture();
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const ok = Result.getOrThrow;
            const rows = new Map<string, Uint8Array>();
            const entries = new Map<
              string,
              { entryId: string; revision: number; body: Uint8Array }
            >();
            let index: { entryId: string; revision: number; body: Uint8Array } | null = null;
            const local = {
              read: (key: string) => Effect.sync(() => rows.get(key) ?? null),
              compareAndSwap: (key: string, _expected: Uint8Array | null, next: Uint8Array) =>
                Effect.sync(() => {
                  rows.set(key, next.slice());
                  return 'Committed' as const;
                }),
              list: (prefix: string) =>
                Effect.sync(() =>
                  [...rows]
                    .filter(([key]) => key.startsWith(prefix))
                    .map(([key, value]) => ({ key, value }))
                ),
            };
            const { vault } = yield* createRecoveryVault({
              locator: 'synthetic',
              local,
              store: {
                putImmutable: (_id, entry) =>
                  Effect.sync(() => {
                    entries.set(entry.entryId, entry);
                  }),
                readEntry: (_id, key) => Effect.sync(() => entries.get(key) ?? null),
                readIndex: () => Effect.sync(() => index),
                compareAndSwapIndex: (_id, _expected, next) =>
                  Effect.sync(() => {
                    index = next;
                    return 'Committed' as const;
                  }),
                deleteUnreferenced: () => Effect.void,
              },
            });
            const installed = memoryRecoveryEpochKeys();
            yield* Effect.addFinalizer(() => Effect.sync(() => installed.dispose()));
            let captured: Uint8Array | null = null;
            const workflow = yield* makeWorkspaceRecovery({
              vault,
              local,
              genesis: anchor,
              membershipId: ok(Bytes.membershipId(filled(10, 16))),
              personalSigner: owner.ledgerSigner,
              installed,
              ledger: () =>
                Effect.sync(() =>
                  ok(
                    verifyLedger({
                      anchor,
                      records: f.remote.read(),
                      checkpoint: checkpoint(f.remote.read()),
                    })
                  )
                ),
              trust: {
                source: 'synthetic',
                genesisRecord: genesis,
                head: Buffer.from(hashRecordBytes(genesis).toBytes()).toString('hex'),
                length: 1,
              },
              fetchCurrentEnvelope: () => Effect.succeed({ pending: true as const }),
              submitOriginal: (record: Uint8Array) =>
                Effect.sync(() => {
                  captured = record;
                  return { outcome: 'Conflict' as const, record };
                }),
            });
            expect((yield* workflow.setup()).outcome).toBe('Conflict');
            const original = ok(decodeRecord(captured!)).body;
            if (original.type !== 'ordinary' || original.operation.type !== 'admitDevice')
              throw new Error('expected the recovery admission');
            const r = original.operation.keyBundle;
            const impostor = keys(9);
            const forged = [
              4,
              2,
              [
                impostor.bundle.controlPublicKey,
                impostor.bundle.signingPublicKey,
                r.encryptionPublicKey,
                r.transportPublicKey,
              ],
              original.operation.possessionDigest.toBytes(),
            ];
            f.remote.append(signed([checkpoint(f.remote.read()).head.toBytes(), owner.pk, forged]));
            expect((yield* workflow.status()).paired).toBe(false);
            const retried = yield* Effect.result(workflow.setup());
            expect(Result.isSuccess(retried) && retried.success.status.paired).toBe(false);
          })
        )
      );
    } finally {
      f.close();
    }
  });

  it('traces pending and acknowledgement while retaining then consuming the committed original', async () => {
    const f = fixture();
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    });
    try {
      const record = rotate();
      await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            const submission = yield* LedgerSubmission;
            const result = yield* submission.submit(record);
            expect(yield* submission.pending()).toMatchObject({ record, outcome: 'Committed' });
            const mutable = { ...result, record: new Uint8Array(result.record) };
            const acknowledgement = submission.acknowledge(mutable);
            mutable.record.fill(0);
            mutable.outcome = 'Conflict';
            yield* acknowledgement;
            expect(yield* submission.pending()).toMatchObject({
              record: null,
              outcome: null,
              checkpoint: checkpoint(f.remote.read()),
            });
          }).pipe(
            Effect.provide(submissionLayer(anchor)),
            Effect.provideService(Tracer.Tracer, tracer)
          )
        )
      );
      for (const method of ['pending', 'acknowledge']) {
        expect(
          spans.find((span) => span.name === `@lody/e2ee-core/LedgerSubmission.${method}`)?.status
        ).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success' } });
      }
    } finally {
      f.close();
    }
  });

  it.each(['empty-file', 'rolled-back-initialization'] as const)(
    'initializes an existing %s without treating it as a legacy journal',
    async (kind) => {
      const f = fixture();
      try {
        closeSync(openSync(f.journal, 'wx', 0o600));
        if (kind === 'rolled-back-initialization') {
          const interrupted = new Database(f.journal);
          try {
            interrupted.exec('BEGIN IMMEDIATE;CREATE TABLE interrupted(value TEXT);ROLLBACK;');
          } finally {
            interrupted.close();
          }
        }
        const before = readFileSync(f.journal);
        const explicit = await Effect.runPromise(
          Effect.result(
            Effect.scoped(
              openSqliteStore({
                path: f.journal,
                mode: 'open',
                applicationId: 0x4c455031,
                version: 1,
                error: (code) => ({ code }),
                initialize: () => {
                  throw new Error('explicit open must not initialize');
                },
              })
            )
          )
        );
        expect(explicit).toMatchObject({ _tag: 'Failure', failure: { code: 'corrupt' } });
        expect(readFileSync(f.journal)).toEqual(before);
        const record = rotate();
        expect(await Effect.runPromise(using(f, submitRecord(anchor, record)))).toEqual({
          outcome: 'Committed',
          record,
        });
        const disk = new Database(f.journal, { readonly: true });
        try {
          expect(disk.pragma('application_id', { simple: true })).toBe(0x4c455031);
          expect(disk.pragma('user_version', { simple: true })).toBe(1);
        } finally {
          disk.close();
        }
      } finally {
        f.close();
      }
    }
  );
  it.each(['unrelated-schema', 'wrong-version'] as const)(
    'rejects %s before changing a foreign file',
    async (kind) => {
      const f = fixture();
      try {
        const foreign = new Database(f.journal);
        try {
          if (kind === 'unrelated-schema')
            foreign.exec(
              "CREATE TABLE unrelated(value TEXT);INSERT INTO unrelated VALUES('retained');"
            );
          else foreign.exec('PRAGMA application_id=1279610929;PRAGMA user_version=2;');
        } finally {
          foreign.close();
        }
        const before = readFileSync(f.journal);
        const refused = await Effect.runPromise(Effect.result(using(f, resumeSubmission(anchor))));
        expect(refused).toMatchObject({ _tag: 'Failure', failure: { reason: 'corrupt' } });
        expect(readFileSync(f.journal)).toEqual(before);
      } finally {
        f.close();
      }
    }
  );

  it('journals an admission with its exact evidence and resends both; other records carry none', async () => {
    const f = fixture();
    const record = selfAdmission(),
      evidence = selfAdmissionEvidence();
    try {
      const refused = async (original: Uint8Array, proof: Uint8Array | null) =>
        errorCode(
          await Effect.runPromise(using(f, Effect.result(submitRecord(anchor, original, proof))))
        );
      expect(await refused(record, null)).toBe('bad-proof');
      expect(
        await refused(
          record,
          evidence.map((b, i) => (i === 40 ? b ^ 1 : b))
        )
      ).toBe('bad-proof');
      expect(await refused(rotate(), evidence)).toBe('bad-proof');
      expect(
        await Effect.runPromise(
          using(
            f,
            Effect.gen(function* () {
              return (yield* (yield* SubmissionJournal).load(anchor)).record;
            })
          )
        )
      ).toBeNull();
      const sent: (Uint8Array | null)[] = [];
      let lose = true;
      const service = {
        ...f.remote.service,
        appendCas: (
          a: typeof anchor,
          expected: Parameters<typeof f.remote.service.appendCas>[1],
          raw: Uint8Array,
          proof: Uint8Array | null
        ) =>
          Effect.gen(function* () {
            sent.push(proof && new Uint8Array(proof));
            if (lose) {
              lose = false;
              return yield* new LedgerLogError();
            }
            yield* f.remote.service.appendCas(a, expected, raw, proof);
          }),
      };
      expect(
        errorCode(
          await Effect.runPromise(
            using(f, Effect.result(submitRecord(anchor, record, evidence)), service)
          )
        )
      ).toBe('unconfirmed');
      const pending = await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            return yield* (yield* SubmissionJournal).load(anchor);
          })
        )
      );
      expect(pending.evidence).toEqual(evidence);
      const resumed = await Effect.runPromise(using(f, resumeSubmission(anchor), service));
      expect(resumed).toEqual({ outcome: 'Committed', record });
      expect(sent).toEqual([evidence, evidence]);
      expect(f.remote.read()).toEqual([genesis, declaration, record]);
    } finally {
      f.close();
    }
  });

  it('persists before CAS; lost response reads back the original, result survives close', async () => {
    const f = fixture();
    const record = rotate();
    try {
      const service = {
        ...f.remote.service,
        appendCas: (
          _anchor: typeof anchor,
          expected: Parameters<typeof f.remote.service.appendCas>[1],
          raw: Uint8Array
        ) =>
          Effect.gen(function* () {
            const disk = new Database(f.journal, { readonly: true });
            try {
              expect(
                new Uint8Array(
                  (
                    disk.prepare('SELECT pending FROM submission_journal').get() as {
                      pending: Uint8Array;
                    }
                  ).pending
                )
              ).toEqual(record);
            } finally {
              disk.close();
            }
            yield* f.remote.service.appendCas(_anchor, expected, raw, null);
            return yield* new LedgerLogError();
          }),
      };
      const result = await Effect.runPromise(using(f, submitRecord(anchor, record), service));
      expect(result).toEqual({ outcome: 'Committed', record });
      expect(f.remote.read()).toEqual([genesis, declaration, record]);
      const reopened = await Effect.runPromise(using(f, resumeSubmission(anchor)));
      expect(reopened).toEqual(result);
      const db = new Database(f.journal, { readonly: true });
      try {
        const row = db
          .prepare('SELECT pending, result_record, outcome FROM submission_journal')
          .get() as { pending: null; result_record: Uint8Array; outcome: string };
        expect(row.pending).toBeNull();
        expect(new Uint8Array(row.result_record)).toEqual(record);
        expect(row.outcome).toBe('Committed');
      } finally {
        db.close();
      }
      await Effect.runPromise(using(f, acknowledgeSubmission(anchor, result)));
      expect(await Effect.runPromise(using(f, resumeSubmission(anchor)))).toBeNull();
    } finally {
      f.close();
    }
  });

  it.each(['before-cas', 'lost-response'])(
    'independent process crash at %s recovers exact bytes',
    async (mode) => {
      const f = fixture();
      try {
        const require = createRequire(import.meta.url);
        const run = (processMode: string) =>
          runNativeChild(
            process.execPath,
            [
              '--import',
              require.resolve('tsx'),
              path.join(import.meta.dirname, 'reopen.ts'),
              processMode,
              f.journal,
              path.join(f.dir, 'host.sqlite'),
            ],
            { env: { ...process.env, NODE_OPTIONS: '' } }
          );
        const crashed = await run(mode);
        expect(crashed.signal).toBeNull();
        expect(crashed.status).toBe(mode === 'before-cas' ? 71 : 72);
        const reopened = await run('reopen');
        expect(reopened.signal).toBeNull();
        expect(reopened.status, reopened.stderr).toBe(0);
        expect(JSON.parse(reopened.stdout)).toEqual({
          result: 'Committed',
          record: Buffer.from(rotate()).toString('hex'),
          phase: 'Committed',
          hostLength: 3,
        });
        expect(f.remote.read()).toEqual([genesis, declaration, rotate()]);
      } finally {
        f.close();
      }
    },
    // Two real child processes, each allowed 30 s above; the 5 s default cut
    // them off on slower machines while the children were still starting.
    60_000
  );

  it('rejects different-body duplicates, retains conflict and requires exact acknowledgement', async () => {
    const f = fixture();
    const record = rotate();
    try {
      await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            const j = yield* SubmissionJournal;
            yield* j.prepare(anchor, record, null);
          })
        )
      );
      expect(
        errorCode(
          await Effect.runPromise(
            using(f, Effect.result(submitRecord(anchor, rotate(undefined, 22))))
          )
        )
      ).toBe('busy');
      f.remote.append(rotate(undefined, 23));
      const result = await Effect.runPromise(using(f, resumeSubmission(anchor)));
      expect(result).toEqual({ outcome: 'Conflict', record });
      expect(await Effect.runPromise(using(f, resumeSubmission(anchor)))).toEqual(result);
      expect(
        errorCode(
          await Effect.runPromise(
            using(
              f,
              Effect.result(
                acknowledgeSubmission(anchor, {
                  outcome: 'Conflict',
                  record: rotate(undefined, 22),
                })
              )
            )
          )
        )
      ).toBe('busy');
      expect(f.remote.read()).toEqual([genesis, declaration, rotate(undefined, 23)]);
    } finally {
      f.close();
    }
  });

  it('SQLite terminal failure rolls back pending removal and recovers on reopen', async () => {
    const f = fixture();
    const record = rotate();
    try {
      await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            const j = yield* SubmissionJournal;
            yield* j.prepare(anchor, record, null);
          })
        )
      );
      const db = new Database(f.journal);
      db.exec(
        "CREATE TRIGGER fail_terminal BEFORE UPDATE OF outcome ON submission_journal WHEN NEW.outcome IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected'); END"
      );
      db.close();
      expect(
        errorCode(await Effect.runPromise(using(f, Effect.result(submitRecord(anchor, record)))))
      ).toBe('storage');
      const disk = new Database(f.journal);
      try {
        const r = disk.prepare('SELECT pending,result_record FROM submission_journal').get() as {
          pending: Uint8Array;
          result_record: null;
        };
        expect(new Uint8Array(r.pending)).toEqual(record);
        expect(r.result_record).toBeNull();
        disk.exec('DROP TRIGGER fail_terminal');
      } finally {
        disk.close();
      }
      expect(await Effect.runPromise(using(f, resumeSubmission(anchor)))).toEqual({
        outcome: 'Committed',
        record,
      });
      expect(f.remote.read()).toEqual([genesis, declaration, record]);
    } finally {
      f.close();
    }
  });

  it('unauthorized signed pending and forged terminal status cannot mint authority', async () => {
    const f = fixture();
    const attacker = keys(7);
    const record = signed(
      [hashRecordBytes(declaration).toBytes(), attacker.pk, [7, 1, filled(21), filled(30, 72)]],
      attacker
    );
    try {
      expect(
        errorCode(await Effect.runPromise(using(f, Effect.result(submitRecord(anchor, record)))))
      ).toBe('unauthorized');
      await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            const j = yield* SubmissionJournal;
            yield* j.prepare(anchor, record, null);
          })
        )
      );
      expect(
        errorCode(await Effect.runPromise(using(f, Effect.result(resumeSubmission(anchor)))))
      ).toBe('unauthorized');
      expect(f.remote.read()).toEqual([genesis, declaration]);
      const disk = new Database(f.journal);
      disk
        .prepare(
          "UPDATE submission_journal SET pending = NULL, result_record = ?, outcome = 'Committed'"
        )
        .run(rotate());
      disk.close();
      expect(
        errorCode(await Effect.runPromise(using(f, Effect.result(resumeSubmission(anchor)))))
      ).toBe('corrupt');
    } finally {
      f.close();
    }
  });

  it('bad suffix/rollback preserves last pin and pending, never skips to a new checkpoint', async () => {
    const f = fixture();
    const record = rotate();
    try {
      await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            const j = yield* SubmissionJournal;
            yield* j.prepare(anchor, record, null);
            yield* j.observe(anchor, record, null, checkpoint([genesis, declaration]));
          })
        )
      );
      const invalid = new Uint8Array(rotate());
      invalid[invalid.length - 1] ^= 1;
      const service = {
        ...f.remote.service,
        read: () =>
          Effect.succeed({
            records: [genesis, declaration, invalid],
            checkpoint: checkpoint([genesis, declaration, invalid]),
          }),
      };
      expect(
        errorCode(
          await Effect.runPromise(using(f, Effect.result(resumeSubmission(anchor)), service))
        )
      ).toBe('bad-signature');
      expect(
        (
          await Effect.runPromise(
            using(
              f,
              Effect.gen(function* () {
                return yield* (yield* SubmissionJournal).load(anchor);
              })
            )
          )
        ).record
      ).toEqual(record);
      const result = await Effect.runPromise(using(f, resumeSubmission(anchor)));
      expect(result?.outcome).toBe('Committed');
      const rollback = {
        ...f.remote.service,
        read: () =>
          Effect.succeed({
            records: [genesis, declaration],
            checkpoint: checkpoint([genesis, declaration]),
          }),
      };
      expect(
        errorCode(
          await Effect.runPromise(using(f, Effect.result(resumeSubmission(anchor)), rollback))
        )
      ).toBe('rollback');
    } finally {
      f.close();
    }
  });

  it('pending-save failure prevents CAS, while post-CAS read failure retains the original', async () => {
    const f = fixture();
    const record = rotate();
    try {
      await Effect.runPromise(using(f, Effect.void));
      const disk = new Database(f.journal);
      disk.exec(
        "CREATE TRIGGER fail_prepare BEFORE INSERT ON submission_journal BEGIN SELECT RAISE(ABORT, 'injected'); END"
      );
      disk.close();
      expect(
        errorCode(await Effect.runPromise(using(f, Effect.result(submitRecord(anchor, record)))))
      ).toBe('storage');
      expect(f.remote.read()).toEqual([genesis, declaration]);
      const remove = new Database(f.journal);
      remove.exec('DROP TRIGGER fail_prepare');
      remove.close();
      const service = {
        ...f.remote.service,
        read: () =>
          f.remote.read().length > 2
            ? Effect.fail(new LedgerLogError())
            : f.remote.service.read(anchor),
      };
      const failed = await Effect.runPromise(
        using(f, Effect.result(submitRecord(anchor, record)), service)
      );
      expect(Result.isFailure(failed) && failed.failure._tag).toBe('LedgerLogError');
      const entry = await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            return yield* (yield* SubmissionJournal).load(anchor);
          })
        )
      );
      expect(entry.record).toEqual(record);
      expect(entry.outcome).toBeNull();
      expect(await Effect.runPromise(using(f, resumeSubmission(anchor)))).toEqual({
        outcome: 'Committed',
        record,
      });
    } finally {
      f.close();
    }
  });

  it('unconfirmed CAS remains pending and retries the same bytes on the next invocation', async () => {
    const f = fixture();
    const record = rotate();
    try {
      const service = { ...f.remote.service, appendCas: () => Effect.void };
      expect(
        errorCode(
          await Effect.runPromise(using(f, Effect.result(submitRecord(anchor, record)), service))
        )
      ).toBe('unconfirmed');
      expect(f.remote.read()).toEqual([genesis, declaration]);
      expect(await Effect.runPromise(using(f, resumeSubmission(anchor)))).toEqual({
        outcome: 'Committed',
        record,
      });
    } finally {
      f.close();
    }
  });

  it('retains failed-append diagnostics without settling or replacing the original', async () => {
    const f = fixture();
    const record = rotate();
    const refusal = new LedgerLogError({ cause: { code: 'workspace_transfer_payment_required' } });
    try {
      const result = await Effect.runPromise(
        using(f, Effect.result(submitRecord(anchor, record)), {
          ...f.remote.service,
          appendCas: () => Effect.fail(refusal),
        })
      );
      expect(errorCode(result)).toBe('unconfirmed');
      expect(Result.isFailure(result) && result.failure).toMatchObject({ cause: refusal });
      expect(f.remote.read()).toEqual([genesis, declaration]);
      expect(await Effect.runPromise(using(f, resumeSubmission(anchor)))).toEqual({
        outcome: 'Committed',
        record,
      });
    } finally {
      f.close();
    }
  });

  it('foreign/missing history does not manufacture a conflict or trust a local Owner row', async () => {
    const f = fixture();
    const record = rotate();
    try {
      await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            yield* (yield* SubmissionJournal).prepare(anchor, record, null);
          })
        )
      );
      const foreign = signed([
        1,
        1,
        owner.pk,
        filled(11),
        filled(11, 16),
        xwingPk(102),
        filled(22),
      ]);
      for (const records of [[foreign], [record]]) {
        const service = {
          ...f.remote.service,
          read: () => Effect.succeed({ records, checkpoint: checkpoint(records) }),
        };
        expect(
          Result.isFailure(
            await Effect.runPromise(using(f, Effect.result(resumeSubmission(anchor)), service))
          )
        ).toBe(true);
      }
      expect(f.remote.read()).toEqual([genesis, declaration]);
      expect(await Effect.runPromise(using(f, resumeSubmission(anchor)))).toEqual({
        outcome: 'Committed',
        record,
      });
    } finally {
      f.close();
    }
    const old = fixture();
    try {
      const disk = new Database(old.journal);
      disk.exec('CREATE TABLE journal (owner TEXT)');
      disk.close();
      expect(
        errorCode(
          await Effect.runPromise(using(old, submitRecord(anchor, record)).pipe(Effect.result))
        )
      ).toBe('corrupt');
    } finally {
      old.close();
    }
  });

  it('a valid original signed by a subsequently revoked device ends as Conflict, without re-signing', async () => {
    const f = fixture();
    const phone = keys(2);
    try {
      const admitted = signed([
        hashRecordBytes(declaration).toBytes(),
        owner.pk,
        admitDeviceOperation(phone, {
          genesis: anchor.toBytes(),
          membershipId: filled(10, 16),
          kind: 'personal',
        }),
      ]);
      f.remote.append(admitted);
      const original = signed(
        [hashRecordBytes(admitted).toBytes(), phone.pk, [7, 1, filled(21), filled(30, 72)]],
        phone
      );
      await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            yield* (yield* SubmissionJournal).prepare(anchor, original, null);
          })
        )
      );
      const revoked = signed([hashRecordBytes(admitted).toBytes(), owner.pk, [5, phone.pk]]);
      f.remote.append(revoked);
      expect(await Effect.runPromise(using(f, resumeSubmission(anchor)))).toEqual({
        outcome: 'Conflict',
        record: original,
      });
      expect(await Effect.runPromise(using(f, resumeSubmission(anchor)))).toEqual({
        outcome: 'Conflict',
        record: original,
      });
      expect(f.remote.read()).toEqual([genesis, declaration, admitted, revoked]);
    } finally {
      f.close();
    }
  });

  it('Scope closes the real database handle without deleting the durable pending', async () => {
    const f = fixture();
    let captured: SubmissionJournal['Service'] | undefined;
    try {
      await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            captured = yield* SubmissionJournal;
            yield* captured.prepare(anchor, rotate(), null);
          })
        )
      );
      expect(errorCode(await Effect.runPromise(Effect.result(captured!.load(anchor))))).toBe(
        'closed'
      );
      expect(await Effect.runPromise(using(f, resumeSubmission(anchor)))).toEqual({
        outcome: 'Committed',
        record: rotate(),
      });
    } finally {
      f.close();
    }
  });

  it('a submitted attempt cannot recover another task installed before its resume step', async () => {
    const f = fixture();
    try {
      await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            const journal = yield* SubmissionJournal;
            const prepared = yield* Deferred.make<void>();
            const proceed = yield* Deferred.make<void>();
            const paused = {
              ...journal,
              prepare: (a: typeof anchor, r: Uint8Array, e: Uint8Array | null) =>
                journal
                  .prepare(a, r, e)
                  .pipe(
                    Effect.andThen(Deferred.succeed(prepared, undefined)),
                    Effect.andThen(Deferred.await(proceed))
                  ),
            };
            const original = rotate();
            const caller = yield* Effect.forkChild(
              Effect.result(
                submitRecord(anchor, original).pipe(
                  Effect.provideService(SubmissionJournal, paused)
                )
              )
            );
            yield* Deferred.await(prepared);
            const completed = yield* resumeSubmission(anchor);
            expect(completed?.outcome).toBe('Committed');
            yield* acknowledgeSubmission(anchor, completed!);
            const next = signed([
              hashRecordBytes(original).toBytes(),
              owner.pk,
              [7, 2, filled(22), filled(30, 72)],
            ]);
            yield* journal.prepare(anchor, next, null);
            yield* Deferred.succeed(proceed, undefined);
            expect(errorCode(yield* Fiber.join(caller))).toBe('busy');
            expect(f.remote.read()).toEqual([genesis, declaration, original]);
            expect((yield* journal.load(anchor)).record).toEqual(next);
            expect((yield* resumeSubmission(anchor))?.outcome).toBe('Committed');
          })
        )
      );
    } finally {
      f.close();
    }
  });

  it('two independent handles cannot replace pending or erase an unconsumed result', async () => {
    const f = fixture();
    try {
      await Effect.runPromise(
        using(
          f,
          Effect.gen(function* () {
            yield* (yield* SubmissionJournal).prepare(anchor, rotate(), null);
          })
        )
      );
      expect(
        errorCode(
          await Effect.runPromise(
            using(
              f,
              Effect.result(
                Effect.gen(function* () {
                  yield* (yield* SubmissionJournal).prepare(anchor, rotate(undefined, 22), null);
                })
              )
            )
          )
        )
      ).toBe('conflict');
      const result = await Effect.runPromise(using(f, submitRecord(anchor, rotate())));
      expect(result.outcome).toBe('Committed');
      expect(
        errorCode(
          await Effect.runPromise(
            using(f, Effect.result(submitRecord(anchor, rotate(undefined, 22))))
          )
        )
      ).toBe('busy');
    } finally {
      f.close();
    }
  });
});

it('Scope interruption during CAS retains pending; next Scope reopens and recovers', async () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const f = fixture();
        yield* Effect.addFinalizer(() => Effect.sync(() => f.close()));
        const started = yield* Deferred.make<void>();
        const scoped = yield* Scope.make();
        const service = {
          ...f.remote.service,
          appendCas: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }),
        };
        const fiber = yield* Effect.forkChild(
          Scope.provide(using(f, submitRecord(anchor, rotate()), service), scoped)
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        yield* Scope.close(scoped, Exit.void);
        expect(f.remote.read()).toEqual([genesis, declaration]);
        expect(yield* using(f, resumeSubmission(anchor))).toEqual({
          outcome: 'Committed',
          record: rotate(),
        });
      })
    )
  ));

it('retains a previously uncertain original even when a later attempt is explicitly rate limited', async () => {
  const f = fixture();
  try {
    const record = selfAdmission();
    let limit = false;
    const remote = LedgerLog.of({
      ...f.remote.service,
      appendCas: () =>
        Effect.fail(
          limit
            ? new LedgerLogError({ reason: 'self-service-rate-limited', retryAt: 3600000 })
            : new LedgerLogError()
        ),
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          expect(
            errorCode(yield* Effect.result(submitRecord(anchor, record, selfAdmissionEvidence())))
          ).toBe('unconfirmed');
          limit = true;
          expect(errorCode(yield* Effect.result(resumeSubmission(anchor)))).toBe('unconfirmed');
          const entry = yield* (yield* SubmissionJournal).load(anchor);
          expect(entry.record).toEqual(record);
          expect(entry.outcome).toBeNull();
        }).pipe((work) => using(f, work, remote))
      )
    );
  } finally {
    f.close();
  }
});

it('does not clear a quota-refused slot after another attempt changed its durable revision', async () => {
  const f = fixture();
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const journal = yield* SubmissionJournal,
            record = rotate(),
            point = checkpoint([genesis, declaration]);
          const created = yield* journal.prepare(anchor, record, null);
          const first = yield* journal.observe(anchor, record, null, point);
          expect(first).toBe(created! + 1);
          yield* journal.observe(anchor, record, point, point);
          expect(yield* journal.rejectUnsent(anchor, record, point, first)).toBe(false);
          expect((yield* journal.load(anchor)).record).toEqual(record);
        }).pipe(Effect.provide(sqliteSubmissionJournal({ path: f.journal })))
      )
    );
  } finally {
    f.close();
  }
});

it('adds attempt revisions without losing an existing SQLite pending original or its checkpoint', async () => {
  const f = fixture(),
    record = selfAdmission();
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const journal = yield* SubmissionJournal;
          yield* journal.prepare(anchor, record, selfAdmissionEvidence());
          yield* journal.observe(anchor, record, null, checkpoint([genesis, declaration]));
        }).pipe(Effect.provide(sqliteSubmissionJournal({ path: f.journal })))
      )
    );
    const db = new Database(f.journal);
    try {
      db.exec('ALTER TABLE submission_journal DROP COLUMN revision');
    } finally {
      db.close();
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const journal = yield* SubmissionJournal;
          const entry = yield* journal.load(anchor);
          expect(entry.record).toEqual(record);
          expect(entry.checkpoint).toEqual(checkpoint([genesis, declaration]));
          expect(yield* journal.prepare(anchor, record, selfAdmissionEvidence())).toBeNull();
        }).pipe(Effect.provide(sqliteSubmissionJournal({ path: f.journal })))
      )
    );
  } finally {
    f.close();
  }
});
