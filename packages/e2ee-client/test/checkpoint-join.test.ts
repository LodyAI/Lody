import { Effect, Layer, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import { buildSnapshotArchive } from '@lody/e2ee-core/host';
import {
  Bytes,
  accountUserId,
  decodeRecord,
  extendLedger,
  extendLedgerEffect,
  hashRecordBytes,
  prepareDeviceAdmission,
  prepareLedgerCommand,
  prepareMemberJoin,
  signLedgerRecord,
  signWriterPrefix,
  verifyLedger,
  type LedgerCommand,
  type LedgerView,
} from '@lody/e2ee-core/protocol';
import { LedgerJoinSource, LedgerLogError } from '@lody/e2ee-core/services';
import { genesisBody, signRecord, testDevice } from '../../e2ee-core/test/ledger-devices';
import {
  decodeCheckpointOrigin,
  decodeCheckpointOriginBlob,
  encodeCheckpointOrigin,
  encodeCheckpointOriginBlob,
  joinWorkspaceFromAdmission,
  joinWorkspaceFromAnchor,
  replayedMemberAdmission,
} from '../src/checkpoint-join';
import { makePortableAccountPairingRequester } from '../src/account-requester';
import { PersonalHostError } from '../src/errors';
import { toHex } from '../src/bytes';

const ok = Result.getOrThrow;

const computeCheckpointedLedger = async () => {
  const owner = testDevice(11);
  const member = testDevice(12);
  const newDevice = testDevice(13);
  const ownerMembership = ok(Bytes.membershipId(new Uint8Array(16).fill(1)));
  const ownerUserId = ok(accountUserId('acct1111'));
  const genesisRecord = signRecord(
    owner,
    genesisBody(owner, ownerUserId.toBytes(), ownerMembership.toBytes(), new Uint8Array(32).fill(7))
  );
  const genesis = ok(Bytes.genesisHash(hashRecordBytes(genesisRecord).toBytes()));
  const records: Uint8Array[] = [genesisRecord];
  let view: LedgerView = ok(
    verifyLedger({
      anchor: genesis,
      records: [genesisRecord],
      checkpoint: { head: hashRecordBytes(genesisRecord), length: 1 },
    })
  );
  const append = async (command: LedgerCommand) => {
    const prefix = await Effect.runPromise(signWriterPrefix(view, owner.ledgerSigner));
    if (prefix) {
      records.push(prefix);
      view = ok(
        extendLedger(view, [prefix], { head: hashRecordBytes(prefix), length: records.length })
      );
    }
    const prepared = ok(prepareLedgerCommand(view, owner.deviceId, command));
    const signed = await Effect.runPromise(signLedgerRecord(prepared, owner.ledgerSigner));
    records.push(signed);
    view = ok(
      extendLedger(view, [signed], { head: hashRecordBytes(signed), length: records.length })
    );
    return signed;
  };
  let toggle = false;
  const dummyMember = ok(Bytes.membershipId(new Uint8Array(16).fill(2)));
  const dummyUser = ok(accountUserId('acct2222'));
  const memberJoin = await Effect.runPromise(
    prepareMemberJoin({
      genesis,
      requestId: ok(Bytes.requestId(dummyMember.toBytes())),
      userId: dummyUser,
      expiresAt: null,
      signer: member.ledgerSigner,
    })
  );
  await append({
    _tag: 'AdmitMember',
    membershipId: dummyMember,
    request: memberJoin.request,
  });
  while (records.length < 129) {
    toggle = !toggle;
    await append({
      _tag: 'SetRole',
      membershipId: dummyMember,
      role: toggle ? 'admin' : 'member',
    });
  }
  const archive = ok(buildSnapshotArchive(view));
  const checkpointRecord = (await Effect.runPromise(signWriterPrefix(view, owner.ledgerSigner)))!;
  records.push(checkpointRecord);
  view = ok(
    extendLedger(view, [checkpointRecord], {
      head: hashRecordBytes(checkpointRecord),
      length: records.length,
    })
  );
  const newDeviceAdmission = await Effect.runPromise(
    prepareDeviceAdmission({
      genesis,
      membershipId: ownerMembership,
      kind: 'personal',
      signer: newDevice.ledgerSigner,
    })
  );
  const admissionRecord = await append(newDeviceAdmission.command);
  toggle = !toggle;
  await append({ _tag: 'SetRole', membershipId: dummyMember, role: toggle ? 'admin' : 'member' });
  const decodedCheckpoint = ok(decodeRecord(checkpointRecord)).body;
  const stateDigest =
    decodedCheckpoint.type === 'ordinary' && decodedCheckpoint.operation.type === 'checkpoint'
      ? decodedCheckpoint.operation.stateDigest
      : null;
  if (!stateDigest) throw new Error('expected checkpoint record at 129');
  const snapshotBytes = new Uint8Array(archive.chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let offset = 0;
  for (const chunk of archive.chunks) {
    snapshotBytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    owner,
    newDevice,
    ownerMembership,
    genesis,
    genesisRecord,
    records,
    view,
    checkpointRecord,
    checkpointHash: hashRecordBytes(checkpointRecord),
    stateDigest,
    snapshotBytes,
    admissionRecord,
    newDeviceAdmission,
  };
};

let cachedCheckpointedLedger: ReturnType<typeof computeCheckpointedLedger> | undefined;

const buildCheckpointedLedger = async () => {
  cachedCheckpointedLedger ??= computeCheckpointedLedger();
  const base = await cachedCheckpointedLedger;
  return {
    ...base,
    genesisRecord: new Uint8Array(base.genesisRecord) as Uint8Array,
    records: base.records.map((r): Uint8Array => new Uint8Array(r)),
    checkpointRecord: new Uint8Array(base.checkpointRecord) as Uint8Array,
    snapshotBytes: new Uint8Array(base.snapshotBytes) as Uint8Array,
    admissionRecord: new Uint8Array(base.admissionRecord) as Uint8Array,
  };
};

const makeMemoryJoinSource = (
  records: readonly Uint8Array[],
  snapshots: ReadonlyMap<string, Uint8Array>,
  options: {
    readonly onReadRecords?: (fromIndex: number, limit: number) => void;
    readonly forceOversize?: boolean;
    readonly extraTipLength?: number;
  } = {}
): LedgerJoinSource['Service'] =>
  LedgerJoinSource.of({
    readRecords: (fromIndex, limit) => {
      options.onReadRecords?.(fromIndex, limit);
      const slice = records.slice(fromIndex, fromIndex + limit);
      return Effect.succeed({
        records: slice.map((r) => new Uint8Array(r)),
        tip: {
          length: options.extraTipLength ?? records.length,
          head: hashRecordBytes(records.at(-1)!),
        },
        nextOffset: `offset/${fromIndex + slice.length}`,
      });
    },
    readSnapshot: (stateDigest, budget) => {
      if (options.forceOversize) {
        return Effect.fail(new LedgerLogError({ cause: { code: 'oversize' } }));
      }
      const bytes = snapshots.get(toHex(stateDigest.toBytes()));
      if (!bytes) return Effect.fail(new LedgerLogError({ cause: { code: 'not-found' } }));
      if (bytes.byteLength > budget) {
        return Effect.fail(new LedgerLogError({ cause: { code: 'oversize' } }));
      }
      return Effect.succeed(new Uint8Array(bytes));
    },
  });

describe('checkpoint joins for member invitations and account pairing', () => {
  it('joins from a pinned checkpoint anchor, catches up suffix, and round-trips origin without replaying records 0..128', async () => {
    const f = await buildCheckpointedLedger();
    const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
    const requestedStarts: number[] = [];
    const source = makeMemoryJoinSource(f.records, snapshots, {
      onReadRecords: (fromIndex) => requestedStarts.push(fromIndex),
    });

    const joined = await Effect.runPromise(
      joinWorkspaceFromAnchor({
        anchor: {
          kind: 'checkpoint',
          genesis: f.genesis,
          position: 129,
          checkpointHash: f.checkpointHash,
        },
      }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, source)))
    );

    expect(joined.origin.kind).toBe('checkpoint');
    expect(joined.view.length).toBe(f.records.length);
    expect(joined.view.head.equals(f.view.head)).toBe(true);
    expect(requestedStarts.every((index) => index >= 129)).toBe(true);

    const chunks = encodeCheckpointOrigin(joined.origin);
    const decoded = await Effect.runPromise(decodeCheckpointOrigin(f.genesis, chunks));
    expect(decoded.view.length).toBe(f.records.length);
    expect(decoded.view.head.equals(f.view.head)).toBe(true);

    const blob = encodeCheckpointOriginBlob(joined.origin);
    const decodedBlob = await Effect.runPromise(decodeCheckpointOriginBlob(f.genesis, blob));
    expect(decodedBlob.view.length).toBe(f.records.length);

    const tampered = new Uint8Array(blob);
    tampered[tampered.length - 1]! ^= 0xff;
    const tamperedResult = await Effect.runPromise(
      Effect.result(decodeCheckpointOriginBlob(f.genesis, tampered))
    );
    expect(Result.isFailure(tamperedResult)).toBe(true);

    const wrongHash = await Effect.runPromise(
      Effect.result(
        joinWorkspaceFromAnchor({
          anchor: {
            kind: 'checkpoint',
            genesis: f.genesis,
            position: 129,
            checkpointHash: ok(Bytes.recordHash(new Uint8Array(32).fill(9))),
          },
        }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, source)))
      )
    );
    expect(Result.isFailure(wrongHash)).toBe(true);
  }, 30_000);

  it('reports snapshot-budget-exceeded when email first-use snapshot or suffix exceeds its budget', async () => {
    const f = await buildCheckpointedLedger();
    const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);

    const okFirstUse = await Effect.runPromise(
      joinWorkspaceFromAnchor({
        anchor: { kind: 'first-use', genesis: f.genesis },
      }).pipe(
        Effect.provide(Layer.succeed(LedgerJoinSource, makeMemoryJoinSource(f.records, snapshots)))
      )
    );
    expect(okFirstUse.view.length).toBe(f.records.length);
    expect(okFirstUse.suffixBudget).toEqual({ maxRecords: 128, maxBytes: 8 * 1024 * 1024 });

    const oversizeSnapshot = await Effect.runPromise(
      Effect.result(
        joinWorkspaceFromAnchor({
          anchor: { kind: 'first-use', genesis: f.genesis },
        }).pipe(
          Effect.provide(
            Layer.succeed(
              LedgerJoinSource,
              makeMemoryJoinSource(f.records, snapshots, { forceOversize: true })
            )
          )
        )
      )
    );
    expect(Result.isFailure(oversizeSnapshot)).toBe(true);
    if (Result.isFailure(oversizeSnapshot)) {
      expect(oversizeSnapshot.failure).toBeInstanceOf(PersonalHostError);
      expect(oversizeSnapshot.failure.code).toBe('snapshot-budget-exceeded');
    }

    const oversizedSuffixSource = LedgerJoinSource.of({
      readRecords: (fromIndex, limit) => {
        if (fromIndex === 0) {
          return Effect.succeed({
            records: [new Uint8Array(f.records[0]!)],
            tip: { length: 130 + 128, head: f.checkpointHash },
            nextOffset: 'offset/1',
          });
        }
        if (fromIndex === 129) {
          return Effect.succeed({
            records: [new Uint8Array(f.checkpointRecord)],
            tip: { length: 130 + 128, head: f.checkpointHash },
            nextOffset: 'offset/130',
          });
        }
        return Effect.succeed({
          records: Array.from(
            { length: Math.min(limit, 129) },
            () => new Uint8Array(f.admissionRecord)
          ),
          tip: { length: 130 + 129, head: f.checkpointHash },
          nextOffset: `offset/${fromIndex + Math.min(limit, 129)}`,
        });
      },
      readSnapshot: (stateDigest) => {
        const bytes = snapshots.get(toHex(stateDigest.toBytes()));
        return bytes ? Effect.succeed(new Uint8Array(bytes)) : Effect.fail(new LedgerLogError({}));
      },
    });
    const oversizeSuffix = await Effect.runPromise(
      Effect.result(
        joinWorkspaceFromAnchor({
          anchor: { kind: 'first-use', genesis: f.genesis },
        }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, oversizedSuffixSource)))
      )
    );
    expect(Result.isFailure(oversizeSuffix)).toBe(true);
    if (Result.isFailure(oversizeSuffix)) {
      expect(oversizeSuffix.failure).toBeInstanceOf(PersonalHostError);
      expect(oversizeSuffix.failure.code).toBe('snapshot-budget-exceeded');
    }
  });

  it('joins account pairing from the MAC-bound admission anchor via joinSource without full replay', async () => {
    const f = await buildCheckpointedLedger();
    const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
    const admissionHash = hashRecordBytes(f.admissionRecord);
    const source = makeMemoryJoinSource(f.records, snapshots);

    const direct = await Effect.runPromise(
      joinWorkspaceFromAdmission({
        genesis: f.genesis,
        admissionRecordHash: admissionHash,
      }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, source)))
    );
    expect(direct.origin.kind).toBe('checkpoint');
    expect(direct.view.length).toBe(f.records.length);
    expect(direct.view.head.equals(f.view.head)).toBe(true);

    let fullHistoryCalls = 0;
    const acceptedCheckpoints: unknown[] = [];
    const requester = makePortableAccountPairingRequester({
      accountId: 'acct1111',
      workspaces: () => [
        { workspaceId: 'ws-1', name: 'Team', genesisHash: toHex(f.genesis.toBytes()) },
      ],
      history: () => {
        fullHistoryCalls++;
        return Effect.fail(new Error('full history replay should not be called'));
      },
      joinSource: () => source,
      host: () =>
        Effect.succeed({
          workspaceId: 'ws-1',
          genesisHash: toHex(f.genesis.toBytes()),
          pendingPersonalJoin: () => Effect.succeed(null),
          prepareAccountIdentity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(5),
            }),
          acceptAccountHistory: () =>
            Effect.fail(new Error('legacy history accept should not run')),
          acceptAccountCheckpoint: (input) =>
            Effect.sync(() => {
              acceptedCheckpoints.push(input);
            }),
        }),
    });

    const [ws] = await Effect.runPromise(requester());
    expect(ws).toBeDefined();
    const id = await Effect.runPromise(ws!.identity());
    expect(id.possessionEvidence).toEqual(f.newDeviceAdmission.evidence);
    const signer = await Effect.runPromise(ws!.admissionSigner(admissionHash.toBytes()));
    expect(toHex(signer)).toBe(toHex(f.owner.deviceId.toBytes()));

    await Effect.runPromise(
      ws!.acceptHistory(admissionHash.toBytes(), {
        possessionEvidence: f.newDeviceAdmission.evidence,
        credentialHash: new Uint8Array(32).fill(5),
      })
    );
    expect(fullHistoryCalls).toBe(0);
    expect(acceptedCheckpoints.length).toBe(1);

    const forged = await Effect.runPromise(
      Effect.result(ws!.admissionSigner(new Uint8Array(32).fill(0xee)))
    );
    expect(Result.isFailure(forged)).toBe(true);
  }, 30_000);

  it('encodes and decodes a real >4096-byte genesis-only origin at position 0', async () => {
    const f = await buildCheckpointedLedger();
    const genesisOnly = f.records.slice(0, 1);
    expect(genesisOnly[0]!.byteLength).toBeGreaterThan(4096);
    const source = makeMemoryJoinSource(genesisOnly, new Map());
    const joined = await Effect.runPromise(
      joinWorkspaceFromAnchor({
        anchor: {
          kind: 'checkpoint',
          genesis: f.genesis,
          position: 0,
          checkpointHash: hashRecordBytes(genesisOnly[0]!),
        },
      }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, source)))
    );
    expect(joined.origin.kind).toBe('genesis');
    const chunks = encodeCheckpointOrigin(joined.origin);
    expect(chunks.every((c) => c.byteLength <= 2 * 1024 * 1024)).toBe(true);
    const decoded = await Effect.runPromise(decodeCheckpointOrigin(f.genesis, chunks));
    expect(decoded.view.length).toBe(1);
    expect(toHex(decoded.view.head.toBytes())).toBe(toHex(f.genesis.toBytes()));
    const blob = encodeCheckpointOriginBlob(joined.origin);
    const fromBlob = await Effect.runPromise(decodeCheckpointOriginBlob(f.genesis, blob));
    expect(fromBlob.view.length).toBe(1);
  });

  it('chunks >2 MiB snapshots and >256 suffix records within IndexedDB page and count caps', async () => {
    const f = await buildCheckpointedLedger();
    const bigSnapshot = new Uint8Array(2 * 1024 * 1024 + 512 * 1024).fill(0x42);
    const manySuffix = Array.from({ length: 270 }, () => new Uint8Array(256).fill(0x11));
    const chunks = encodeCheckpointOrigin({
      kind: 'checkpoint',
      checkpoint: {
        join: {
          genesis: f.genesis,
          position: 129,
          checkpointRecord: f.records[129]!,
          checkpointHash: f.checkpointHash,
          snapshot: bigSnapshot,
          budget: 130 * 4096,
        },
        offset: 'offset/130',
        suffix: {
          records: manySuffix,
          offset: 'offset/400',
        },
      },
    });
    expect(chunks.length).toBeLessThanOrEqual(256);
    expect(chunks.every((c) => c.byteLength <= 2 * 1024 * 1024)).toBe(true);
  });

  it('account pairing identity uses workspace membershipId without first-use 32 MiB snapshot fetch', async () => {
    const f = await buildCheckpointedLedger();
    let snapshotCalls = 0;
    const requestedStarts: number[] = [];
    const source = LedgerJoinSource.of({
      readRecords: (fromIndex, limit) => {
        requestedStarts.push(fromIndex);
        if (fromIndex > 0) return Effect.fail(new LedgerLogError({}));
        return Effect.succeed({
          records: f.records.slice(0, Math.min(limit, 1)),
          tip: { length: f.records.length, head: f.view.head },
          nextOffset: 'offset/1',
        });
      },
      readSnapshot: () => {
        snapshotCalls++;
        return Effect.fail(new LedgerLogError({ cause: { code: 'oversize' } }));
      },
    });
    const requester = makePortableAccountPairingRequester({
      accountId: 'non-owner-account',
      workspaces: () => [
        {
          workspaceId: 'ws-1',
          name: 'Team',
          genesisHash: toHex(f.genesis.toBytes()),
          membershipId: '22'.repeat(16),
        },
      ],
      history: () => Effect.fail(new Error('legacy history should not run')),
      joinSource: () => source,
      host: () =>
        Effect.succeed({
          workspaceId: 'ws-1',
          genesisHash: toHex(f.genesis.toBytes()),
          pendingPersonalJoin: () => Effect.succeed(null),
          prepareAccountIdentity: (pin) => {
            expect(pin.membershipId).toBe('22'.repeat(16));
            return Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(5),
            });
          },
          acceptAccountHistory: () => Effect.fail(new Error('unused')),
          acceptAccountCheckpoint: () => Effect.void,
        }),
    });
    const [ws] = await Effect.runPromise(requester());
    const id = await Effect.runPromise(ws!.identity());
    expect(id.possessionEvidence).toEqual(f.newDeviceAdmission.evidence);
    expect(snapshotCalls).toBe(0);
    expect(requestedStarts).toEqual([0]);
  });

  it('tightens email first-use readRecords limit to remaining suffix record quota', async () => {
    const f = await buildCheckpointedLedger();
    const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
    const limits: Array<{ from: number; limit: number }> = [];
    const source = LedgerJoinSource.of({
      readRecords: (fromIndex, limit) => {
        limits.push({ from: fromIndex, limit });
        if (fromIndex === 0) {
          return Effect.succeed({
            records: [new Uint8Array(f.records[0]!)],
            tip: { length: f.records.length, head: f.view.head },
            nextOffset: 'offset/1',
          });
        }
        if (fromIndex === 129) {
          return Effect.succeed({
            records: [new Uint8Array(f.records[129]!)],
            tip: { length: f.records.length, head: f.view.head },
            nextOffset: 'offset/130',
          });
        }
        const slice = f.records.slice(fromIndex, fromIndex + Math.min(limit, 1));
        return Effect.succeed({
          records: slice.map((r) => new Uint8Array(r)),
          tip: { length: f.records.length, head: f.view.head },
          nextOffset: `offset/${fromIndex + slice.length}`,
        });
      },
      readSnapshot: (digest) => {
        const bytes = snapshots.get(toHex(digest.toBytes()));
        return bytes ? Effect.succeed(new Uint8Array(bytes)) : Effect.fail(new LedgerLogError({}));
      },
    });
    const joined = await Effect.runPromise(
      joinWorkspaceFromAnchor({
        anchor: { kind: 'first-use', genesis: f.genesis },
      }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, source)))
    );
    expect(joined.view.length).toBe(f.records.length);
    const suffixCalls = limits.filter((c) => c.from > 130);
    expect(suffixCalls.length).toBeGreaterThan(0);
    for (const call of suffixCalls) {
      expect(call.limit).toBeLessThanOrEqual(128 - (call.from - 130));
    }
  });

  it('allows authenticated checkpoint catch-up beyond 256 pages and fails on incomplete catch-up', async () => {
    const f = await buildCheckpointedLedger();
    const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
    const incompleteSource = LedgerJoinSource.of({
      readRecords: (fromIndex, limit) => {
        if (fromIndex >= f.records.length) {
          return Effect.succeed({
            records: [],
            tip: { length: f.records.length + 5, head: f.view.head },
            nextOffset: `offset/${fromIndex}`,
          });
        }
        const slice = f.records.slice(fromIndex, fromIndex + limit);
        return Effect.succeed({
          records: slice.map((r) => new Uint8Array(r)),
          tip: { length: f.records.length + 5, head: f.view.head },
          nextOffset: `offset/${fromIndex + slice.length}`,
        });
      },
      readSnapshot: (digest) => {
        const bytes = snapshots.get(toHex(digest.toBytes()));
        return bytes ? Effect.succeed(new Uint8Array(bytes)) : Effect.fail(new LedgerLogError({}));
      },
    });
    const incomplete = await Effect.runPromise(
      Effect.result(
        joinWorkspaceFromAnchor({
          anchor: {
            kind: 'checkpoint',
            genesis: f.genesis,
            position: 129,
            checkpointHash: f.checkpointHash,
          },
        }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, incompleteSource)))
      )
    );
    expect(Result.isFailure(incomplete)).toBe(true);
  });

  it('catches up post-admissionSigner revocation and propagates terminal activation revocation in account pairing', async () => {
    const f = await buildCheckpointedLedger();
    const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
    const admissionHash = hashRecordBytes(f.admissionRecord);
    const mutableRecords = [...f.records];
    let currentView = f.view;
    const source = LedgerJoinSource.of({
      readRecords: (fromIndex, limit) => {
        const slice = mutableRecords.slice(fromIndex, fromIndex + limit);
        return Effect.succeed({
          records: slice.map((r) => new Uint8Array(r)),
          tip: { length: mutableRecords.length, head: currentView.head },
          nextOffset: `offset/${fromIndex + slice.length}`,
        });
      },
      readSnapshot: (digest) => {
        const bytes = snapshots.get(toHex(digest.toBytes()));
        return bytes ? Effect.succeed(new Uint8Array(bytes)) : Effect.fail(new LedgerLogError({}));
      },
    });
    const requester = makePortableAccountPairingRequester({
      accountId: 'acct1111',
      workspaces: () => [
        { workspaceId: 'ws-1', name: 'Team', genesisHash: toHex(f.genesis.toBytes()) },
      ],
      history: () => Effect.fail(new Error('unused')),
      joinSource: () => source,
      host: () =>
        Effect.succeed({
          workspaceId: 'ws-1',
          genesisHash: toHex(f.genesis.toBytes()),
          pendingPersonalJoin: () => Effect.succeed(null),
          prepareAccountIdentity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(5),
            }),
          acceptAccountHistory: () => Effect.fail(new Error('unused')),
          acceptAccountCheckpoint: () => Effect.void,
        }),
    });
    const [ws] = await Effect.runPromise(requester());
    await Effect.runPromise(ws!.admissionSigner(admissionHash.toBytes()));

    const revokePrepared = ok(
      prepareLedgerCommand(currentView, f.owner.deviceId, {
        _tag: 'RevokeDevice',
        target: f.newDevice.deviceId,
      })
    );
    const revokeSigned = await Effect.runPromise(
      signLedgerRecord(revokePrepared, f.owner.ledgerSigner)
    );
    currentView = await Effect.runPromise(
      extendLedgerEffect(currentView, [revokeSigned], {
        head: hashRecordBytes(revokeSigned),
        length: currentView.length + 1,
      })
    );
    mutableRecords.push(revokeSigned);

    const revokedAccept = await Effect.runPromise(
      Effect.result(
        ws!.acceptHistory(admissionHash.toBytes(), {
          possessionEvidence: f.newDeviceAdmission.evidence,
          credentialHash: new Uint8Array(32).fill(5),
        })
      )
    );
    expect(Result.isFailure(revokedAccept)).toBe(true);

    const terminalRequester = makePortableAccountPairingRequester({
      accountId: 'acct1111',
      workspaces: () => [
        { workspaceId: 'ws-1', name: 'Team', genesisHash: toHex(f.genesis.toBytes()) },
      ],
      history: () => Effect.fail(new Error('unused')),
      joinSource: () => makeMemoryJoinSource(f.records, snapshots),
      host: () =>
        Effect.succeed({
          workspaceId: 'ws-1',
          genesisHash: toHex(f.genesis.toBytes()),
          pendingPersonalJoin: () => Effect.succeed(null),
          prepareAccountIdentity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(5),
            }),
          acceptAccountHistory: () => Effect.fail(new Error('unused')),
          acceptAccountCheckpoint: () => Effect.void,
          activate: () => Effect.fail(new Error('e2ee_device_revoked')),
        }),
    });
    const [ws2] = await Effect.runPromise(terminalRequester());
    const activateFail = await Effect.runPromise(
      Effect.result(
        ws2!.acceptHistory(admissionHash.toBytes(), {
          possessionEvidence: f.newDeviceAdmission.evidence,
          credentialHash: new Uint8Array(32).fill(5),
        })
      )
    );
    expect(Result.isFailure(activateFail)).toBe(true);
  });

  it('unwraps upgrade-required from LedgerLogError instead of mapping to network', async () => {
    const f = await buildCheckpointedLedger();
    const upgradeSource = LedgerJoinSource.of({
      readRecords: (fromIndex, limit) => {
        const slice = f.records.slice(fromIndex, fromIndex + limit);
        return Effect.succeed({
          records: slice.map((r) => new Uint8Array(r)),
          tip: { length: f.records.length, head: f.view.head },
          nextOffset: `offset/${fromIndex + slice.length}`,
        });
      },
      readSnapshot: () => Effect.fail(new LedgerLogError({ cause: { code: 'upgrade-required' } })),
    });
    const failed = await Effect.runPromise(
      Effect.result(
        joinWorkspaceFromAnchor({
          anchor: {
            kind: 'checkpoint',
            genesis: f.genesis,
            position: 129,
            checkpointHash: f.checkpointHash,
          },
        }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, upgradeSource)))
      )
    );
    expect(Result.isFailure(failed)).toBe(true);
    if (Result.isFailure(failed)) {
      expect(failed.failure).toBeInstanceOf(PersonalHostError);
      expect(failed.failure.code).toBe('upgrade-required');
    }
  });

  it('rejects empty catch-up page whose tip.head differs at the same length', async () => {
    const f = await buildCheckpointedLedger();
    const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
    const bogusHead = ok(Bytes.recordHash(new Uint8Array(32).fill(0x99)));
    const forgedTipSource = LedgerJoinSource.of({
      readRecords: (fromIndex, limit) => {
        if (fromIndex >= f.records.length) {
          return Effect.succeed({
            records: [],
            tip: { length: f.records.length, head: bogusHead },
            nextOffset: `offset/${fromIndex}`,
          });
        }
        const slice = f.records.slice(fromIndex, fromIndex + limit);
        return Effect.succeed({
          records: slice.map((r) => new Uint8Array(r)),
          tip: { length: f.records.length, head: bogusHead },
          nextOffset: `offset/${fromIndex + slice.length}`,
        });
      },
      readSnapshot: (digest) => {
        const bytes = snapshots.get(toHex(digest.toBytes()));
        return bytes ? Effect.succeed(new Uint8Array(bytes)) : Effect.fail(new LedgerLogError({}));
      },
    });
    const failedJoin = await Effect.runPromise(
      Effect.result(
        joinWorkspaceFromAnchor({
          anchor: {
            kind: 'checkpoint',
            genesis: f.genesis,
            position: 129,
            checkpointHash: f.checkpointHash,
          },
        }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, forgedTipSource)))
      )
    );
    expect(Result.isFailure(failedJoin)).toBe(true);

    const admissionHash = hashRecordBytes(f.admissionRecord);
    let forgeNextTip = false;
    const retrySource = LedgerJoinSource.of({
      readRecords: (fromIndex, limit) => {
        if (forgeNextTip && fromIndex >= f.records.length) {
          return Effect.succeed({
            records: [],
            tip: { length: f.records.length, head: bogusHead },
            nextOffset: `offset/${fromIndex}`,
          });
        }
        const slice = f.records.slice(fromIndex, fromIndex + limit);
        return Effect.succeed({
          records: slice.map((r) => new Uint8Array(r)),
          tip: { length: f.records.length, head: f.view.head },
          nextOffset: `offset/${fromIndex + slice.length}`,
        });
      },
      readSnapshot: (digest) => {
        const bytes = snapshots.get(toHex(digest.toBytes()));
        return bytes ? Effect.succeed(new Uint8Array(bytes)) : Effect.fail(new LedgerLogError({}));
      },
    });
    const requester = makePortableAccountPairingRequester({
      accountId: 'acct1111',
      workspaces: () => [
        { workspaceId: 'ws-1', name: 'Team', genesisHash: toHex(f.genesis.toBytes()) },
      ],
      history: () => Effect.fail(new Error('unused')),
      joinSource: () => retrySource,
      host: () =>
        Effect.succeed({
          workspaceId: 'ws-1',
          genesisHash: toHex(f.genesis.toBytes()),
          pendingPersonalJoin: () => Effect.succeed(null),
          prepareAccountIdentity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(5),
            }),
          acceptAccountHistory: () => Effect.fail(new Error('unused')),
          acceptAccountCheckpoint: () => Effect.void,
        }),
    });
    const [ws] = await Effect.runPromise(requester());
    await Effect.runPromise(ws!.admissionSigner(admissionHash.toBytes()));
    forgeNextTip = true;
    const failedRetry = await Effect.runPromise(
      Effect.result(
        ws!.acceptHistory(admissionHash.toBytes(), {
          possessionEvidence: f.newDeviceAdmission.evidence,
          credentialHash: new Uint8Array(32).fill(5),
        })
      )
    );
    expect(Result.isFailure(failedRetry)).toBe(true);
  });

  it('propagates local-evidence-conflict from account pairing activation instead of marking joined', async () => {
    const f = await buildCheckpointedLedger();
    const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
    const admissionHash = hashRecordBytes(f.admissionRecord);
    const requester = makePortableAccountPairingRequester({
      accountId: 'acct1111',
      workspaces: () => [
        { workspaceId: 'ws-1', name: 'Team', genesisHash: toHex(f.genesis.toBytes()) },
      ],
      history: () => Effect.fail(new Error('unused')),
      joinSource: () => makeMemoryJoinSource(f.records, snapshots),
      host: () =>
        Effect.succeed({
          workspaceId: 'ws-1',
          genesisHash: toHex(f.genesis.toBytes()),
          pendingPersonalJoin: () => Effect.succeed(null),
          prepareAccountIdentity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(5),
            }),
          acceptAccountHistory: () => Effect.fail(new Error('unused')),
          acceptAccountCheckpoint: () => Effect.void,
          activate: () => Effect.fail(new Error('e2ee_local-evidence-conflict')),
        }),
    });
    const [ws] = await Effect.runPromise(requester());
    const outcome = await Effect.runPromise(
      Effect.result(
        ws!.acceptHistory(admissionHash.toBytes(), {
          possessionEvidence: f.newDeviceAdmission.evidence,
          credentialHash: new Uint8Array(32).fill(5),
        })
      )
    );
    expect(Result.isFailure(outcome)).toBe(true);
  });

  it('replayedMemberAdmission requires tag 1 to be replayed after the recovery anchor', async () => {
    const f = await buildCheckpointedLedger();
    const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
    const joinedAfter = await Effect.runPromise(
      joinWorkspaceFromAnchor({
        anchor: {
          kind: 'checkpoint',
          genesis: f.genesis,
          position: 129,
          checkpointHash: f.checkpointHash,
        },
      }).pipe(
        Effect.provide(Layer.succeed(LedgerJoinSource, makeMemoryJoinSource(f.records, snapshots)))
      )
    );
    const admitOp = f.records
      .map((rec) => ok(decodeRecord(rec)).body)
      .find((body) => body.type === 'ordinary' && body.operation.type === 'admitMember');
    if (!admitOp || admitOp.type !== 'ordinary' || admitOp.operation.type !== 'admitMember') {
      throw new Error('expected admitMember record in fixture');
    }
    const { keyBundle } = admitOp.operation.request;
    const expected = {
      requestId: admitOp.operation.request.requestId,
      userId: admitOp.operation.request.userId,
      controlPublicKey: keyBundle.controlPublicKey,
      signingPublicKey: keyBundle.signingPublicKey,
      encryptionPublicKey: keyBundle.encryptionPublicKey,
      transportPublicKey: keyBundle.transportPublicKey,
    };
    expect(replayedMemberAdmission(joinedAfter, expected)).toBe(false);
    const joinedBefore = {
      view: f.view,
      origin: {
        kind: 'genesis' as const,
        record: f.records[0]!,
        suffix: { records: f.records.slice(1), offset: `offset/${f.records.length}` },
      },
    };
    expect(replayedMemberAdmission(joinedBefore, expected)).toBe(true);
    const checkpointBeforeAdmission = {
      view: f.view,
      origin: {
        kind: 'genesis' as const,
        record: f.records[0]!,
        suffix: {
          records: [f.records[129]!, ...f.records.slice(1)],
          offset: `offset/${f.records.length}`,
        },
      },
    };
    expect(replayedMemberAdmission(checkpointBeforeAdmission, expected)).toBe(false);
  });

  it('personalLedgerControl clamps high-position checkpoint feed budget within LedgerFeed limits', async () => {
    const { personalLedgerControl } = await import('../src/ledger');
    const {
      LedgerFeedSource,
      LedgerFeedStore,
      LedgerLog,
      LedgerPinStore,
      SubmissionJournal,
      WorkspaceScope,
    } = await import('@lody/e2ee-core/services');
    const f = await buildCheckpointedLedger();
    const approval = {
      kind: 'checkpoint' as const,
      offer: {
        version: 1 as const,
        workspaceId: 'ws-high-pos',
        genesisHash: toHex(f.genesis.toBytes()),
        genesisRecordHex: toHex(f.records[0]!),
        endorser: '00'.repeat(32),
        membershipId: '01'.repeat(16),
        pairingSessionId: '02'.repeat(16),
        expiresAt: 1_900_000_000_000,
      },
      view: f.view,
      origin: {
        kind: 'checkpoint' as const,
        checkpoint: {
          join: {
            genesis: f.genesis,
            position: 129,
            checkpointRecord: f.records[129]!,
            checkpointHash: f.checkpointHash,
            snapshot: f.snapshotBytes,
            budget: 245_101 * 4096,
          },
          offset: 'offset/130',
          suffix: { records: f.records.slice(130), offset: `offset/${f.records.length}` },
        },
      },
    };
    let stored: {
      origin: Uint8Array;
      originCount: number;
      tail: { head: Uint8Array; count: number; offset: string };
      records: Uint8Array[];
    } | null = null;
    const layer = personalLedgerControl({ approval }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(WorkspaceScope, { genesis: f.genesis }),
          Layer.succeed(LedgerPinStore, {
            read: () => Effect.succeed(null),
            write: () => Effect.void,
            upgradeRequired: {
              read: () => Effect.succeed(null),
              record: () => Effect.void,
              clear: () => Effect.void,
            },
          }),
          Layer.succeed(LedgerLog, {
            read: () =>
              Effect.succeed({
                records: [],
                checkpoint: { head: f.view.head, length: f.view.length },
              }),
            appendCas: () => Effect.void,
          } as never),
          Layer.succeed(SubmissionJournal, {} as never),
          Layer.succeed(LedgerFeedStore, {
            tail: () => Effect.succeed(stored ? stored.tail : null),
            load: () => Effect.succeed(stored),
            initialize: (
              origin: Uint8Array,
              originCount: number,
              tail: { head: Uint8Array; count: number; offset: string }
            ) =>
              Effect.sync(() => {
                stored = { origin, originCount, tail, records: [] };
              }),
            append: () => Effect.void,
          } as never),
          Layer.succeed(LedgerFeedSource, {
            readAfter: () =>
              Effect.succeed({
                requestOffset: `offset/${f.records.length}`,
                nextOffset: `offset/${f.records.length}`,
                records: [],
                upToDate: true,
              }),
          })
        )
      )
    );
    await Effect.runPromise(Effect.scoped(Layer.build(layer)));
  });

  it('extendLedgerChunked replays suffixes across multiple byte-capped batches without oversize', async () => {
    const { extendLedgerChunked } = await import('../src/checkpoint-join');
    const { verifyLedgerEffect } = await import('@lody/e2ee-core/protocol');
    const f = await buildCheckpointedLedger();
    const genesisView = await Effect.runPromise(
      verifyLedgerEffect({
        anchor: f.genesis,
        records: [f.records[0]!],
        checkpoint: { head: hashRecordBytes(f.records[0]!), length: 1 },
      })
    );
    const replayed = await Effect.runPromise(
      extendLedgerChunked(genesisView, f.records.slice(1), 4096)
    );
    expect(replayed.length).toBe(f.view.length);
    expect(toHex(replayed.head.toBytes())).toBe(toHex(f.view.head.toBytes()));
  }, 30_000);

  it('rejects position-0 checkpoint anchor when checkpointHash does not match genesis', async () => {
    const { Cause } = await import('effect');
    const f = await buildCheckpointedLedger();
    const wrongHash = ok(Bytes.recordHash(new Uint8Array(32).fill(0xee)));
    const exit = await Effect.runPromiseExit(
      joinWorkspaceFromAnchor({
        anchor: { kind: 'checkpoint', genesis: f.genesis, position: 0, checkpointHash: wrongHash },
      }).pipe(
        Effect.provide(Layer.succeed(LedgerJoinSource, makeMemoryJoinSource(f.records, new Map())))
      )
    );
    expect(exit._tag).toBe('Failure');
    if (exit._tag === 'Failure') {
      const err = Cause.squash(exit.cause);
      expect((err as { code?: string }).code).toBe('conflict');
    }
  });

  it('propagates transient activation errors in account pairing instead of marking joined', async () => {
    const f = await buildCheckpointedLedger();
    const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
    const joinSource = makeMemoryJoinSource(f.records, snapshots);
    const membershipId = '01'.repeat(16);
    const requester = makePortableAccountPairingRequester({
      accountId: 'acct1111',
      workspaces: () => [
        {
          workspaceId: 'ws-transient',
          name: 'Team',
          genesisHash: toHex(f.genesis.toBytes()),
          membershipId,
        },
      ],
      history: () => Effect.fail(new Error('unexpected legacy history call')),
      joinSource: () => joinSource,
      host: () =>
        Effect.succeed({
          workspaceId: 'ws-transient',
          genesisHash: toHex(f.genesis.toBytes()),
          pendingPersonalJoin: () => Effect.succeed(null),
          prepareAccountIdentity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(2),
            }),
          acceptAccountHistory: () => Effect.fail(new Error('unexpected legacy accept')),
          acceptAccountCheckpoint: () => Effect.void,
          activate: () => Effect.fail(new Error('e2ee_network_unavailable')),
        }),
    });
    const list = await Effect.runPromise(requester());
    const admissionHash = hashRecordBytes(f.admissionRecord).toBytes();
    const exit = await Effect.runPromiseExit(
      list[0]!.acceptHistory(admissionHash, {
        possessionEvidence: f.newDeviceAdmission.evidence,
        credentialHash: new Uint8Array(32).fill(2),
      })
    );
    expect(exit._tag).toBe('Failure');
  });

  it('personalLedgerControl aligns LedgerFeed suffix budget above 16384 records for checkpoint joins', async () => {
    const { personalLedgerControl } = await import('../src/ledger');
    const {
      LedgerFeedSource,
      LedgerFeedStore,
      LedgerLog,
      LedgerPinStore,
      SubmissionJournal,
      WorkspaceScope,
    } = await import('@lody/e2ee-core/services');
    const f = await buildCheckpointedLedger();
    const bigSuffix = Array.from({ length: 16_385 }, () => new Uint8Array(16).fill(1));
    const approval = {
      kind: 'checkpoint' as const,
      offer: {
        version: 1 as const,
        workspaceId: 'ws-big-suffix',
        genesisHash: toHex(f.genesis.toBytes()),
        genesisRecordHex: toHex(f.records[0]!),
        endorser: toHex(f.owner.raw),
        membershipId: '01'.repeat(16),
        pairingSessionId: 'aa'.repeat(16),
      },
      view: f.view,
      origin: {
        kind: 'checkpoint' as const,
        checkpoint: {
          join: {
            genesis: f.genesis,
            position: 129,
            checkpointRecord: f.records[129]!,
            checkpointHash: f.checkpointHash,
            snapshot: f.snapshotBytes,
            budget: 130 * 4096,
          },
          offset: 'offset/130',
          suffix: { records: bigSuffix, offset: 'offset/16515' },
        },
      },
    };
    const layer = personalLedgerControl({ approval }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(WorkspaceScope, { genesis: f.genesis }),
          Layer.succeed(LedgerPinStore, {
            read: () => Effect.succeed(null),
            write: () => Effect.void,
            upgradeRequired: {
              read: () => Effect.succeed(null),
              record: () => Effect.void,
              clear: () => Effect.void,
            },
          }),
          Layer.succeed(LedgerLog, {
            read: () =>
              Effect.succeed({
                records: [],
                checkpoint: { head: f.view.head, length: f.view.length },
              }),
            appendCas: () => Effect.void,
          } as never),
          Layer.succeed(SubmissionJournal, {} as never),
          Layer.succeed(LedgerFeedStore, {
            tail: () => Effect.succeed(null),
            load: () => Effect.succeed(null),
            initialize: () => Effect.void,
            append: () => Effect.void,
          } as never),
          Layer.succeed(LedgerFeedSource, {
            readAfter: () =>
              Effect.succeed({
                requestOffset: 'offset/16515',
                nextOffset: 'offset/16515',
                records: [],
                upToDate: true,
              }),
          })
        )
      )
    );
    const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(layer)));
    expect(exit._tag).toBe('Failure');
    if (exit._tag === 'Failure') {
      expect(String(exit.cause)).not.toContain('read-too-large');
    }
  });

  it('re-pairing after device revocation ignores historical joined pairing record and submits a new request', async () => {
    const { makeAutomaticPairingRuntime } = await import('../src/automatic-pairing-runtime');
    const { encodePairingSecret } = await import('@lody/e2ee-core/protocol');
    const validPairingString = ok(encodePairingSecret(new Uint8Array(16).fill(0x66)));
    const genesisHash = 'cc'.repeat(32);
    let submitCalls = 0;
    const auto = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [{ workspaceId: 'ws-revoked', name: 'Revoked', genesisHash }],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: (cause) =>
        String(cause).includes('e2ee_device_revoked') ? 'e2ee_device_revoked' : null,
      crypto: globalThis.crypto,
      run: Effect.runPromise,
      runtime: {
        status: async () => {
          throw new Error('e2ee_device_revoked');
        },
        accountPairingRequest: async () => ({
          lookupId: '00'.repeat(16),
          direction: 'requester-shows',
          pairingString: null,
          expiresAt: Date.now() - 60_000,
          status: 'joined',
          workspaces: [
            { workspaceId: 'ws-revoked', name: 'Revoked', state: 'joined', approval: 'approved' },
          ],
        }),
        requestAccountPairing: async (opts?: { expiresAt?: number }) => {
          submitCalls++;
          return {
            lookupId: 'ff'.repeat(16),
            direction: 'requester-shows',
            pairingString: validPairingString,
            expiresAt: opts?.expiresAt ?? Date.now() + 60_000,
            status: 'waiting',
            workspaces: [
              { workspaceId: 'ws-revoked', name: 'Revoked', state: 'pending', approval: 'waiting' },
            ],
          };
        },
      } as never,
      relay: {
        exchange: (req: Record<string, unknown>) =>
          Effect.succeed({ ...req, state: 'pending' as const }),
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
      } as never,
    });
    const first = await auto.startAutomaticPairing('ws-revoked');
    expect(first.phase).toBe('revoked');
    expect(submitCalls).toBe(0);

    const repair = await auto.startAutomaticPairing('ws-revoked');
    expect(repair.phase).toBe('waiting');
    expect(submitCalls).toBe(1);
  });

  it('cancels offline without network I/O and settles lost-secret requests locally on cold restart', async () => {
    const { makeAccountPairing } = await import('../src/account-pairing');
    const f = await buildCheckpointedLedger();
    const terminal = new Map<string, 'approved' | 'declined' | 'expired' | 'cancelled'>();
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: string;
      expiresAt: number;
    }[] = [];
    const joined = new Map<string, Set<string>>();
    const store = {
      terminal: (id: string) => Effect.succeed(terminal.get(id) ?? null),
      settle: (
        id: string,
        _role: 'requester' | 'approver',
        state: 'approved' | 'declined' | 'expired' | 'cancelled'
      ) =>
        Effect.sync(() => {
          if (!terminal.has(id)) terminal.set(id, state);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (record: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(record);
        }),
      joined: (id: string) => Effect.succeed(new Set(joined.get(id) ?? [])),
      addJoined: (id: string, wsId: string) =>
        Effect.sync(() => {
          const set = joined.get(id) ?? new Set<string>();
          set.add(wsId);
          joined.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      putApprovedRequest: () => Effect.void,
      admission: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      deleteAdmission: () => Effect.void,
      admissionCount: () => Effect.succeed(0),
    };
    let offline = false;
    let nowMs = 1_700_000_000_000;
    const pairing = makeAccountPairing({
      store,
      account: 'acct1111',
      deviceName: 'Offline Device',
      now: () => nowMs,
      relay: {
        submit: () =>
          offline
            ? Effect.fail(new Error('offline'))
            : Effect.succeed({
                requestId: 'req-1',
                status: 'pending' as const,
                deviceName: 'Offline Device',
                approximateLocation: null,
                requestedAt: nowMs,
                expiresAt: nowMs + 60_000,
              }),
        read: () => Effect.fail(new Error('offline')),
        decline: () => Effect.fail(new Error('offline')),
        publish: () => Effect.fail(new Error('offline')),
        claim: () => Effect.fail(new Error('offline')),
      },
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        offline
          ? Effect.fail(new Error('offline'))
          : Effect.succeed([
              {
                workspaceId: 'ws-a',
                name: 'Workspace A',
                genesis: f.genesis.toBytes(),
                identity: () =>
                  Effect.succeed({
                    possessionEvidence: f.newDeviceAdmission.evidence,
                    credentialHash: new Uint8Array(32).fill(1),
                  }),
                admissionSigner: () => Effect.fail(new Error('offline')),
                acceptHistory: () => Effect.fail(new Error('offline')),
              },
            ]),
    });

    const first = await Effect.runPromise(pairing.requestAccountPairing({}));
    expect(first.status).toBe('waiting');

    offline = true;
    await Effect.runPromise(pairing.cancelAccountPairing({ expectedLookupId: first.lookupId! }));
    expect(terminal.get(first.lookupId!)).toBe('cancelled');

    offline = false;
    const second = await Effect.runPromise(pairing.requestAccountPairing({}));
    expect(second.status).toBe('waiting');

    offline = true;
    const restarted = makeAccountPairing({
      store,
      account: 'acct1111',
      deviceName: 'Offline Device',
      now: () => nowMs,
      relay: {
        submit: () => Effect.fail(new Error('offline')),
        read: () => Effect.fail(new Error('offline')),
        decline: () => Effect.fail(new Error('offline')),
        publish: () => Effect.fail(new Error('offline')),
        claim: () => Effect.fail(new Error('offline')),
      },
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () => Effect.fail(new Error('offline')),
    });
    const settled = await Effect.runPromise(restarted.accountPairingRequest());
    expect(settled?.status).toBe('expired');
    expect(terminal.get(second.lookupId!)).toBe('expired');
  });

  it('isolates single-workspace upgrade-required from healthy siblings and recovers after upgrade', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const f = await buildCheckpointedLedger();
    const genesisA = f.genesis.toBytes();
    const genesisB = new Uint8Array(32).fill(0xbb);
    const terminal = new Map<string, 'approved' | 'declined' | 'expired' | 'cancelled'>();
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: string;
      expiresAt: number;
    }[] = [];
    const joined = new Map<string, Set<string>>();
    const store = {
      terminal: (id: string) => Effect.succeed(terminal.get(id) ?? null),
      settle: (
        id: string,
        _role: 'requester' | 'approver',
        state: 'approved' | 'declined' | 'expired' | 'cancelled'
      ) =>
        Effect.sync(() => {
          if (!terminal.has(id)) terminal.set(id, state);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (record: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(record);
        }),
      joined: (id: string) => Effect.succeed(new Set(joined.get(id) ?? [])),
      addJoined: (id: string, wsId: string) =>
        Effect.sync(() => {
          const set = joined.get(id) ?? new Set<string>();
          set.add(wsId);
          joined.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      putApprovedRequest: () => Effect.void,
      admission: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      deleteAdmission: () => Effect.void,
      admissionCount: () => Effect.succeed(0),
    };
    const nowMs = 1_700_000_000_000;
    let upgraded = false;
    let currentApproval: { approvalHex: string; approvalTagHex: string } | null = null;
    const makeRequester = () =>
      makeAccountPairing({
        store,
        account: 'acct1111',
        deviceName: 'Test Device',
        now: () => nowMs,
        relay: {
          submit: () =>
            Effect.succeed({
              requestId: 'req-1',
              status: 'pending' as const,
              deviceName: 'Test Device',
              approximateLocation: null,
              requestedAt: nowMs,
              expiresAt: nowMs + 60_000,
            }),
          read: () => Effect.succeed(null),
          decline: () => Effect.void,
          publish: () => Effect.void,
          claim: () =>
            Effect.succeed(
              currentApproval
                ? {
                    status: 'approved' as const,
                    approvals: [
                      {
                        ...currentApproval,
                        invitations: [],
                        publishedAt: nowMs,
                      },
                    ],
                  }
                : null
            ),
        },
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: () =>
          Effect.succeed([
            {
              workspaceId: 'ws-a',
              name: 'Workspace A',
              genesis: genesisA,
              identity: () =>
                Effect.succeed({
                  possessionEvidence: f.newDeviceAdmission.evidence,
                  credentialHash: new Uint8Array(32).fill(1),
                }),
              admissionSigner: () => Effect.succeed(f.owner.deviceId.toBytes()),
              acceptHistory: () =>
                upgraded
                  ? Effect.void
                  : Effect.fail(
                      Object.assign(new Error('e2ee_upgrade-required'), {
                        code: 'upgrade-required',
                      })
                    ),
            },
            {
              workspaceId: 'ws-b',
              name: 'Workspace B',
              genesis: genesisB,
              identity: () =>
                Effect.succeed({
                  possessionEvidence: f.newDeviceAdmission.evidence,
                  credentialHash: new Uint8Array(32).fill(2),
                }),
              admissionSigner: () => Effect.succeed(f.owner.deviceId.toBytes()),
              acceptHistory: () => Effect.void,
            },
          ]),
      });

    const pairing = makeRequester();
    const req = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(req.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const { decodePairingRequest, pairingRequestDigest } = await import('@lody/e2ee-core/protocol');
    const decoded = ok(decodePairingRequest(requests[0]!.request));
    const approval = pairingApprovalOf(ok(pairingRequestDigest(decoded)), [
      { genesis: genesisA, approver: f.owner.deviceId.toBytes(), record: f.records.at(-1)! },
      { genesis: genesisB, approver: f.owner.deviceId.toBytes(), record: f.records.at(-1)! },
    ]);
    currentApproval = {
      approvalHex: toHex(ok(encodePairingApproval(approval))),
      approvalTagHex: toHex(ok(pairingApprovalTag(keys, approval))),
    };

    const polled = await Effect.runPromise(pairing.accountPairingRequest());
    expect(polled?.status).toBe('upgrade-required');
    expect(polled?.workspaces.find((w) => w.workspaceId === 'ws-b')?.state).toBe('joined');
    expect(polled?.workspaces.find((w) => w.workspaceId === 'ws-a')?.upgradeRequired).toBe(true);

    upgraded = true;
    const afterUpgrade = makeRequester();
    const req2 = await Effect.runPromise(
      afterUpgrade.requestAccountPairing({ workspaceId: 'ws-a' })
    );
    expect(req2.status).toBe('waiting');
    const secret2 = ok(parsePairingString(req2.pairingString!));
    const keys2 = ok(derivePairingKeys(secret2));
    const decoded2 = ok(decodePairingRequest(requests.at(-1)!.request));
    const approval2 = pairingApprovalOf(ok(pairingRequestDigest(decoded2)), [
      { genesis: genesisA, approver: f.owner.deviceId.toBytes(), record: f.records.at(-1)! },
    ]);
    currentApproval = {
      approvalHex: toHex(ok(encodePairingApproval(approval2))),
      approvalTagHex: toHex(ok(pairingApprovalTag(keys2, approval2))),
    };
    const polled2 = await Effect.runPromise(afterUpgrade.accountPairingRequest());
    expect(polled2?.status).toBe('joined');
    expect(polled2?.workspaces.find((w) => w.workspaceId === 'ws-a')?.state).toBe('joined');
  });

  it('re-pairing a retained device on a large checkpointed workspace uses O(1) checkpoint join instead of genesis replay', async () => {
    const f = await buildCheckpointedLedger();
    const genesisHex = toHex(f.genesis.toBytes());
    const readIndices: number[] = [];
    let snapshotReads = 0;
    const source: LedgerJoinSource['Service'] = {
      readRecords: (fromIndex, limit) =>
        Effect.sync(() => {
          readIndices.push(fromIndex);
          const slice = f.records.slice(fromIndex, fromIndex + limit);
          return {
            records: slice.map((r) => new Uint8Array(r)),
            tip: { length: f.records.length, head: f.view.head },
            nextOffset: `offset/${fromIndex + slice.length}`,
          };
        }),
      readSnapshot: () =>
        Effect.sync(() => {
          snapshotReads++;
          return new Uint8Array(f.snapshotBytes);
        }),
    };
    let receivedViewLength = 0;
    const requester = makePortableAccountPairingRequester({
      accountId: 'acct1111',
      workspaces: () => [{ workspaceId: 'ws-big', name: 'Big', genesisHash: genesisHex }],
      history: () => Effect.die('unused'),
      joinSource: () => source,
      host: () =>
        Effect.succeed({
          workspaceId: 'ws-big',
          genesisHash: genesisHex,
          deviceCredential: () => Effect.succeed('retained-device-cred'),
          pendingPersonalJoin: () => Effect.succeed(null),
          prepareAccountIdentity: (pin) => {
            receivedViewLength = pin.verifiedView?.length ?? 0;
            return Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(3),
            });
          },
          acceptAccountHistory: () => Effect.die('unused'),
        }),
    });

    const [ws] = await Effect.runPromise(requester());
    await Effect.runPromise(ws!.identity());
    expect(snapshotReads).toBe(1);
    expect(receivedViewLength).toBe(f.records.length);
    expect(readIndices.some((index) => index > 0 && index < 129)).toBe(false);
  });

  it('makeIndexedDbAccountPairingStore retries after a transient open failure', async () => {
    const { makeIndexedDbAccountPairingStore } = await import('../src/account-pairing-browser');
    let attempts = 0;
    const flakyIdb = {
      open: () => {
        attempts++;
        const fakeReq: Record<string, unknown> = { error: new Error('transient blocked') };
        queueMicrotask(() => {
          (fakeReq.onblocked as (() => void) | undefined)?.();
        });
        return fakeReq as unknown as IDBOpenDBRequest;
      },
    } as unknown as IDBFactory;

    const store = makeIndexedDbAccountPairingStore({
      accountId: `acct-retry-${Date.now()}`,
      indexedDB: flakyIdb,
    });
    const first = await Effect.runPromise(Effect.result(store.terminal('aa'.repeat(16))));
    expect(Result.isFailure(first)).toBe(true);
    const second = await Effect.runPromise(Effect.result(store.terminal('aa'.repeat(16))));
    expect(Result.isFailure(second)).toBe(true);
    expect(attempts).toBe(2);
    store.close();
  });

  it('first-use catch-up auto-reanchors across a 129*(k+1) checkpoint boundary and joinWorkspaceFromAdmission probes forward on concurrent append', async () => {
    const f = await buildCheckpointedLedger();
    const allRecords = [...f.records];
    let curView = f.view;
    const dummyMember = ok(Bytes.membershipId(new Uint8Array(16).fill(2)));
    const dummyMemberHex = toHex(dummyMember.toBytes());
    while (allRecords.length < 262) {
      const prefix = await Effect.runPromise(signWriterPrefix(curView, f.owner.ledgerSigner));
      if (prefix) {
        allRecords.push(prefix);
        curView = ok(
          extendLedger(curView, [prefix], {
            head: hashRecordBytes(prefix),
            length: allRecords.length,
          })
        );
      }
      if (allRecords.length >= 262) break;
      const currentRole = curView.inspectState().members.get(dummyMemberHex)?.role;
      const prepared = ok(
        prepareLedgerCommand(curView, f.owner.deviceId, {
          _tag: 'SetRole',
          membershipId: dummyMember,
          role: currentRole === 'admin' ? 'member' : 'admin',
        })
      );
      const signed = await Effect.runPromise(signLedgerRecord(prepared, f.owner.ledgerSigner));
      allRecords.push(signed);
      curView = ok(
        extendLedger(curView, [signed], {
          head: hashRecordBytes(signed),
          length: allRecords.length,
        })
      );
    }
    const view129 = ok(
      verifyLedger({
        anchor: f.genesis,
        records: allRecords.slice(0, 129),
        checkpoint: { head: hashRecordBytes(allRecords[128]!), length: 129 },
      })
    );
    const snap129 = ok(buildSnapshotArchive(view129));
    const view258 = ok(
      verifyLedger({
        anchor: f.genesis,
        records: allRecords.slice(0, 258),
        checkpoint: { head: hashRecordBytes(allRecords[257]!), length: 258 },
      })
    );
    const snap258 = ok(buildSnapshotArchive(view258));
    const snapshots = new Map<string, Uint8Array>([
      [toHex(snap129.stateDigest), snap129.snapshotBytes],
      [toHex(snap258.stateDigest), snap258.snapshotBytes],
    ]);

    // 1. first-use starts while tip is 132 (checkpoint 129), then ledger advances to 262 (past checkpoint 258).
    let visibleTipLength = 132;
    let firstUseReads = 0;
    const growingSource = LedgerJoinSource.of({
      readRecords: (fromIndex, limit) => {
        firstUseReads++;
        if (firstUseReads >= 3) visibleTipLength = allRecords.length;
        const slice = allRecords.slice(fromIndex, Math.min(visibleTipLength, fromIndex + limit));
        return Effect.succeed({
          records: slice.map((r) => new Uint8Array(r)),
          tip: {
            length: visibleTipLength,
            head: hashRecordBytes(allRecords[visibleTipLength - 1]!),
          },
          nextOffset: `offset/${fromIndex + slice.length}`,
        });
      },
      readSnapshot: (digest) => {
        const bytes = snapshots.get(toHex(digest.toBytes()));
        return bytes ? Effect.succeed(new Uint8Array(bytes)) : Effect.fail(new LedgerLogError({}));
      },
    });
    const reanchored = await Effect.runPromise(
      joinWorkspaceFromAnchor({
        anchor: { kind: 'first-use', genesis: f.genesis },
      }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, growingSource)))
    );
    expect(reanchored.view.length).toBe(allRecords.length);
    expect(reanchored.view.head.equals(hashRecordBytes(allRecords.at(-1)!))).toBe(true);

    // 2. joinWorkspaceFromAdmission sees tip=260 on first read, then tip=262 (admission at 261) on next read.
    const admissionHash = hashRecordBytes(allRecords[261]!);
    let admissionCalls = 0;
    const requestedStarts: number[] = [];
    const concurrentAdmissionSource = LedgerJoinSource.of({
      readRecords: (fromIndex, limit) => {
        admissionCalls++;
        requestedStarts.push(fromIndex);
        const currentLength = admissionCalls === 1 ? 260 : allRecords.length;
        const slice = allRecords.slice(fromIndex, Math.min(currentLength, fromIndex + limit));
        return Effect.succeed({
          records: slice.map((r) => new Uint8Array(r)),
          tip: {
            length: currentLength,
            head: hashRecordBytes(allRecords[currentLength - 1]!),
          },
          nextOffset: `offset/${fromIndex + slice.length}`,
        });
      },
      readSnapshot: (digest) => {
        const bytes = snapshots.get(toHex(digest.toBytes()));
        return bytes ? Effect.succeed(new Uint8Array(bytes)) : Effect.fail(new LedgerLogError({}));
      },
    });
    const joinedAdmission = await Effect.runPromise(
      joinWorkspaceFromAdmission({
        genesis: f.genesis,
        admissionRecordHash: admissionHash,
      }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, concurrentAdmissionSource)))
    );
    expect(joinedAdmission.view.length).toBe(allRecords.length);
    // Forward probe must find record 261 without scanning back to checkpoint 129.
    expect(requestedStarts).not.toContain(129);
  }, 60_000);

  it('deduplicates readRecords across joinWorkspaceFromAdmission and skips redundant trailing probe at tip', async () => {
    const f = await buildCheckpointedLedger();
    const snapshots = new Map<string, Uint8Array>([
      [toHex(f.stateDigest.toBytes()), f.snapshotBytes],
    ]);
    const calls: Array<{ fromIndex: number; limit: number }> = [];
    const source = LedgerJoinSource.of({
      readRecords: (fromIndex, limit) => {
        calls.push({ fromIndex, limit });
        const slice = f.records.slice(fromIndex, Math.min(f.records.length, fromIndex + limit));
        return Effect.succeed({
          records: slice.map((r) => new Uint8Array(r)),
          tip: { length: f.records.length, head: f.view.head },
          nextOffset: `offset/${fromIndex + slice.length}`,
        });
      },
      readSnapshot: (digest) => {
        const bytes = snapshots.get(toHex(digest.toBytes()));
        return bytes ? Effect.succeed(new Uint8Array(bytes)) : Effect.fail(new LedgerLogError({}));
      },
    });

    const joined = await Effect.runPromise(
      joinWorkspaceFromAdmission({
        genesis: f.genesis,
        admissionRecordHash: hashRecordBytes(f.admissionRecord),
      }).pipe(Effect.provide(Layer.succeed(LedgerJoinSource, source)))
    );

    expect(joined.view.length).toBe(f.records.length);
    expect(joined.view.head.equals(f.view.head)).toBe(true);
    expect(joined.origin.kind).toBe('checkpoint');
    if (joined.origin.kind === 'checkpoint') {
      expect(joined.origin.checkpoint.offset).toBe('offset/130');
      expect(joined.origin.checkpoint.suffix?.offset).toBe(`offset/${f.records.length}`);
    }
    expect(calls).toEqual([
      { fromIndex: 0, limit: 1 },
      { fromIndex: 129, limit: f.records.length - 129 },
      { fromIndex: 129, limit: 2 },
      { fromIndex: 129, limit: 1 },
    ]);

    const { LedgerFeed } = await import('@lody/e2ee-core');
    const { LedgerFeedSource, LedgerFeedStore, LedgerPinStore, WorkspaceScope } =
      await import('@lody/e2ee-core/services');
    let stored: {
      origin: Uint8Array;
      originCount: number;
      tail: { head: Uint8Array; count: number; offset: string };
      records: Uint8Array[];
    } | null = null;
    const feedState = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const feed = yield* LedgerFeed;
          return yield* feed.current();
        }).pipe(
          Effect.provide(
            LedgerFeed.layer({
              origin: joined.origin,
              expected: { head: joined.view.head, length: joined.view.length },
              budget: { maxRecords: 1000, maxBytes: 10 * 1024 * 1024 },
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(WorkspaceScope, { genesis: f.genesis }),
                  Layer.succeed(LedgerFeedStore, {
                    tail: () => Effect.succeed(stored ? stored.tail : null),
                    load: () => Effect.succeed(stored),
                    initialize: (
                      origin: Uint8Array,
                      originCount: number,
                      tail: { head: Uint8Array; count: number; offset: string }
                    ) =>
                      Effect.sync(() => {
                        stored = { origin, originCount, tail, records: [] };
                      }),
                    append: () => Effect.void,
                  } as never),
                  Layer.succeed(LedgerFeedSource, {
                    readAfter: () =>
                      Effect.succeed({
                        requestOffset: `offset/${f.records.length}`,
                        nextOffset: `offset/${f.records.length}`,
                        records: [],
                        upToDate: true,
                      }),
                  }),
                  Layer.succeed(LedgerPinStore, {
                    read: () => Effect.succeed(null),
                    write: () => Effect.void,
                    upgradeRequired: {
                      read: () => Effect.succeed(null),
                      record: () => Effect.void,
                      clear: () => Effect.void,
                    },
                  })
                )
              )
            )
          )
        )
      )
    );
    expect(feedState.view.length).toBe(f.records.length);
    expect(feedState.offset).toBe(`offset/${f.records.length}`);
  });
});
