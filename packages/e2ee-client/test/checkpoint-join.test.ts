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

const buildCheckpointedLedger = async () => {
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

  it('persists upgrade-required halt in account pairing and stops polling', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const f = await buildCheckpointedLedger();
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: () => Effect.succeed(new Set<string>()),
      addJoined: () => Effect.void,
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let claimCalls = 0;
    let submitCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      requestTagHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: {
        submit: (req: { lookupId: string; requestHex: string; requestTagHex: string }) =>
          Effect.sync(() => {
            submitCalls++;
            submitted = {
              lookupId: req.lookupId,
              requestHex: req.requestHex,
              requestTagHex: req.requestTagHex,
            };
          }),
        claim: () =>
          Effect.sync(() => {
            claimCalls++;
            return {
              status: 'approved' as const,
              approvals: submitted?.approvalHex
                ? [
                    {
                      approvalHex: submitted.approvalHex,
                      approvalTagHex: submitted.approvalTagHex!,
                    },
                  ]
                : [],
              invitations: [],
            };
          }),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      } as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed([
          {
            workspaceId: 'ws-v8',
            name: 'V8 Team',
            genesis: f.genesis.toBytes(),
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(2),
              }),
            admissionSigner: () =>
              Effect.fail(
                Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
              ),
            acceptHistory: () => Effect.void,
          },
        ]),
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    expect(started.status).toBe('waiting');
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const requestBytes = new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'));
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const approval = pairingApprovalOf(sha256(requestBytes), [
      {
        genesis: f.genesis.toBytes(),
        approver: new Uint8Array(32).fill(7),
        record: f.admissionRecord,
      },
    ]);
    const approvalBytes = ok(encodePairingApproval(approval));
    const approvalTag = ok(pairingApprovalTag(keys, approval));
    submitted!.approvalHex = toHex(approvalBytes);
    submitted!.approvalTagHex = toHex(approvalTag);

    const polled = await Effect.runPromise(pairing.accountPairingRequest());
    expect(polled?.status).toBe('upgrade-required');
    expect(halted.has(started.lookupId)).toBe(true);
    expect(claimCalls).toBe(1);

    const polledAgain = await Effect.runPromise(pairing.accountPairingRequest());
    expect(polledAgain?.status).toBe('upgrade-required');
    expect(claimCalls).toBe(1);

    const resubmitted = await Effect.runPromise(pairing.requestAccountPairing({}));
    expect(resubmitted.status).toBe('upgrade-required');
    expect(submitCalls).toBe(1);

    let offlineListingCalls = 0;
    const reopenedOffline = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: {
        submit: () => Effect.fail(new Error('offline')),
        claim: () => Effect.fail(new Error('offline')),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      } as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () => {
        offlineListingCalls++;
        return Effect.fail(new Error('offline'));
      },
    });
    const offlineState = await Effect.runPromise(reopenedOffline.accountPairingRequest());
    expect(offlineState?.status).toBe('upgrade-required');
    expect(offlineListingCalls).toBe(0);

    await Effect.runPromise(pairing.cancelAccountPairing());
    const otherGenesis = new Uint8Array(32).fill(0x33);
    const pairingOther = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: {
        submit: (req: { lookupId: string; requestHex: string; requestTagHex: string }) =>
          Effect.sync(() => {
            submitCalls++;
            submitted = {
              lookupId: req.lookupId,
              requestHex: req.requestHex,
              requestTagHex: req.requestTagHex,
            };
          }),
        claim: () => Effect.succeed({ status: 'pending' as const, approvals: [] }),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      } as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed([
          {
            workspaceId: 'ws-other',
            name: 'Other Team',
            genesis: otherGenesis,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(3),
              }),
            admissionSigner: () => Effect.succeed(new Uint8Array(32).fill(7)),
            acceptHistory: () => Effect.void,
          },
        ]),
    });
    const newReq = await Effect.runPromise(
      pairingOther.requestAccountPairing({ workspaceId: 'ws-other' })
    );
    expect(newReq.status).toBe('waiting');
    expect(newReq.lookupId).not.toBe(started.lookupId);
    expect(submitCalls).toBe(2);
  });

  it('persists joined workspaces from the same batch before recording an upgrade-required halt', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const f1 = await buildCheckpointedLedger();
    const genesis1 = new Uint8Array(32).fill(0x11);
    const genesis2 = new Uint8Array(32).fill(0x22);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.sync(() => {
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const approverId = new Uint8Array(32).fill(7);
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: {
        submit: (req: { lookupId: string; requestHex: string }) =>
          Effect.sync(() => {
            submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
          }),
        claim: () =>
          Effect.sync(() => ({
            status: 'approved' as const,
            approvals: submitted?.approvalHex
              ? [
                  {
                    approvalHex: submitted.approvalHex,
                    approvalTagHex: submitted.approvalTagHex!,
                    invitations: [],
                  },
                ]
              : [],
            invitations: [],
          })),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      } as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed([
          {
            workspaceId: 'ws-upgrade',
            name: 'Upgrade Team',
            genesis: genesis1,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f1.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.fail(
                Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
              ),
          },
          {
            workspaceId: 'ws-ok',
            name: 'Healthy Team',
            genesis: genesis2,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f1.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(2),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.void,
          },
        ]),
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const requestBytes = new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'));
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const approval = pairingApprovalOf(sha256(requestBytes), [
      { genesis: genesis1, approver: approverId, record: f1.admissionRecord },
      { genesis: genesis2, approver: approverId, record: f1.admissionRecord },
    ]);
    const approvalBytes = ok(encodePairingApproval(approval));
    const approvalTag = ok(pairingApprovalTag(keys, approval));
    submitted!.approvalHex = toHex(approvalBytes);
    submitted!.approvalTagHex = toHex(approvalTag);

    const polled = await Effect.runPromise(pairing.accountPairingRequest());
    expect(polled?.status).toBe('upgrade-required');
    expect(joinedByLookup.get(started.lookupId)?.has('ws-ok')).toBe(true);
    expect(polled?.workspaces.find((w) => w.workspaceId === 'ws-ok')?.state).toBe('joined');

    const reopenedAfterBatch = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: {
        submit: () => Effect.fail(new Error('offline')),
        claim: () => Effect.fail(new Error('offline')),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      } as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () => Effect.fail(new Error('offline')),
    });
    const reopenedBatchState = await Effect.runPromise(reopenedAfterBatch.accountPairingRequest());
    expect(reopenedBatchState?.status).toBe('upgrade-required');
    expect(reopenedBatchState?.workspaces.find((w) => w.workspaceId === 'ws-ok')?.state).toBe(
      'joined'
    );
  });

  it('automatic pairing runtime settles to upgrade-required without re-exchanging on relay', async () => {
    const { makeAutomaticPairingRuntime } = await import('../src/automatic-pairing-runtime');
    let exchangeCalls = 0;
    const genesisHash = '44'.repeat(32);
    const auto = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [{ workspaceId: 'ws-auto', name: 'Auto', genesisHash }],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: () => null,
      crypto: globalThis.crypto,
      run: Effect.runPromise,
      runtime: {
        accountPairingRequest: async () => ({
          lookupId: 'aa'.repeat(16),
          direction: 'requester-shows',
          pairingString: null,
          expiresAt: Date.now() + 60_000,
          status: 'upgrade-required',
          workspaces: [
            { workspaceId: 'ws-auto', name: 'Auto', state: 'pending', approval: 'waiting' },
          ],
        }),
        requestAccountPairing: async () => ({
          lookupId: 'aa'.repeat(16),
          direction: 'requester-shows',
          pairingString: null,
          expiresAt: Date.now() + 60_000,
          status: 'upgrade-required',
          workspaces: [
            { workspaceId: 'ws-auto', name: 'Auto', state: 'pending', approval: 'waiting' },
          ],
        }),
      } as never,
      relay: {
        exchange: () =>
          Effect.sync(() => {
            exchangeCalls++;
            return { id: 'ex-1', state: 'pending' as const };
          }),
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
      } as never,
    });
    const first = await auto.startAutomaticPairing('ws-auto');
    expect(first.phase).toBe('upgrade-required');
    const second = await auto.automaticPairingState('ws-auto');
    expect(second?.phase).toBe('upgrade-required');
    expect(exchangeCalls).toBe(0);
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

  it('cold restart preserves upgrade-required halt when re-pairing the same workspaceId', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisV8 = new Uint8Array(32).fill(0x55);
    const genesisOther = new Uint8Array(32).fill(0x66);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.sync(() => {
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitCalls++;
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const makeWorkspaces = (_hints?: unknown, filter?: { workspaceId?: string }) => {
      const all = [
        {
          workspaceId: 'ws-v8',
          name: 'V8 Team',
          genesis: genesisV8,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
        {
          workspaceId: 'ws-other',
          name: 'Other Team',
          genesis: genesisOther,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(2),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () => Effect.void,
        },
      ];
      return Effect.succeed(
        filter?.workspaceId ? all.filter((w) => w.workspaceId === filter.workspaceId) : all
      );
    };
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const started = await Effect.runPromise(
      pairing.requestAccountPairing({ workspaceId: 'ws-v8' })
    );
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const requestBytes = new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'));
    const approval = pairingApprovalOf(sha256(requestBytes), [
      { genesis: genesisV8, approver: approverId, record: f.admissionRecord },
    ]);
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    const haltedState = await Effect.runPromise(pairing.accountPairingRequest());
    expect(haltedState?.status).toBe('upgrade-required');
    expect(submitCalls).toBe(1);

    const coldRestarted = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const sameWorkspace = await Effect.runPromise(
      coldRestarted.requestAccountPairing({ workspaceId: 'ws-v8' })
    );
    expect(sameWorkspace.status).toBe('upgrade-required');
    expect(sameWorkspace.lookupId).toBe(started.lookupId);
    expect(submitCalls).toBe(1);

    const otherWorkspace = await Effect.runPromise(
      coldRestarted.requestAccountPairing({ workspaceId: 'ws-other' })
    );
    expect(otherWorkspace.status).toBe('waiting');
    expect(otherWorkspace.lookupId).not.toBe(started.lookupId);
    expect(submitCalls).toBe(2);
  });

  it('automatic pairing runtime isolates upgrade-required halt to the halted workspace and preserves joined siblings', async () => {
    const { makeAutomaticPairingRuntime } = await import('../src/automatic-pairing-runtime');
    const { encodePairingSecret } = await import('@lody/e2ee-core/protocol');
    const validPairingString = ok(encodePairingSecret(new Uint8Array(16).fill(0x22)));
    const genesisA = 'aa'.repeat(32);
    const genesisB = 'bb'.repeat(32);
    const cancelled: string[] = [];
    const requestedOptions: { workspaceId?: string }[] = [];
    const autoOther = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [
        { workspaceId: 'ws-halted', name: 'Halted', genesisHash: genesisA },
        { workspaceId: 'ws-healthy', name: 'Healthy', genesisHash: genesisB },
      ],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: () => null,
      crypto: globalThis.crypto,
      run: Effect.runPromise,
      runtime: {
        accountPairingRequest: async () => ({
          lookupId: '11'.repeat(16),
          direction: 'requester-shows',
          pairingString: null,
          expiresAt: Date.now() + 60_000,
          status: 'upgrade-required',
          workspaces: [
            { workspaceId: 'ws-halted', name: 'Halted', state: 'pending', approval: 'waiting' },
          ],
        }),
        cancelAccountPairing: async (opts?: { expectedLookupId?: string }) => {
          if (opts?.expectedLookupId) cancelled.push(opts.expectedLookupId);
        },
        requestAccountPairing: async (opts?: { workspaceId?: string; expiresAt?: number }) => {
          requestedOptions.push({ workspaceId: opts?.workspaceId });
          return {
            lookupId: '22'.repeat(16),
            direction: 'requester-shows',
            pairingString: validPairingString,
            expiresAt: opts?.expiresAt ?? Date.now() + 60_000,
            status: 'waiting',
            workspaces: [
              { workspaceId: 'ws-healthy', name: 'Healthy', state: 'pending', approval: 'waiting' },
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
    const healthyStarted = await autoOther.startAutomaticPairing('ws-healthy');
    expect(healthyStarted.phase).toBe('waiting');
    expect(cancelled).toEqual(['11'.repeat(16)]);
    expect(requestedOptions).toEqual([{ workspaceId: 'ws-healthy' }]);

    const autoSibling = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [
        { workspaceId: 'ws-halted', name: 'Halted', genesisHash: genesisA },
        { workspaceId: 'ws-healthy', name: 'Healthy', genesisHash: genesisB },
      ],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: () => null,
      crypto: globalThis.crypto,
      run: Effect.runPromise,
      runtime: {
        accountPairingRequest: async () => ({
          lookupId: '33'.repeat(16),
          direction: 'requester-shows',
          pairingString: null,
          expiresAt: Date.now() + 60_000,
          status: 'upgrade-required',
          workspaces: [
            { workspaceId: 'ws-halted', name: 'Halted', state: 'pending', approval: 'waiting' },
            { workspaceId: 'ws-healthy', name: 'Healthy', state: 'joined', approval: 'approved' },
          ],
        }),
        requestAccountPairing: async () => {
          throw new Error('should not re-request');
        },
        status: async () => ({
          workspaceId: 'ws-healthy',
          genesisHash: genesisB,
          deviceKind: 'personal' as const,
          hasDeviceCredential: true,
          hasCurrentKey: true,
        }),
      } as never,
      relay: {
        exchange: () => Effect.fail(new Error('offline')),
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
      } as never,
    });
    const siblingState = await autoSibling.startAutomaticPairing('ws-healthy');
    expect(siblingState.phase).toBe('joined');
  });

  it('automatic pairing runtime reads persisted upgrade-required while waiting even when discovery relay is offline and keeps it past expiry', async () => {
    const { makeAutomaticPairingRuntime } = await import('../src/automatic-pairing-runtime');
    const { encodePairingSecret } = await import('@lody/e2ee-core/protocol');
    const validPairingString = ok(encodePairingSecret(new Uint8Array(16).fill(0x33)));
    const genesisHash = '77'.repeat(32);
    let nowMs = 1_700_000_000_000;
    let exchangeCalls = 0;
    let relayOffline = false;
    let halted = false;
    let cancelCalls = 0;
    const auto = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [{ workspaceId: 'ws-auto', name: 'Auto', genesisHash }],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: () => null,
      crypto: globalThis.crypto,
      now: () => nowMs,
      run: Effect.runPromise,
      runtime: {
        accountPairingRequest: async () =>
          halted
            ? {
                lookupId: 'aa'.repeat(16),
                direction: 'requester-shows',
                pairingString: null,
                expiresAt: nowMs + 60_000,
                status: 'upgrade-required',
                workspaces: [
                  { workspaceId: 'ws-auto', name: 'Auto', state: 'pending', approval: 'waiting' },
                ],
              }
            : null,
        requestAccountPairing: async (opts?: { expiresAt?: number }) => ({
          lookupId: 'aa'.repeat(16),
          direction: 'requester-shows',
          pairingString: validPairingString,
          expiresAt: opts?.expiresAt ?? nowMs + 60_000,
          status: 'waiting',
          workspaces: [
            { workspaceId: 'ws-auto', name: 'Auto', state: 'pending', approval: 'waiting' },
          ],
        }),
        cancelAccountPairing: async () => {
          cancelCalls++;
        },
      } as never,
      relay: {
        exchange: (req: Record<string, unknown>) =>
          Effect.suspend(() => {
            exchangeCalls++;
            if (relayOffline) return Effect.fail(new Error('relay offline'));
            return Effect.succeed({ ...req, state: 'pending' as const });
          }),
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
      } as never,
    });
    const waiting = await auto.startAutomaticPairing('ws-auto');
    expect(waiting.phase).toBe('waiting');
    expect(exchangeCalls).toBe(1);

    halted = true;
    relayOffline = true;
    const settled = await auto.automaticPairingState('ws-auto');
    expect(settled?.phase).toBe('upgrade-required');
    expect(exchangeCalls).toBe(1);

    nowMs += 600_000;
    const afterExpiry = await auto.automaticPairingState('ws-auto');
    expect(afterExpiry?.phase).toBe('upgrade-required');
    const restartedAfterExpiry = await auto.startAutomaticPairing('ws-auto');
    expect(restartedAfterExpiry.phase).toBe('upgrade-required');
    expect(cancelCalls).toBe(0);
  });

  it('repairs missing genesis mapping in joined store on retry and writes genesis before workspaceId', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisOk = new Uint8Array(32).fill(0x88);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    const writeOrder: string[] = [];
    let failSecondWriteOnce = true;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.suspend(() => {
          writeOrder.push(ws);
          if (ws === 'ws-ok' && failSecondWriteOnce) {
            failSecondWriteOnce = false;
            return Effect.fail(new Error('transient store write failure'));
          }
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
          return Effect.void;
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: {
        submit: (req: { lookupId: string; requestHex: string }) =>
          Effect.sync(() => {
            submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
          }),
        claim: () =>
          Effect.sync(() => ({
            status: 'approved' as const,
            approvals: submitted?.approvalHex
              ? [
                  {
                    approvalHex: submitted.approvalHex,
                    approvalTagHex: submitted.approvalTagHex!,
                    invitations: [],
                  },
                ]
              : [],
            invitations: [],
          })),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      } as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed([
          {
            workspaceId: 'ws-ok',
            name: 'Healthy Team',
            genesis: genesisOk,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(2),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.void,
          },
        ]),
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const requestBytes = new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'));
    const approval = pairingApprovalOf(sha256(requestBytes), [
      { genesis: genesisOk, approver: approverId, record: f.admissionRecord },
    ]);
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    await expect(Effect.runPromise(pairing.accountPairingRequest())).rejects.toThrow();
    const joinedWrites = writeOrder.filter((entry) => !entry.startsWith('verify:'));
    expect(joinedWrites[0]).toBe(`genesis:${toHex(genesisOk)}:ws-ok`);
    expect(joinedWrites[1]).toBe('ws-ok');

    joinedByLookup.set(started.lookupId, new Set(['ws-ok']));
    const repaired = await Effect.runPromise(pairing.accountPairingRequest());
    expect(repaired?.status).toBe('joined');
    expect(joinedByLookup.get(started.lookupId)?.has(`genesis:${toHex(genesisOk)}:ws-ok`)).toBe(
      true
    );
  });

  it('account requester propagates workspaceId host read failure so cold restart fails closed on halt', async () => {
    const { makePortableAccountPairingRequester } = await import('../src/account-requester');
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisV8 = new Uint8Array(32).fill(0x5a);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.sync(() => {
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitCalls++;
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const initialPairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed([
          {
            workspaceId: 'ws-v8',
            name: 'V8 Team',
            genesis: genesisV8,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.fail(
                Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
              ),
          },
        ]),
    });
    const started = await Effect.runPromise(
      initialPairing.requestAccountPairing({ workspaceId: 'ws-v8' })
    );
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const requestBytes = new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'));
    const approval = pairingApprovalOf(sha256(requestBytes), [
      { genesis: genesisV8, approver: approverId, record: f.admissionRecord },
    ]);
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));
    const haltedState = await Effect.runPromise(initialPairing.accountPairingRequest());
    expect(haltedState?.status).toBe('upgrade-required');

    const failingRequester = makePortableAccountPairingRequester({
      accountId: 'acct1111',
      workspaces: () => [{ workspaceId: 'ws-v8', name: 'V8 Team', genesisHash: toHex(genesisV8) }],
      host: () => Effect.fail(new Error('indexeddb read failed')),
      history: () => Effect.fail(new Error('unused')),
    });
    await expect(
      Effect.runPromise(failingRequester(undefined, { workspaceId: 'ws-v8' }))
    ).rejects.toThrow('indexeddb read failed');

    const coldPairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: failingRequester,
    });
    const preserved = await Effect.runPromise(
      coldPairing.requestAccountPairing({ workspaceId: 'ws-v8' })
    );
    expect(preserved.status).toBe('upgrade-required');
    expect(preserved.lookupId).toBe(started.lookupId);
    expect(submitCalls).toBe(1);
    expect(terminals.get(started.lookupId)).toBeUndefined();
  });

  it('automatic pairing runtime preserves workspace scope across retries and allows omitted siblings to pair independently', async () => {
    const { makeAutomaticPairingRuntime } = await import('../src/automatic-pairing-runtime');
    const { encodePairingSecret } = await import('@lody/e2ee-core/protocol');
    const validPairingString = ok(encodePairingSecret(new Uint8Array(16).fill(0x44)));
    const genesisA = 'aa'.repeat(32);
    const genesisB = 'bb'.repeat(32);
    const calls: { workspaceId?: string; workspace?: { workspaceId: string } }[] = [];
    let failFirstSubmit = true;
    const auto = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [
        { workspaceId: 'ws-halted', name: 'Halted', genesisHash: genesisA },
        { workspaceId: 'ws-healthy', name: 'Healthy', genesisHash: genesisB },
      ],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: () => null,
      crypto: globalThis.crypto,
      run: Effect.runPromise,
      runtime: {
        accountPairingRequest: async () => ({
          lookupId: '11'.repeat(16),
          direction: 'requester-shows',
          pairingString: null,
          expiresAt: Date.now() + 60_000,
          status: 'upgrade-required',
          workspaces: [
            { workspaceId: 'ws-halted', name: 'Halted', state: 'pending', approval: 'approved' },
            { workspaceId: 'ws-healthy', name: 'Healthy', state: 'pending', approval: 'omitted' },
          ],
        }),
        cancelAccountPairing: async () => undefined,
        requestAccountPairing: async (opts?: {
          workspaceId?: string;
          workspace?: { workspaceId: string; name: string; genesisHash: string };
          expiresAt?: number;
        }) => {
          calls.push({ workspaceId: opts?.workspaceId, workspace: opts?.workspace });
          if (failFirstSubmit) {
            failFirstSubmit = false;
            throw new Error('transient submit failure');
          }
          return {
            lookupId: '22'.repeat(16),
            direction: 'requester-shows',
            pairingString: validPairingString,
            expiresAt: opts?.expiresAt ?? Date.now() + 60_000,
            status: 'waiting',
            workspaces: [
              { workspaceId: 'ws-healthy', name: 'Healthy', state: 'pending', approval: 'waiting' },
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
    await expect(auto.startAutomaticPairing('ws-healthy')).rejects.toThrow(
      'transient submit failure'
    );
    const retried = await auto.automaticPairingState('ws-healthy');
    expect(retried?.phase).toBe('waiting');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.workspaceId).toBe('ws-healthy');
    expect(calls[0]?.workspace?.workspaceId).toBe('ws-healthy');
    expect(calls[1]?.workspaceId).toBe('ws-healthy');
    expect(calls[1]?.workspace?.workspaceId).toBe('ws-healthy');
  });

  it('automatic pairing runtime reads persisted upgrade-required after waking past expiry without cancelling', async () => {
    const { makeAutomaticPairingRuntime } = await import('../src/automatic-pairing-runtime');
    const { encodePairingSecret } = await import('@lody/e2ee-core/protocol');
    const validPairingString = ok(encodePairingSecret(new Uint8Array(16).fill(0x55)));
    const genesisHash = '99'.repeat(32);
    let nowMs = 1_700_000_000_000;
    let halted = false;
    let cancelCalls = 0;
    const auto = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [{ workspaceId: 'ws-sleep', name: 'Sleep', genesisHash }],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: () => null,
      crypto: globalThis.crypto,
      now: () => nowMs,
      run: Effect.runPromise,
      runtime: {
        accountPairingRequest: async () =>
          halted
            ? {
                lookupId: 'aa'.repeat(16),
                direction: 'requester-shows',
                pairingString: null,
                expiresAt: nowMs - 1_000,
                status: 'upgrade-required',
                workspaces: [
                  { workspaceId: 'ws-sleep', name: 'Sleep', state: 'pending', approval: 'waiting' },
                ],
              }
            : null,
        requestAccountPairing: async (opts?: { expiresAt?: number }) => ({
          lookupId: 'aa'.repeat(16),
          direction: 'requester-shows',
          pairingString: validPairingString,
          expiresAt: opts?.expiresAt ?? nowMs + 60_000,
          status: 'waiting',
          workspaces: [
            { workspaceId: 'ws-sleep', name: 'Sleep', state: 'pending', approval: 'waiting' },
          ],
        }),
        cancelAccountPairing: async () => {
          cancelCalls++;
        },
      } as never,
      relay: {
        exchange: (req: Record<string, unknown>) =>
          Effect.succeed({ ...req, state: 'pending' as const }),
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
      } as never,
    });
    const waiting = await auto.startAutomaticPairing('ws-sleep');
    expect(waiting.phase).toBe('waiting');

    halted = true;
    nowMs += 700_000;
    const afterWake = await auto.automaticPairingState('ws-sleep');
    expect(afterWake?.phase).toBe('upgrade-required');
    const restarted = await auto.startAutomaticPairing('ws-sleep');
    expect(restarted.phase).toBe('upgrade-required');
    expect(cancelCalls).toBe(0);
  });

  it('self-heals missing workspaceId joined entry even when requesterWorkspaces skips ready workspaces', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisOk = new Uint8Array(32).fill(0x9a);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    let failWorkspaceIdWriteOnce = true;
    let workspaceReady = false;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.suspend(() => {
          if (ws === 'ws-mobile-ok' && failWorkspaceIdWriteOnce) {
            failWorkspaceIdWriteOnce = false;
            return Effect.fail(new Error('second joined write failed'));
          }
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
          return Effect.void;
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const makeRequester = () =>
      workspaceReady
        ? Effect.succeed([])
        : Effect.succeed([
            {
              workspaceId: 'ws-mobile-ok',
              name: 'Mobile Team',
              genesis: genesisOk,
              identity: () =>
                Effect.succeed({
                  possessionEvidence: f.newDeviceAdmission.evidence,
                  credentialHash: new Uint8Array(32).fill(2),
                }),
              admissionSigner: () => Effect.succeed(approverId),
              acceptHistory: () =>
                Effect.sync(() => {
                  workspaceReady = true;
                }),
            },
          ]);
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Mobile Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeRequester,
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const requestBytes = new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'));
    const approval = pairingApprovalOf(sha256(requestBytes), [
      { genesis: genesisOk, approver: approverId, record: f.admissionRecord },
    ]);
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    await expect(Effect.runPromise(pairing.accountPairingRequest())).rejects.toThrow();
    expect(workspaceReady).toBe(true);
    expect(
      joinedByLookup.get(started.lookupId)?.has(`genesis:${toHex(genesisOk)}:ws-mobile-ok`)
    ).toBe(true);
    expect(joinedByLookup.get(started.lookupId)?.has('ws-mobile-ok')).toBe(false);

    const coldMobile = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Mobile Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeRequester,
    });
    const healed = await Effect.runPromise(coldMobile.accountPairingRequest());
    expect(healed?.status).toBe('joined');
    expect(joinedByLookup.get(started.lookupId)?.has('ws-mobile-ok')).toBe(true);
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

  it('automatic pairing runtime fails closed when reading halt status after expiry instead of cancelling', async () => {
    const { makeAutomaticPairingRuntime } = await import('../src/automatic-pairing-runtime');
    const { encodePairingSecret } = await import('@lody/e2ee-core/protocol');
    const validPairingString = ok(encodePairingSecret(new Uint8Array(16).fill(0x71)));
    const genesisHash = 'd1'.repeat(32);
    let nowMs = 1_700_000_000_000;
    let failRead = false;
    let halted = false;
    let submitCalls = 0;
    let cancelCalls = 0;
    const auto = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [{ workspaceId: 'ws-read-fail', name: 'ReadFail', genesisHash }],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: () => null,
      crypto: globalThis.crypto,
      now: () => nowMs,
      run: Effect.runPromise,
      runtime: {
        accountPairingRequest: async () => {
          if (failRead) throw new Error('store read failed');
          return halted
            ? {
                lookupId: 'ab'.repeat(16),
                direction: 'requester-shows',
                pairingString: null,
                expiresAt: nowMs - 1_000,
                status: 'upgrade-required',
                workspaces: [
                  {
                    workspaceId: 'ws-read-fail',
                    name: 'ReadFail',
                    state: 'pending',
                    approval: 'approved',
                    upgradeRequired: true,
                  },
                ],
              }
            : null;
        },
        requestAccountPairing: async (opts?: { expiresAt?: number }) => {
          submitCalls++;
          return {
            lookupId: 'ab'.repeat(16),
            direction: 'requester-shows',
            pairingString: validPairingString,
            expiresAt: opts?.expiresAt ?? nowMs + 60_000,
            status: 'waiting',
            workspaces: [
              {
                workspaceId: 'ws-read-fail',
                name: 'ReadFail',
                state: 'pending',
                approval: 'waiting',
              },
            ],
          };
        },
        cancelAccountPairing: async () => {
          cancelCalls++;
        },
      } as never,
      relay: {
        exchange: (req: Record<string, unknown>) =>
          Effect.succeed({ ...req, state: 'pending' as const }),
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
      } as never,
    });
    const waiting = await auto.startAutomaticPairing('ws-read-fail');
    expect(waiting.phase).toBe('waiting');
    expect(submitCalls).toBe(1);

    halted = true;
    failRead = true;
    nowMs += 700_000;
    await expect(auto.startAutomaticPairing('ws-read-fail')).rejects.toThrow('store read failed');
    expect(cancelCalls).toBe(0);
    expect(submitCalls).toBe(1);

    failRead = false;
    const recovered = await auto.startAutomaticPairing('ws-read-fail');
    expect(recovered.phase).toBe('upgrade-required');
    expect(cancelCalls).toBe(0);
    expect(submitCalls).toBe(1);
  });

  it('persists upgrade-required halt before sibling joined writes so sibling write failure never loses halt', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0xa1);
    const genesisB = new Uint8Array(32).fill(0xb2);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.suspend(() => {
          if (ws === 'ws-b') return Effect.fail(new Error('sibling joined write failed'));
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
          return Effect.void;
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed([
          {
            workspaceId: 'ws-a',
            name: 'Halted A',
            genesis: genesisA,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.fail(
                Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
              ),
          },
          {
            workspaceId: 'ws-b',
            name: 'Healthy B',
            genesis: genesisB,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(2),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.void,
          },
        ]),
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const requestBytes = new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'));
    const approval = pairingApprovalOf(sha256(requestBytes), [
      { genesis: genesisA, approver: approverId, record: f.admissionRecord },
      { genesis: genesisB, approver: approverId, record: f.admissionRecord },
    ]);
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    await expect(Effect.runPromise(pairing.accountPairingRequest())).rejects.toThrow(
      'e2ee_storage'
    );
    expect(halted.has(started.lookupId)).toBe(true);
    expect(joinedByLookup.get(started.lookupId)?.has(`halt:${toHex(genesisA)}:ws-a`)).toBe(true);

    const coldRestarted = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () => Effect.succeed([]),
    });
    const afterRestart = await Effect.runPromise(coldRestarted.accountPairingRequest());
    expect(afterRestart?.status).toBe('upgrade-required');
    expect(afterRestart?.workspaces.find((w) => w.workspaceId === 'ws-a')?.upgradeRequired).toBe(
      true
    );
    expect(
      afterRestart?.workspaces.find((w) => w.workspaceId === 'ws-b')?.upgradeRequired
    ).toBeUndefined();
  });

  it('persists per-workspace halt attribution so healthy sibling B is not blocked after cold restart or transient failure', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { makeAutomaticPairingRuntime } = await import('../src/automatic-pairing-runtime');
    const {
      derivePairingKeys,
      encodePairingApproval,
      encodePairingSecret,
      pairingApprovalTag,
      parsePairingString,
    } = await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0xc1);
    const genesisB = new Uint8Array(32).fill(0xc2);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.sync(() => {
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed([
          {
            workspaceId: 'ws-a',
            name: 'Halted A',
            genesis: genesisA,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.fail(
                Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
              ),
          },
          {
            workspaceId: 'ws-b',
            name: 'Healthy B',
            genesis: genesisB,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(2),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.fail(new Error('transient network error')),
          },
        ]),
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const requestBytes = new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'));
    const approval = pairingApprovalOf(sha256(requestBytes), [
      { genesis: genesisA, approver: approverId, record: f.admissionRecord },
      { genesis: genesisB, approver: approverId, record: f.admissionRecord },
    ]);
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));
    await Effect.runPromise(pairing.accountPairingRequest());

    const coldPairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () => Effect.succeed([]),
    });
    const coldState = await Effect.runPromise(coldPairing.accountPairingRequest());
    expect(coldState?.status).toBe('upgrade-required');
    expect(coldState?.workspaces.find((w) => w.workspaceId === 'ws-a')?.upgradeRequired).toBe(true);
    expect(
      coldState?.workspaces.find((w) => w.workspaceId === toHex(genesisB))?.upgradeRequired
    ).toBeUndefined();

    const validPairingString = ok(encodePairingSecret(new Uint8Array(16).fill(0x72)));
    const autoB = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [
        { workspaceId: 'ws-a', name: 'Halted A', genesisHash: toHex(genesisA) },
        { workspaceId: 'ws-b', name: 'Healthy B', genesisHash: toHex(genesisB) },
      ],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: () => null,
      crypto: globalThis.crypto,
      run: Effect.runPromise,
      runtime: {
        accountPairingRequest: async () => coldState,
        cancelAccountPairing: async () => undefined,
        requestAccountPairing: async (opts?: { expiresAt?: number }) => ({
          lookupId: 'bb'.repeat(16),
          direction: 'requester-shows',
          pairingString: validPairingString,
          expiresAt: opts?.expiresAt ?? Date.now() + 60_000,
          status: 'waiting',
          workspaces: [
            { workspaceId: 'ws-b', name: 'Healthy B', state: 'pending', approval: 'waiting' },
          ],
        }),
      } as never,
      relay: {
        exchange: (req: Record<string, unknown>) =>
          Effect.succeed({ ...req, state: 'pending' as const }),
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
      } as never,
    });
    const startedB = await autoB.startAutomaticPairing('ws-b');
    expect(startedB.phase).toBe('waiting');
  });

  it('pendingAutomaticPairing waking past expiry syncs persisted upgrade-required instead of expiring', async () => {
    const { makeAutomaticPairingRuntime } = await import('../src/automatic-pairing-runtime');
    const { encodePairingSecret } = await import('@lody/e2ee-core/protocol');
    const validPairingString = ok(encodePairingSecret(new Uint8Array(16).fill(0x73)));
    const genesisHash = 'e1'.repeat(32);
    let nowMs = 1_700_000_000_000;
    let halted = false;
    let cancelCalls = 0;
    const auto = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [{ workspaceId: 'ws-inbox', name: 'Inbox', genesisHash }],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: () => null,
      crypto: globalThis.crypto,
      now: () => nowMs,
      run: Effect.runPromise,
      runtime: {
        inspectAccountPairing: async () => null,
        approveAccountPairing: async () => ({ workspaces: [] }),
        accountPairingRequest: async () =>
          halted
            ? {
                lookupId: 'cd'.repeat(16),
                direction: 'requester-shows',
                pairingString: null,
                expiresAt: nowMs - 1_000,
                status: 'upgrade-required',
                workspaces: [
                  {
                    workspaceId: 'ws-inbox',
                    name: 'Inbox',
                    state: 'pending',
                    approval: 'approved',
                    upgradeRequired: true,
                  },
                ],
              }
            : null,
        requestAccountPairing: async (opts?: { expiresAt?: number }) => ({
          lookupId: 'cd'.repeat(16),
          direction: 'requester-shows',
          pairingString: validPairingString,
          expiresAt: opts?.expiresAt ?? nowMs + 60_000,
          status: 'waiting',
          workspaces: [
            { workspaceId: 'ws-inbox', name: 'Inbox', state: 'pending', approval: 'waiting' },
          ],
        }),
        cancelAccountPairing: async () => {
          cancelCalls++;
        },
      } as never,
      relay: {
        exchange: (req: Record<string, unknown>) =>
          Effect.succeed({ ...req, state: 'pending' as const }),
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
      } as never,
    });
    const waiting = await auto.startAutomaticPairing('ws-inbox');
    expect(waiting.phase).toBe('waiting');

    halted = true;
    nowMs += 700_000;
    await auto.pendingAutomaticPairing();

    const stateAfterPending = await auto.automaticPairingState('ws-inbox');
    expect(stateAfterPending?.phase).toBe('upgrade-required');
    const restarted = await auto.startAutomaticPairing('ws-inbox');
    expect(restarted.phase).toBe('upgrade-required');
    expect(cancelCalls).toBe(0);
  });

  it('recognizes persisted workspace halt entry even when recordUpgradeHalt fails', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0xd1);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    let failRecordHaltOnce = true;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.suspend(() => {
          if (failRecordHaltOnce) {
            failRecordHaltOnce = false;
            return Effect.fail(new Error('recordUpgradeHalt aborted'));
          }
          halted.add(id);
          return Effect.void;
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.sync(() => {
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitCalls++;
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const makeWorkspaces = () =>
      Effect.succeed([
        {
          workspaceId: 'ws-a',
          name: 'Halted A',
          genesis: genesisA,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
      ]);
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({ workspaceId: 'ws-a' }));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const requestBytes = new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'));
    const approval = pairingApprovalOf(sha256(requestBytes), [
      { genesis: genesisA, approver: approverId, record: f.admissionRecord },
    ]);
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    await expect(Effect.runPromise(pairing.accountPairingRequest())).rejects.toThrow(
      'e2ee_storage'
    );
    expect(halted.has(started.lookupId)).toBe(false);

    const coldPairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const afterRestart = await Effect.runPromise(coldPairing.accountPairingRequest());
    expect(afterRestart?.status).toBe('upgrade-required');
    expect(terminals.get(started.lookupId)).toBeUndefined();
    const reRequested = await Effect.runPromise(
      coldPairing.requestAccountPairing({ workspaceId: 'ws-a' })
    );
    expect(reRequested.status).toBe('upgrade-required');
    expect(submitCalls).toBe(1);
  });

  it('recovers locally joined sibling B on a halted request after genesis write fails without calling relay', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0xd2);
    const genesisB = new Uint8Array(32).fill(0xd3);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    let failGenesisBOnce = true;
    let bLocallyActivated = false;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.suspend(() => {
          if (ws === `genesis:${toHex(genesisB)}:ws-b` && failGenesisBOnce) {
            failGenesisBOnce = false;
            return Effect.fail(new Error('genesisB write failed'));
          }
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
          return Effect.void;
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let claimCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => {
          claimCalls++;
          return {
            status: 'approved' as const,
            approvals: submitted?.approvalHex
              ? [
                  {
                    approvalHex: submitted.approvalHex,
                    approvalTagHex: submitted.approvalTagHex!,
                    invitations: [],
                  },
                ]
              : [],
            invitations: [],
          };
        }),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const makeWorkspaces = () =>
      Effect.succeed([
        {
          workspaceId: 'ws-a',
          name: 'Halted A',
          genesis: genesisA,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
        {
          workspaceId: 'ws-b',
          name: 'Healthy B',
          genesis: genesisB,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(2),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.sync(() => {
              bLocallyActivated = true;
            }),
          isLocallyJoined: () => Effect.sync(() => bLocallyActivated),
        },
      ]);
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const requestBytes = new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'));
    const approval = pairingApprovalOf(sha256(requestBytes), [
      { genesis: genesisA, approver: approverId, record: f.admissionRecord },
      { genesis: genesisB, approver: approverId, record: f.admissionRecord },
    ]);
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    await expect(Effect.runPromise(pairing.accountPairingRequest())).rejects.toThrow(
      'e2ee_storage'
    );
    expect(claimCalls).toBe(1);

    const coldPairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const recovered = await Effect.runPromise(coldPairing.accountPairingRequest());
    expect(recovered?.status).toBe('upgrade-required');
    expect(recovered?.workspaces.find((w) => w.workspaceId === 'ws-b')?.state).toBe('joined');
    expect(claimCalls).toBe(1);
  });

  it('persists workspace A upgrade-required halt independently after switching to and completing healthy workspace B', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0xd4);
    const genesisB = new Uint8Array(32).fill(0xd5);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    let bJoined = false;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.sync(() => {
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitCalls++;
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const makeWorkspaces = (_hints?: unknown, filter?: { workspaceId?: string }) => {
      const all = [
        {
          workspaceId: 'ws-a',
          name: 'Halted A',
          genesis: genesisA,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
        ...(!bJoined
          ? [
              {
                workspaceId: 'ws-b',
                name: 'Healthy B',
                genesis: genesisB,
                identity: () =>
                  Effect.succeed({
                    possessionEvidence: f.newDeviceAdmission.evidence,
                    credentialHash: new Uint8Array(32).fill(2),
                  }),
                admissionSigner: () => Effect.succeed(approverId),
                acceptHistory: () =>
                  Effect.sync(() => {
                    bJoined = true;
                  }),
              },
            ]
          : []),
      ];
      return Effect.succeed(
        filter?.workspaceId ? all.filter((w) => w.workspaceId === filter.workspaceId) : all
      );
    };
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const reqA = await Effect.runPromise(pairing.requestAccountPairing({ workspaceId: 'ws-a' }));
    const secretA = ok(parsePairingString(reqA.pairingString!));
    const keysA = ok(derivePairingKeys(secretA));
    const approvalA = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [{ genesis: genesisA, approver: approverId, record: f.admissionRecord }]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approvalA)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keysA, approvalA)));
    const haltedA = await Effect.runPromise(pairing.accountPairingRequest());
    expect(haltedA?.status).toBe('upgrade-required');
    expect(submitCalls).toBe(1);

    await Effect.runPromise(pairing.cancelAccountPairing({ expectedLookupId: reqA.lookupId! }));
    const reqB = await Effect.runPromise(pairing.requestAccountPairing({ workspaceId: 'ws-b' }));
    expect(reqB.status).toBe('waiting');
    expect(submitCalls).toBe(2);
    const secretB = ok(parsePairingString(reqB.pairingString!));
    const keysB = ok(derivePairingKeys(secretB));
    const approvalB = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [{ genesis: genesisB, approver: approverId, record: f.admissionRecord }]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approvalB)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keysB, approvalB)));
    const joinedB = await Effect.runPromise(pairing.accountPairingRequest());
    expect(joinedB?.status).toBe('joined');

    const coldAfterB = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const reopenA = await Effect.runPromise(
      coldAfterB.requestAccountPairing({ workspaceId: 'ws-a' })
    );
    expect(reopenA.status).toBe('upgrade-required');
    expect(reopenA.workspaces.find((w) => w.workspaceId === 'ws-a')?.upgradeRequired).toBe(true);
    expect(submitCalls).toBe(2);

    const reopenAll = await Effect.runPromise(coldAfterB.requestAccountPairing({}));
    expect(reopenAll.status).toBe('upgrade-required');
    expect(submitCalls).toBe(2);
  });

  it('treats independent workspace halt scope as authoritative when per-request halt write fails', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0xe1);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    let failPerRequestHaltOnce = true;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.suspend(() => {
          if (id !== 'upgrade-halt:workspace' && ws.startsWith('halt:') && failPerRequestHaltOnce) {
            failPerRequestHaltOnce = false;
            return Effect.fail(new Error('per-request halt write failed'));
          }
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
          return Effect.void;
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitCalls++;
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const makeWorkspaces = () =>
      Effect.succeed([
        {
          workspaceId: 'ws-a',
          name: 'Halted A',
          genesis: genesisA,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
      ]);
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({ workspaceId: 'ws-a' }));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const approval = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [{ genesis: genesisA, approver: approverId, record: f.admissionRecord }]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    await expect(Effect.runPromise(pairing.accountPairingRequest())).rejects.toThrow(
      'e2ee_storage'
    );
    expect(submitCalls).toBe(1);

    const directRetry = await Effect.runPromise(
      pairing.requestAccountPairing({ workspaceId: 'ws-a' })
    );
    expect(directRetry.status).toBe('upgrade-required');
    expect(submitCalls).toBe(1);

    const coldRestart = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const afterRestart = await Effect.runPromise(coldRestart.accountPairingRequest());
    expect(afterRestart?.status).toBe('upgrade-required');
    expect(afterRestart?.workspaces.find((w) => w.workspaceId === 'ws-a')?.upgradeRequired).toBe(
      true
    );
    expect(terminals.get(started.lookupId)).toBeUndefined();
    expect(submitCalls).toBe(1);
  });

  it('recovers locally ready sibling B offline via locallyJoinedWorkspaces without listing cloud workspaces', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0xe2);
    const genesisB = new Uint8Array(32).fill(0xe3);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    let failGenesisBOnce = true;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.suspend(() => {
          if (ws === `genesis:${toHex(genesisB)}:ws-b` && failGenesisBOnce) {
            failGenesisBOnce = false;
            return Effect.fail(new Error('genesisB write failed'));
          }
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
          return Effect.void;
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let claimCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => {
          claimCalls++;
          return {
            status: 'approved' as const,
            approvals: submitted?.approvalHex
              ? [
                  {
                    approvalHex: submitted.approvalHex,
                    approvalTagHex: submitted.approvalTagHex!,
                    invitations: [],
                  },
                ]
              : [],
            invitations: [],
          };
        }),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Mobile Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed([
          {
            workspaceId: 'ws-a',
            name: 'Halted A',
            genesis: genesisA,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.fail(
                Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
              ),
          },
          {
            workspaceId: 'ws-b',
            name: 'Healthy B',
            genesis: genesisB,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(2),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.void,
          },
        ]),
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const approval = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [
        { genesis: genesisA, approver: approverId, record: f.admissionRecord },
        { genesis: genesisB, approver: approverId, record: f.admissionRecord },
      ]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    await expect(Effect.runPromise(pairing.accountPairingRequest())).rejects.toThrow(
      'e2ee_storage'
    );

    let cloudListCalls = 0;
    const coldMobile = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Mobile Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () => {
        cloudListCalls++;
        return Effect.fail(new Error('offline'));
      },
      locallyJoinedWorkspaces: (geneses) =>
        Effect.succeed(
          geneses.has(toHex(genesisB)) ? [{ workspaceId: 'ws-b', genesisHex: toHex(genesisB) }] : []
        ),
    });
    const recovered = await Effect.runPromise(coldMobile.accountPairingRequest());
    expect(recovered?.status).toBe('upgrade-required');
    expect(recovered?.workspaces.find((w) => w.workspaceId === 'ws-b')?.state).toBe('joined');
    expect(cloudListCalls).toBe(0);
    expect(claimCalls).toBe(1);
  });

  it('opening halted workspace A in automaticPairingRuntime does not submit a request for unrelated workspace C', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { makeAutomaticPairingRuntime } = await import('../src/automatic-pairing-runtime');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0xe4);
    const genesisB = new Uint8Array(32).fill(0xe5);
    const genesisC = new Uint8Array(32).fill(0xe6);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    let bJoined = false;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.sync(() => {
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitCalls++;
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const makeWorkspaces = (_hints?: unknown, filter?: { workspaceId?: string }) => {
      const all = [
        {
          workspaceId: 'ws-a',
          name: 'Halted A',
          genesis: genesisA,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
        ...(!bJoined
          ? [
              {
                workspaceId: 'ws-b',
                name: 'Healthy B',
                genesis: genesisB,
                identity: () =>
                  Effect.succeed({
                    possessionEvidence: f.newDeviceAdmission.evidence,
                    credentialHash: new Uint8Array(32).fill(2),
                  }),
                admissionSigner: () => Effect.succeed(approverId),
                acceptHistory: () =>
                  Effect.sync(() => {
                    bJoined = true;
                  }),
              },
            ]
          : []),
        {
          workspaceId: 'ws-c',
          name: 'Unrelated C',
          genesis: genesisC,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(3),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () => Effect.void,
        },
      ];
      return Effect.succeed(
        filter?.workspaceId ? all.filter((w) => w.workspaceId === filter.workspaceId) : all
      );
    };
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const reqA = await Effect.runPromise(pairing.requestAccountPairing({ workspaceId: 'ws-a' }));
    const secretA = ok(parsePairingString(reqA.pairingString!));
    const keysA = ok(derivePairingKeys(secretA));
    const approvalA = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [{ genesis: genesisA, approver: approverId, record: f.admissionRecord }]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approvalA)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keysA, approvalA)));
    await Effect.runPromise(pairing.accountPairingRequest());
    await Effect.runPromise(pairing.cancelAccountPairing({ expectedLookupId: reqA.lookupId! }));

    const reqB = await Effect.runPromise(pairing.requestAccountPairing({ workspaceId: 'ws-b' }));
    const secretB = ok(parsePairingString(reqB.pairingString!));
    const keysB = ok(derivePairingKeys(secretB));
    const approvalB = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [{ genesis: genesisB, approver: approverId, record: f.admissionRecord }]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approvalB)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keysB, approvalB)));
    const joinedB = await Effect.runPromise(pairing.accountPairingRequest());
    expect(joinedB?.status).toBe('joined');
    expect(submitCalls).toBe(2);

    const coldPairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const autoA = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [
        { workspaceId: 'ws-a', name: 'Halted A', genesisHash: toHex(genesisA) },
        { workspaceId: 'ws-b', name: 'Healthy B', genesisHash: toHex(genesisB) },
        { workspaceId: 'ws-c', name: 'Unrelated C', genesisHash: toHex(genesisC) },
      ],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: () => null,
      crypto: globalThis.crypto,
      run: Effect.runPromise,
      runtime: {
        accountPairingRequest: () => Effect.runPromise(coldPairing.accountPairingRequest()),
        requestAccountPairing: (opts: Record<string, unknown>) =>
          Effect.runPromise(coldPairing.requestAccountPairing(opts as never)),
        cancelAccountPairing: (opts?: { expectedLookupId: string }) =>
          Effect.runPromise(coldPairing.cancelAccountPairing(opts)),
      } as never,
      relay: {
        exchange: (req: Record<string, unknown>) =>
          Effect.succeed({ ...req, state: 'pending' as const }),
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
      } as never,
    });
    const openedA = await autoA.startAutomaticPairing('ws-a');
    expect(openedA.phase).toBe('upgrade-required');
    expect(submitCalls).toBe(2);
  });

  it('persists all halted workspaces to independent scope before writing per-request halt entries', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0xf1);
    const genesisB = new Uint8Array(32).fill(0xf2);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    let failPerRequestAOnce = true;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.suspend(() => {
          if (
            id !== 'upgrade-halt:workspace' &&
            ws === `halt:${toHex(genesisA)}:ws-a` &&
            failPerRequestAOnce
          ) {
            failPerRequestAOnce = false;
            return Effect.fail(new Error('per-request halt A write failed'));
          }
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
          return Effect.void;
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitCalls++;
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const makeWorkspaces = (_hints?: unknown, filter?: { workspaceId?: string }) => {
      const all = [
        {
          workspaceId: 'ws-a',
          name: 'Halted A',
          genesis: genesisA,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
        {
          workspaceId: 'ws-b',
          name: 'Halted B',
          genesis: genesisB,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(2),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
      ];
      return Effect.succeed(
        filter?.workspaceId ? all.filter((w) => w.workspaceId === filter.workspaceId) : all
      );
    };
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const approval = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [
        { genesis: genesisA, approver: approverId, record: f.admissionRecord },
        { genesis: genesisB, approver: approverId, record: f.admissionRecord },
      ]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    await expect(Effect.runPromise(pairing.accountPairingRequest())).rejects.toThrow(
      'e2ee_storage'
    );
    expect(joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesisA)}:ws-a`)).toBe(
      true
    );
    expect(joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesisB)}:ws-b`)).toBe(
      true
    );

    const coldPairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const afterRestart = await Effect.runPromise(coldPairing.accountPairingRequest());
    expect(afterRestart?.status).toBe('upgrade-required');
    expect(afterRestart?.workspaces.find((w) => w.workspaceId === 'ws-a')?.upgradeRequired).toBe(
      true
    );
    expect(afterRestart?.workspaces.find((w) => w.workspaceId === 'ws-b')?.upgradeRequired).toBe(
      true
    );
    const retryB = await Effect.runPromise(
      coldPairing.requestAccountPairing({ workspaceId: 'ws-b' })
    );
    expect(retryB.status).toBe('upgrade-required');
    expect(submitCalls).toBe(1);
  });

  it('commits all halted workspaces atomically in a single addJoinedBatch call', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0xf3);
    const genesisB = new Uint8Array(32).fill(0xf4);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    const batchCalls: readonly { lookupId: string; workspaceId: string }[][] = [];
    let failFirstBatchOnce = true;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.sync(() => {
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
        }),
      addJoinedBatch: (entries: readonly { lookupId: string; workspaceId: string }[]) =>
        Effect.suspend(() => {
          (batchCalls as { lookupId: string; workspaceId: string }[][]).push([...entries]);
          if (entries.some((e) => e.workspaceId.startsWith('halt:')) && failFirstBatchOnce) {
            failFirstBatchOnce = false;
            return Effect.fail(new Error('atomic batch tx aborted'));
          }
          for (const { lookupId, workspaceId } of entries) {
            const set = joinedByLookup.get(lookupId) ?? new Set<string>();
            set.add(workspaceId);
            joinedByLookup.set(lookupId, set);
          }
          return Effect.void;
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: {
        submit: (req: { lookupId: string; requestHex: string }) =>
          Effect.sync(() => {
            submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
          }),
        claim: () =>
          Effect.sync(() => ({
            status: 'approved' as const,
            approvals: submitted?.approvalHex
              ? [
                  {
                    approvalHex: submitted.approvalHex,
                    approvalTagHex: submitted.approvalTagHex!,
                    invitations: [],
                  },
                ]
              : [],
            invitations: [],
          })),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      } as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed([
          {
            workspaceId: 'ws-a',
            name: 'Halted A',
            genesis: genesisA,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.fail(
                Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
              ),
          },
          {
            workspaceId: 'ws-b',
            name: 'Halted B',
            genesis: genesisB,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(2),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.fail(
                Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
              ),
          },
        ]),
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const approval = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [
        { genesis: genesisA, approver: approverId, record: f.admissionRecord },
        { genesis: genesisB, approver: approverId, record: f.admissionRecord },
      ]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    await expect(Effect.runPromise(pairing.accountPairingRequest())).rejects.toThrow(
      'e2ee_storage'
    );
    expect(joinedByLookup.get('upgrade-halt:workspace')).toBeUndefined();
    expect(halted.has(started.lookupId)).toBe(true);

    let coldSubmitCalls = 0;
    const coldAfterRollback = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: {
        submit: () =>
          Effect.sync(() => {
            coldSubmitCalls++;
          }),
        claim: () => Effect.fail(new Error('should not claim')),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      } as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed([
          {
            workspaceId: 'ws-a',
            name: 'Halted A',
            genesis: genesisA,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.fail(new Error('unused')),
          },
          {
            workspaceId: 'ws-b',
            name: 'Halted B',
            genesis: genesisB,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(2),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.fail(new Error('unused')),
          },
        ]),
    });
    const coldState = await Effect.runPromise(coldAfterRollback.accountPairingRequest());
    expect(coldState?.status).toBe('upgrade-required');
    const coldSelectB = await Effect.runPromise(
      coldAfterRollback.requestAccountPairing({ workspaceId: 'ws-b' })
    );
    expect(coldSelectB.status).toBe('upgrade-required');
    expect(coldSelectB.lookupId).toBe(started.lookupId);
    expect(coldSubmitCalls).toBe(0);

    await Effect.runPromise(
      coldAfterRollback.cancelAccountPairing({ expectedLookupId: started.lookupId })
    );
    const coldSelectBAfterCancel = await Effect.runPromise(
      coldAfterRollback.requestAccountPairing({ workspaceId: 'ws-b' })
    );
    expect(coldSelectBAfterCancel.status).toBe('upgrade-required');
    expect(coldSubmitCalls).toBe(0);

    const immediateRetryB = await Effect.runPromise(
      pairing.requestAccountPairing({ workspaceId: 'ws-b' })
    );
    expect(immediateRetryB.status).toBe('upgrade-required');
    expect(joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesisA)}:ws-a`)).toBe(
      true
    );
    expect(joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesisB)}:ws-b`)).toBe(
      true
    );
  });

  it('cold restart after full recordUpgradeHaltWithEntries rollback fails closed without expiring or resubmitting', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0x91);
    const genesisB = new Uint8Array(32).fill(0x92);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      recordUpgradeHaltWithEntries: () => Effect.fail(new Error('quota exceeded')),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.sync(() => {
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeWorkspaces = () =>
      Effect.succeed([
        {
          workspaceId: 'ws-a',
          name: 'Halted A',
          genesis: genesisA,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
        {
          workspaceId: 'ws-b',
          name: 'Halted B',
          genesis: genesisB,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(2),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
      ]);
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: {
        submit: (req: { lookupId: string; requestHex: string }) =>
          Effect.sync(() => {
            submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
          }),
        claim: () =>
          Effect.sync(() => ({
            status: 'approved' as const,
            approvals: submitted?.approvalHex
              ? [
                  {
                    approvalHex: submitted.approvalHex,
                    approvalTagHex: submitted.approvalTagHex!,
                    invitations: [],
                  },
                ]
              : [],
            invitations: [],
          })),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      } as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const approval = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [
        { genesis: genesisA, approver: approverId, record: f.admissionRecord },
        { genesis: genesisB, approver: approverId, record: f.admissionRecord },
      ]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    await expect(Effect.runPromise(pairing.accountPairingRequest())).rejects.toThrow(
      'e2ee_storage'
    );
    expect(halted.has(started.lookupId)).toBe(false);
    expect(joinedByLookup.get('upgrade-halt:workspace')).toBeUndefined();

    let coldSubmitCalls = 0;
    const coldRestart = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: {
        submit: () =>
          Effect.sync(() => {
            coldSubmitCalls++;
          }),
        claim: () => Effect.fail(new Error('should not claim')),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      } as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const coldState = await Effect.runPromise(coldRestart.accountPairingRequest());
    expect(coldState?.status).toBe('upgrade-required');
    expect(terminals.get(started.lookupId)).toBeUndefined();

    const coldSelectB = await Effect.runPromise(
      coldRestart.requestAccountPairing({ workspaceId: 'ws-b' })
    );
    expect(coldSelectB.status).toBe('upgrade-required');
    expect(coldSelectB.lookupId).toBe(started.lookupId);
    expect(coldSubmitCalls).toBe(0);
  });

  it('same-process cancel after halt rollback flushes only halted A and leaves omitted B unblocked, and new code replacement respects preserved halts', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const {
      derivePairingKeys,
      encodePairingApproval,
      encodePairingSecret,
      pairingApprovalTag,
      parsePairingString,
    } = await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0x93);
    const genesisB = new Uint8Array(32).fill(0x94);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    let failAtomicHaltOnce = true;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      recordUpgradeHaltWithEntries: (
        lookupId: string,
        _at: number,
        entries: readonly { lookupId: string; workspaceId: string }[]
      ) =>
        Effect.suspend(() => {
          if (failAtomicHaltOnce) {
            failAtomicHaltOnce = false;
            return Effect.fail(new Error('transient rollback'));
          }
          halted.add(lookupId);
          for (const entry of entries) {
            const set = joinedByLookup.get(entry.lookupId) ?? new Set<string>();
            set.add(entry.workspaceId);
            joinedByLookup.set(entry.lookupId, set);
          }
          return Effect.void;
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.sync(() => {
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitCalls++;
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const makeWorkspaces = (_hints?: unknown, filter?: { workspaceId?: string }) => {
      const all = [
        {
          workspaceId: 'ws-a',
          name: 'Halted A',
          genesis: genesisA,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
        {
          workspaceId: 'ws-b',
          name: 'Healthy B',
          genesis: genesisB,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(2),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () => Effect.void,
        },
      ];
      return Effect.succeed(
        filter?.workspaceId ? all.filter((w) => w.workspaceId === filter.workspaceId) : all
      );
    };
    const pairing = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const started = await Effect.runPromise(pairing.requestAccountPairing({}));
    const secret = ok(parsePairingString(started.pairingString!));
    const keys = ok(derivePairingKeys(secret));
    const approval = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [{ genesis: genesisA, approver: approverId, record: f.admissionRecord }]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));

    await expect(Effect.runPromise(pairing.accountPairingRequest())).rejects.toThrow(
      'e2ee_storage'
    );
    await Effect.runPromise(pairing.cancelAccountPairing({ expectedLookupId: started.lookupId }));
    expect(joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesisA)}:ws-a`)).toBe(
      true
    );
    expect(joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesisB)}:ws-b`)).toBe(
      false
    );

    const coldRestart = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const retryA = await Effect.runPromise(
      coldRestart.requestAccountPairing({ workspaceId: 'ws-a' })
    );
    expect(retryA.status).toBe('upgrade-required');
    expect(submitCalls).toBe(1);

    const retryB = await Effect.runPromise(
      coldRestart.requestAccountPairing({ workspaceId: 'ws-b' })
    );
    expect(retryB.status).toBe('waiting');
    expect(submitCalls).toBe(2);

    halted.add(retryB.lookupId);
    const newCode = ok(encodePairingSecret(new Uint8Array(16).fill(0x99)));
    const replacedWithCode = await Effect.runPromise(
      coldRestart.requestAccountPairing({ pairingString: newCode })
    );
    expect(replacedWithCode.status).toBe('upgrade-required');
    expect(submitCalls).toBe(2);
  });

  it('recovers from transient verify:done write failure and never halts omitted siblings on cold restart cancel', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0x95);
    const genesisB = new Uint8Array(32).fill(0x96);
    const approverId = new Uint8Array(32).fill(7);
    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    let failVerifyDoneOnce = true;
    let failHaltOnce = true;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      recordUpgradeHaltWithEntries: (
        id: string,
        _at: number,
        entries: readonly { lookupId: string; workspaceId: string }[]
      ) =>
        Effect.suspend(() => {
          if (failHaltOnce) {
            failHaltOnce = false;
            return Effect.fail(new Error('halt tx rolled back'));
          }
          halted.add(id);
          for (const entry of entries) {
            const set = joinedByLookup.get(entry.lookupId) ?? new Set<string>();
            set.add(entry.workspaceId);
            joinedByLookup.set(entry.lookupId, set);
          }
          return Effect.void;
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.suspend(() => {
          if (ws === 'verify:done:0' && failVerifyDoneOnce) {
            failVerifyDoneOnce = false;
            return Effect.fail(new Error('transient verify:done failure'));
          }
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
          return Effect.void;
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const pairingHealthy = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed([
          {
            workspaceId: 'ws-healthy',
            name: 'Healthy',
            genesis: genesisA,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.void,
          },
        ]),
    });
    const req1 = await Effect.runPromise(pairingHealthy.requestAccountPairing({}));
    const keys1 = ok(derivePairingKeys(ok(parsePairingString(req1.pairingString!))));
    const approval1 = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [{ genesis: genesisA, approver: approverId, record: f.admissionRecord }]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval1)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys1, approval1)));

    await expect(Effect.runPromise(pairingHealthy.accountPairingRequest())).rejects.toThrow(
      'e2ee_storage'
    );
    const recoveredHealthy = await Effect.runPromise(pairingHealthy.accountPairingRequest());
    expect(recoveredHealthy?.status).toBe('joined');
    expect(joinedByLookup.get('upgrade-halt:workspace')).toBeUndefined();

    const makeOmittedWorkspaces = (_hints?: unknown, filter?: { workspaceId?: string }) => {
      const all = [
        {
          workspaceId: 'ws-a',
          name: 'Halted A',
          genesis: genesisA,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.fail(
              Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
            ),
        },
        {
          workspaceId: 'ws-b',
          name: 'Omitted B',
          genesis: genesisB,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(2),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () => Effect.void,
        },
      ];
      return Effect.succeed(
        filter?.workspaceId ? all.filter((w) => w.workspaceId === filter.workspaceId) : all
      );
    };
    const pairing2 = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeOmittedWorkspaces,
    });
    const req2 = await Effect.runPromise(pairing2.requestAccountPairing({}));
    const keys2 = ok(derivePairingKeys(ok(parsePairingString(req2.pairingString!))));
    const approval2 = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [{ genesis: genesisA, approver: approverId, record: f.admissionRecord }]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval2)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys2, approval2)));

    await expect(Effect.runPromise(pairing2.accountPairingRequest())).rejects.toThrow(
      'e2ee_storage'
    );

    let coldSubmitCalls = 0;
    const coldRestart = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: {
        ...makeRelay(),
        submit: (req: { lookupId: string; requestHex: string }) =>
          Effect.sync(() => {
            coldSubmitCalls++;
            submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
          }),
      } as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeOmittedWorkspaces,
    });
    const { makeAutomaticPairingRuntime } = await import('../src/automatic-pairing-runtime');
    const autoB = makeAutomaticPairingRuntime({
      account: () => 'acct1111',
      workspaces: () => [
        { workspaceId: 'ws-a', name: 'Halted A', genesisHash: toHex(genesisA) },
        { workspaceId: 'ws-b', name: 'Omitted B', genesisHash: toHex(genesisB) },
      ],
      deviceName: 'Test Device',
      canPresent: () => true,
      accessLoss: () => null,
      crypto: globalThis.crypto,
      run: Effect.runPromise,
      runtime: {
        accountPairingRequest: () => Effect.runPromise(coldRestart.accountPairingRequest()),
        requestAccountPairing: (opts: Record<string, unknown>) =>
          Effect.runPromise(coldRestart.requestAccountPairing(opts as never)),
        cancelAccountPairing: (opts?: { expectedLookupId: string }) =>
          Effect.runPromise(coldRestart.cancelAccountPairing(opts)),
      } as never,
      relay: {
        exchange: (req: Record<string, unknown>) =>
          Effect.succeed({ ...req, state: 'pending' as const }),
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
      } as never,
    });
    const startedB = await autoB.startAutomaticPairing('ws-b');
    expect(startedB.phase).toBe('waiting');
    expect(coldSubmitCalls).toBe(1);
    expect(joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesisA)}:ws-a`)).toBe(
      true
    );
    expect(joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesisB)}:ws-b`)).toBe(
      false
    );

    const selectAAfterCancel = await Effect.runPromise(
      coldRestart.requestAccountPairing({ workspaceId: 'ws-a' })
    );
    expect(selectAAfterCancel.status).toBe('upgrade-required');
    expect(coldSubmitCalls).toBe(1);
  });

  it('re-verifies unfinished approvals on cold restart so verify:done crash and sibling network error never falsely halt healthy workspaces', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const genesisA = new Uint8Array(32).fill(0x97);
    const genesisB = new Uint8Array(32).fill(0x98);
    const approverId = new Uint8Array(32).fill(7);

    const runScenarioB = async () => {
      const halted = new Set<string>();
      const terminals = new Map<string, string>();
      const joinedByLookup = new Map<string, Set<string>>();
      let failVerifyDoneOnce = true;
      const requests: {
        lookupId: string;
        request: Uint8Array;
        requestTag: string;
        direction: 'requester-shows' | 'approver-shows';
        expiresAt: number;
      }[] = [];
      const store = {
        terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
        settle: (id: string, _role: 'requester' | 'approver', state: string) =>
          Effect.sync(() => {
            if (!terminals.has(id)) terminals.set(id, state);
          }),
        isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
        recordUpgradeHalt: (id: string) =>
          Effect.sync(() => {
            halted.add(id);
          }),
        latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
        hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
        insertRequest: (row: (typeof requests)[number]) =>
          Effect.sync(() => {
            requests.push(row);
          }),
        joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
        addJoined: (id: string, ws: string) =>
          Effect.suspend(() => {
            if (ws === 'verify:done:0' && failVerifyDoneOnce) {
              failVerifyDoneOnce = false;
              return Effect.fail(new Error('crash before verify:done'));
            }
            const set = joinedByLookup.get(id) ?? new Set<string>();
            set.add(ws);
            joinedByLookup.set(id, set);
            return Effect.void;
          }),
        approvedRequest: () => Effect.succeed(null),
        insertApprovedRequest: () => Effect.void,
        admissionsByLookup: () => Effect.succeed([]),
        admissionByKey: () => Effect.succeed(null),
        insertAdmission: () => Effect.void,
        setAdmissionInvitation: () => Effect.void,
      };
      let submitted: {
        lookupId: string;
        requestHex: string;
        approvalHex?: string;
        approvalTagHex?: string;
      } | null = null;
      const makeRelay = () => ({
        submit: (req: { lookupId: string; requestHex: string }) =>
          Effect.sync(() => {
            submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
          }),
        claim: () =>
          Effect.sync(() => ({
            status: 'approved' as const,
            approvals: submitted?.approvalHex
              ? [
                  {
                    approvalHex: submitted.approvalHex,
                    approvalTagHex: submitted.approvalTagHex!,
                    invitations: [],
                  },
                ]
              : [],
            invitations: [],
          })),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      });
      const makeWorkspaces = () =>
        Effect.succeed([
          {
            workspaceId: 'ws-healthy-a',
            name: 'Healthy A',
            genesis: genesisA,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.void,
          },
        ]);
      const p1 = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const req = await Effect.runPromise(p1.requestAccountPairing({}));
      const keys = ok(derivePairingKeys(ok(parsePairingString(req.pairingString!))));
      const approval = pairingApprovalOf(
        sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
        [{ genesis: genesisA, approver: approverId, record: f.admissionRecord }]
      );
      submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
      submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));
      await expect(Effect.runPromise(p1.accountPairingRequest())).rejects.toThrow('e2ee_storage');

      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      await Effect.runPromise(cold.cancelAccountPairing({ expectedLookupId: req.lookupId }));
      expect(joinedByLookup.get('upgrade-halt:workspace')).toBeUndefined();
      const rePair = await Effect.runPromise(
        cold.requestAccountPairing({ workspaceId: 'ws-healthy-a' })
      );
      expect(rePair.status).toBe('waiting');
    };
    await runScenarioB();

    const halted = new Set<string>();
    const terminals = new Map<string, string>();
    const joinedByLookup = new Map<string, Set<string>>();
    let failHaltTxOnce = true;
    let bNetworkDown = true;
    let aUpgraded = false;
    const requests: {
      lookupId: string;
      request: Uint8Array;
      requestTag: string;
      direction: 'requester-shows' | 'approver-shows';
      expiresAt: number;
    }[] = [];
    const store = {
      terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
      settle: (id: string, _role: 'requester' | 'approver', state: string) =>
        Effect.sync(() => {
          if (!terminals.has(id)) terminals.set(id, state);
        }),
      isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
      recordUpgradeHalt: (id: string) =>
        Effect.sync(() => {
          halted.add(id);
        }),
      recordUpgradeHaltWithEntries: (
        lookupId: string,
        _at: number,
        entries: readonly { lookupId: string; workspaceId: string }[]
      ) =>
        Effect.suspend(() => {
          if (failHaltTxOnce) {
            failHaltTxOnce = false;
            return Effect.fail(new Error('halt tx rollback'));
          }
          halted.add(lookupId);
          for (const entry of entries) {
            const set = joinedByLookup.get(entry.lookupId) ?? new Set<string>();
            set.add(entry.workspaceId);
            joinedByLookup.set(entry.lookupId, set);
          }
          return Effect.void;
        }),
      latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
      hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
      insertRequest: (row: (typeof requests)[number]) =>
        Effect.sync(() => {
          requests.push(row);
        }),
      joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
      addJoined: (id: string, ws: string) =>
        Effect.sync(() => {
          const set = joinedByLookup.get(id) ?? new Set<string>();
          set.add(ws);
          joinedByLookup.set(id, set);
        }),
      approvedRequest: () => Effect.succeed(null),
      insertApprovedRequest: () => Effect.void,
      admissionsByLookup: () => Effect.succeed([]),
      admissionByKey: () => Effect.succeed(null),
      insertAdmission: () => Effect.void,
      setAdmissionInvitation: () => Effect.void,
    };
    let submitCalls = 0;
    let submitted: {
      lookupId: string;
      requestHex: string;
      approvalHex?: string;
      approvalTagHex?: string;
    } | null = null;
    const makeRelay = () => ({
      submit: (req: { lookupId: string; requestHex: string }) =>
        Effect.sync(() => {
          submitCalls++;
          submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
        }),
      claim: () =>
        Effect.sync(() => ({
          status: 'approved' as const,
          approvals: submitted?.approvalHex
            ? [
                {
                  approvalHex: submitted.approvalHex,
                  approvalTagHex: submitted.approvalTagHex!,
                  invitations: [],
                },
              ]
            : [],
          invitations: [],
        })),
      lookup: () => Effect.succeed(null),
      approve: () => Effect.void,
      decline: () => Effect.void,
    });
    const makeWorkspaces = (_hints?: unknown, filter?: { workspaceId?: string }) => {
      const all = [
        {
          workspaceId: 'ws-a',
          name: 'Halted A',
          genesis: genesisA,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            }),
          admissionSigner: () =>
            aUpgraded
              ? Effect.fail(
                  Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
                )
              : Effect.succeed(approverId),
          acceptHistory: () =>
            Effect.suspend(() => {
              aUpgraded = true;
              return Effect.fail(
                Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
              );
            }),
        },
        {
          workspaceId: 'ws-b',
          name: 'Network B',
          genesis: genesisB,
          identity: () =>
            Effect.succeed({
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(2),
            }),
          admissionSigner: () => Effect.succeed(approverId),
          acceptHistory: () =>
            bNetworkDown ? Effect.fail(new Error('network timeout')) : Effect.void,
        },
      ];
      return Effect.succeed(
        filter?.workspaceId ? all.filter((w) => w.workspaceId === filter.workspaceId) : all
      );
    };
    const p2 = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    const req2 = await Effect.runPromise(p2.requestAccountPairing({}));
    const keys2 = ok(derivePairingKeys(ok(parsePairingString(req2.pairingString!))));
    const approval2 = pairingApprovalOf(
      sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
      [
        { genesis: genesisA, approver: approverId, record: f.admissionRecord },
        { genesis: genesisB, approver: approverId, record: f.admissionRecord },
      ]
    );
    submitted!.approvalHex = toHex(ok(encodePairingApproval(approval2)));
    submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys2, approval2)));
    await expect(Effect.runPromise(p2.accountPairingRequest())).rejects.toThrow('e2ee_storage');

    const cold2 = makeAccountPairing({
      account: 'acct1111',
      store: store as never,
      relay: makeRelay() as never,
      deviceName: 'Test Device',
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: makeWorkspaces,
    });
    await Effect.runPromise(cold2.cancelAccountPairing({ expectedLookupId: req2.lookupId }));
    expect(joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesisA)}:ws-a`)).toBe(
      true
    );
    expect(joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesisB)}:ws-b`)).toBe(
      false
    );

    bNetworkDown = false;
    const retryB = await Effect.runPromise(cold2.requestAccountPairing({ workspaceId: 'ws-b' }));
    expect(retryB.status).toBe('waiting');
    expect(submitCalls).toBe(2);

    const retryA = await Effect.runPromise(cold2.requestAccountPairing({ workspaceId: 'ws-a' }));
    expect(retryA.status).toBe('upgrade-required');
    expect(submitCalls).toBe(2);
  });

  it('reverifyUnfinished fails closed on network, tracks per-workspace done, stays read-only on cancel, and never swallows genesis write errors', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const approverId = new Uint8Array(32).fill(7);

    const makeMemoryStore = (opts?: {
      failHaltTxOnce?: boolean;
      failGenesisWriteOnce?: boolean;
    }) => {
      const halted = new Set<string>();
      const terminals = new Map<string, string>();
      const joinedByLookup = new Map<string, Set<string>>();
      let failHaltTxOnce = opts?.failHaltTxOnce ?? false;
      let failGenesisWriteOnce = opts?.failGenesisWriteOnce ?? false;
      const requests: {
        lookupId: string;
        request: Uint8Array;
        requestTag: string;
        direction: 'requester-shows' | 'approver-shows';
        expiresAt: number;
      }[] = [];
      const store = {
        terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
        settle: (id: string, _role: 'requester' | 'approver', state: string) =>
          Effect.sync(() => {
            if (!terminals.has(id)) terminals.set(id, state);
          }),
        isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
        recordUpgradeHalt: (id: string) =>
          Effect.sync(() => {
            halted.add(id);
          }),
        recordUpgradeHaltWithEntries: (
          lookupId: string,
          _at: number,
          entries: readonly { lookupId: string; workspaceId: string }[]
        ) =>
          Effect.suspend(() => {
            if (failHaltTxOnce) {
              failHaltTxOnce = false;
              return Effect.fail(new Error('halt tx rollback'));
            }
            halted.add(lookupId);
            for (const entry of entries) {
              const set = joinedByLookup.get(entry.lookupId) ?? new Set<string>();
              set.add(entry.workspaceId);
              joinedByLookup.set(entry.lookupId, set);
            }
            return Effect.void;
          }),
        latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
        hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
        insertRequest: (row: (typeof requests)[number]) =>
          Effect.sync(() => {
            requests.push(row);
          }),
        joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
        addJoined: (id: string, ws: string) =>
          Effect.suspend(() => {
            if (failGenesisWriteOnce && ws.startsWith('genesis:')) {
              failGenesisWriteOnce = false;
              return Effect.fail(new Error('genesis write failed'));
            }
            const set = joinedByLookup.get(id) ?? new Set<string>();
            set.add(ws);
            joinedByLookup.set(id, set);
            return Effect.void;
          }),
        approvedRequest: () => Effect.succeed(null),
        insertApprovedRequest: () => Effect.void,
        admissionsByLookup: () => Effect.succeed([]),
        admissionByKey: () => Effect.succeed(null),
        insertAdmission: () => Effect.void,
        setAdmissionInvitation: () => Effect.void,
      };
      return { store, halted, terminals, joinedByLookup, requests };
    };

    const genesis1 = new Uint8Array(32).fill(0xa1);
    const genesis2 = new Uint8Array(32).fill(0xa2);
    const genesis3 = new Uint8Array(32).fill(0xa3);
    const genesis4 = new Uint8Array(32).fill(0xa4);
    const genesis5 = new Uint8Array(32).fill(0xa5);

    {
      const { store, terminals, joinedByLookup } = makeMemoryStore({ failHaltTxOnce: true });
      let submitCalls = 0;
      let submitted: {
        lookupId: string;
        requestHex: string;
        approvalHex?: string;
        approvalTagHex?: string;
      } | null = null;
      const makeRelay = () => ({
        submit: (req: { lookupId: string; requestHex: string }) =>
          Effect.sync(() => {
            submitCalls++;
            submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
          }),
        claim: () =>
          Effect.sync(() => ({
            status: 'approved' as const,
            approvals: submitted?.approvalHex
              ? [
                  {
                    approvalHex: submitted.approvalHex,
                    approvalTagHex: submitted.approvalTagHex!,
                    invitations: [],
                  },
                ]
              : [],
            invitations: [],
          })),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      });
      let mode: 'upgrade' | 'network' = 'upgrade';
      const makeWorkspaces = () =>
        Effect.succeed([
          {
            workspaceId: 'ws-net-a',
            name: 'Net A',
            genesis: genesis1,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              mode === 'network'
                ? Effect.fail(new Error('network unreachable'))
                : Effect.fail(
                    Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
                  ),
          },
        ]);
      const p = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const req = await Effect.runPromise(p.requestAccountPairing({}));
      const keys = ok(derivePairingKeys(ok(parsePairingString(req.pairingString!))));
      const approval = pairingApprovalOf(
        sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
        [{ genesis: genesis1, approver: approverId, record: f.admissionRecord }]
      );
      submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
      submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));
      await expect(Effect.runPromise(p.accountPairingRequest())).rejects.toThrow('e2ee_storage');

      mode = 'network';
      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      await expect(Effect.runPromise(cold.accountPairingRequest())).rejects.toThrow(
        'network unreachable'
      );
      expect(terminals.get(req.lookupId)).toBeUndefined();
      expect(
        [...(joinedByLookup.get(req.lookupId) ?? [])].some((e) => e.startsWith('verify:done:1'))
      ).toBe(false);
      await expect(
        Effect.runPromise(cold.requestAccountPairing({ workspaceId: 'ws-net-a' }))
      ).rejects.toThrow('network unreachable');
      expect(submitCalls).toBe(1);

      mode = 'upgrade';
      const recovered = await Effect.runPromise(cold.accountPairingRequest());
      expect(recovered?.status).toBe('upgrade-required');
      expect(
        joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesis1)}:ws-net-a`)
      ).toBe(true);
    }

    {
      const { store, joinedByLookup } = makeMemoryStore({ failHaltTxOnce: true });
      let submitCalls = 0;
      let submitted: {
        lookupId: string;
        requestHex: string;
        approvalHex?: string;
        approvalTagHex?: string;
      } | null = null;
      const makeRelay = () => ({
        submit: (req: { lookupId: string; requestHex: string }) =>
          Effect.sync(() => {
            submitCalls++;
            submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
          }),
        claim: () =>
          Effect.sync(() => ({
            status: 'approved' as const,
            approvals: submitted?.approvalHex
              ? [
                  {
                    approvalHex: submitted.approvalHex,
                    approvalTagHex: submitted.approvalTagHex!,
                    invitations: [],
                  },
                ]
              : [],
            invitations: [],
          })),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      });
      let includeB = true;
      let upgraded = false;
      const makeWorkspaces = (_hints?: unknown, filter?: { workspaceId?: string }) => {
        const all = [
          {
            workspaceId: 'ws-ab-a',
            name: 'AB A',
            genesis: genesis2,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(2),
              }),
            admissionSigner: () =>
              upgraded
                ? Effect.fail(
                    Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
                  )
                : Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.suspend(() => {
                upgraded = true;
                return Effect.fail(
                  Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
                );
              }),
          },
          ...(includeB
            ? [
                {
                  workspaceId: 'ws-ab-b',
                  name: 'AB B',
                  genesis: genesis3,
                  identity: () =>
                    Effect.succeed({
                      possessionEvidence: f.newDeviceAdmission.evidence,
                      credentialHash: new Uint8Array(32).fill(3),
                    }),
                  admissionSigner: () =>
                    Effect.fail(
                      Object.assign(new Error('e2ee_upgrade-required'), {
                        code: 'upgrade-required',
                      })
                    ),
                  acceptHistory: () =>
                    Effect.fail(
                      Object.assign(new Error('e2ee_upgrade-required'), {
                        code: 'upgrade-required',
                      })
                    ),
                },
              ]
            : []),
        ];
        return Effect.succeed(
          filter?.workspaceId ? all.filter((w) => w.workspaceId === filter.workspaceId) : all
        );
      };
      const p = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const req = await Effect.runPromise(p.requestAccountPairing({}));
      const keys = ok(derivePairingKeys(ok(parsePairingString(req.pairingString!))));
      const approval = pairingApprovalOf(
        sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
        [
          { genesis: genesis2, approver: approverId, record: f.admissionRecord },
          { genesis: genesis3, approver: approverId, record: f.admissionRecord },
        ]
      );
      submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
      submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));
      await expect(Effect.runPromise(p.accountPairingRequest())).rejects.toThrow('e2ee_storage');

      includeB = false;
      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const firstCold = await Effect.runPromise(cold.accountPairingRequest());
      expect(firstCold?.status).toBe('upgrade-required');
      expect(
        joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesis2)}:ws-ab-a`)
      ).toBe(true);
      await expect(
        Effect.runPromise(cold.cancelAccountPairing({ expectedLookupId: req.lookupId }))
      ).rejects.toThrow('e2ee_network');

      includeB = true;
      await Effect.runPromise(cold.cancelAccountPairing({ expectedLookupId: req.lookupId }));
      expect(
        joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(genesis3)}:ws-ab-b`)
      ).toBe(true);
      const retryB = await Effect.runPromise(
        cold.requestAccountPairing({ workspaceId: 'ws-ab-b' })
      );
      expect(retryB.status).toBe('upgrade-required');
      expect(submitCalls).toBe(1);
    }

    {
      const { store, joinedByLookup } = makeMemoryStore();
      let nowMs = 1_700_000_000_000;
      let submitted: {
        lookupId: string;
        requestHex: string;
        approvalHex?: string;
        approvalTagHex?: string;
      } | null = null;
      const makeRelay = () => ({
        submit: (req: { lookupId: string; requestHex: string }) =>
          Effect.sync(() => {
            submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
          }),
        claim: () => Effect.succeed({ status: 'waiting' as const, approvals: [], invitations: [] }),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      });
      let acceptHistoryCalls = 0;
      const makeWorkspaces = () =>
        Effect.succeed([
          {
            workspaceId: 'ws-ro',
            name: 'ReadOnly',
            genesis: genesis4,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(4),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.sync(() => {
                acceptHistoryCalls++;
              }),
          },
        ]);
      const p = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        now: () => nowMs,
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const req = await Effect.runPromise(p.requestAccountPairing({}));
      const hashHex = toHex(sha256(f.admissionRecord));
      const set = joinedByLookup.get(req.lookupId) ?? new Set<string>();
      set.add(`verify:accept:1:${toHex(genesis4)}:${hashHex}:ws-ro`);
      joinedByLookup.set(req.lookupId, set);

      nowMs += 30 * 60 * 1000;
      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        now: () => nowMs,
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      await Effect.runPromise(cold.cancelAccountPairing({ expectedLookupId: req.lookupId }));
      expect(acceptHistoryCalls).toBe(0);
      expect(joinedByLookup.get(req.lookupId)?.has('ws-ro')).toBe(false);
    }

    {
      const { store, terminals, joinedByLookup } = makeMemoryStore({ failGenesisWriteOnce: true });
      const makeRelay = () => ({
        submit: () => Effect.void,
        claim: () => Effect.succeed({ status: 'waiting' as const, approvals: [], invitations: [] }),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      });
      const makeWorkspaces = () =>
        Effect.succeed([
          {
            workspaceId: 'ws-gen',
            name: 'Genesis Fail',
            genesis: genesis5,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(5),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.void,
          },
        ]);
      const p = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const req = await Effect.runPromise(p.requestAccountPairing({}));
      const hashHex = toHex(sha256(f.admissionRecord));
      const set = joinedByLookup.get(req.lookupId) ?? new Set<string>();
      set.add(`verify:accept:1:${toHex(genesis5)}:${hashHex}:ws-gen`);
      joinedByLookup.set(req.lookupId, set);

      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      await expect(Effect.runPromise(cold.accountPairingRequest())).rejects.toThrow('e2ee_storage');
      expect(terminals.get(req.lookupId)).toBeUndefined();
      expect(joinedByLookup.get(req.lookupId)?.has('ws-gen')).toBe(false);

      const recovered = await Effect.runPromise(cold.accountPairingRequest());
      expect(recovered?.status).toBe('joined');
      expect(terminals.get(req.lookupId)).toBe('approved');
    }
  });

  it('never bypasses ledger reverify via stale locallyJoinedWorkspaces, queues all batch joined writes, retries empty workspace list, and re-checks expiry per item', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const approverId = new Uint8Array(32).fill(7);

    const makeStore = (opts?: { failGenesisFor?: string }) => {
      const halted = new Set<string>();
      const terminals = new Map<string, string>();
      const joinedByLookup = new Map<string, Set<string>>();
      let failGenesisFor = opts?.failGenesisFor;
      const requests: {
        lookupId: string;
        request: Uint8Array;
        requestTag: string;
        direction: 'requester-shows' | 'approver-shows';
        expiresAt: number;
      }[] = [];
      const store = {
        terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
        settle: (id: string, _role: 'requester' | 'approver', state: string) =>
          Effect.sync(() => {
            if (!terminals.has(id)) terminals.set(id, state);
          }),
        isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
        recordUpgradeHalt: (id: string) =>
          Effect.sync(() => {
            halted.add(id);
          }),
        recordUpgradeHaltWithEntries: (
          lookupId: string,
          _at: number,
          entries: readonly { lookupId: string; workspaceId: string }[]
        ) =>
          Effect.sync(() => {
            halted.add(lookupId);
            for (const entry of entries) {
              const set = joinedByLookup.get(entry.lookupId) ?? new Set<string>();
              set.add(entry.workspaceId);
              joinedByLookup.set(entry.lookupId, set);
            }
          }),
        latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
        hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
        insertRequest: (row: (typeof requests)[number]) =>
          Effect.sync(() => {
            requests.push(row);
          }),
        joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
        addJoined: (id: string, ws: string) =>
          Effect.suspend(() => {
            if (failGenesisFor && ws === failGenesisFor) {
              failGenesisFor = undefined;
              return Effect.fail(new Error('transient genesis write failure'));
            }
            const set = joinedByLookup.get(id) ?? new Set<string>();
            set.add(ws);
            joinedByLookup.set(id, set);
            return Effect.void;
          }),
        approvedRequest: () => Effect.succeed(null),
        insertApprovedRequest: () => Effect.void,
        admissionsByLookup: () => Effect.succeed([]),
        admissionByKey: () => Effect.succeed(null),
        insertAdmission: () => Effect.void,
        setAdmissionInvitation: () => Effect.void,
      };
      return { store, halted, terminals, joinedByLookup, requests };
    };

    const g1 = new Uint8Array(32).fill(0xb1);
    const g2 = new Uint8Array(32).fill(0xb2);
    const g3 = new Uint8Array(32).fill(0xb3);
    const g4 = new Uint8Array(32).fill(0xb4);
    const g5 = new Uint8Array(32).fill(0xb5);
    const g6 = new Uint8Array(32).fill(0xb6);
    const hashHex = toHex(sha256(f.admissionRecord));

    {
      const { store, joinedByLookup } = makeStore();
      const relay = {
        submit: () => Effect.void,
        claim: () => Effect.succeed({ status: 'waiting' as const, approvals: [], invitations: [] }),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      };
      const makeWorkspaces = () =>
        Effect.succeed([
          {
            workspaceId: 'ws-stale-local',
            name: 'Stale Local',
            genesis: g1,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () =>
              Effect.fail(
                Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
              ),
            acceptHistory: () =>
              Effect.fail(
                Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
              ),
          },
        ]);
      const p = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: relay as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const req = await Effect.runPromise(p.requestAccountPairing({}));
      const set = joinedByLookup.get(req.lookupId) ?? new Set<string>();
      set.add(`verify:accept:1:${toHex(g1)}:${hashHex}:ws-stale-local`);
      joinedByLookup.set(req.lookupId, set);

      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: relay as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
        locallyJoinedWorkspaces: () =>
          Effect.succeed([{ workspaceId: 'ws-stale-local', genesisHex: toHex(g1) }]),
      });
      const state = await Effect.runPromise(cold.accountPairingRequest());
      expect(state?.status).toBe('upgrade-required');
      expect(
        joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(g1)}:ws-stale-local`)
      ).toBe(true);
    }

    {
      const { store, joinedByLookup } = makeStore({
        failGenesisFor: `genesis:${toHex(g2)}:ws-batch-a`,
      });
      let submitted: {
        lookupId: string;
        requestHex: string;
        approvalHex?: string;
        approvalTagHex?: string;
      } | null = null;
      const relay = {
        submit: (req: { lookupId: string; requestHex: string }) =>
          Effect.sync(() => {
            submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
          }),
        claim: () =>
          Effect.sync(() => ({
            status: 'approved' as const,
            approvals: submitted?.approvalHex
              ? [
                  {
                    approvalHex: submitted.approvalHex,
                    approvalTagHex: submitted.approvalTagHex!,
                    invitations: [],
                  },
                ]
              : [],
            invitations: [],
          })),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      };
      const makeWorkspaces = () =>
        Effect.succeed([
          {
            workspaceId: 'ws-batch-a',
            name: 'Batch A',
            genesis: g2,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(2),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.void,
          },
          {
            workspaceId: 'ws-batch-b',
            name: 'Batch B',
            genesis: g3,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(3),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () => Effect.void,
          },
        ]);
      const p = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: relay as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const req = await Effect.runPromise(p.requestAccountPairing({}));
      const keys = ok(derivePairingKeys(ok(parsePairingString(req.pairingString!))));
      const approval = pairingApprovalOf(
        sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
        [
          { genesis: g2, approver: approverId, record: f.admissionRecord },
          { genesis: g3, approver: approverId, record: f.admissionRecord },
        ]
      );
      submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
      submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));
      await expect(Effect.runPromise(p.accountPairingRequest())).rejects.toThrow('e2ee_storage');

      const retry = await Effect.runPromise(p.accountPairingRequest());
      expect(retry?.status).toBe('joined');
      expect(joinedByLookup.get(req.lookupId)?.has('ws-batch-a')).toBe(true);
      expect(joinedByLookup.get(req.lookupId)?.has('ws-batch-b')).toBe(true);
      expect(joinedByLookup.get('upgrade-halt:workspace')).toBeUndefined();
    }

    {
      const { store, joinedByLookup } = makeStore();
      let submitCalls = 0;
      const relay = {
        submit: () =>
          Effect.sync(() => {
            submitCalls++;
          }),
        claim: () => Effect.succeed({ status: 'waiting' as const, approvals: [], invitations: [] }),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      };
      let listReady = true;
      const makeWorkspaces = () =>
        Effect.succeed(
          listReady
            ? [
                {
                  workspaceId: 'ws-empty-list',
                  name: 'Empty List',
                  genesis: g4,
                  identity: () =>
                    Effect.succeed({
                      possessionEvidence: f.newDeviceAdmission.evidence,
                      credentialHash: new Uint8Array(32).fill(4),
                    }),
                  admissionSigner: () => Effect.succeed(approverId),
                  acceptHistory: () => Effect.void,
                },
              ]
            : []
        );
      const p = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: relay as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const req = await Effect.runPromise(p.requestAccountPairing({}));
      const set = joinedByLookup.get(req.lookupId) ?? new Set<string>();
      set.add(`verify:accept:1:${toHex(g4)}:${hashHex}:ws-empty-list`);
      joinedByLookup.set(req.lookupId, set);

      listReady = false;
      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: relay as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      await expect(Effect.runPromise(cold.accountPairingRequest())).rejects.toThrow('e2ee_network');
      await expect(
        Effect.runPromise(cold.requestAccountPairing({ workspaceId: 'ws-empty-list' }))
      ).rejects.toThrow('e2ee_network');
      expect(submitCalls).toBe(1);

      listReady = true;
      const recovered = await Effect.runPromise(cold.accountPairingRequest());
      expect(recovered?.status).toBe('joined');
    }

    {
      const { store, joinedByLookup } = makeStore();
      let nowMs = 1_700_000_000_000;
      const relay = {
        submit: () => Effect.void,
        claim: () => Effect.succeed({ status: 'waiting' as const, approvals: [], invitations: [] }),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      };
      let acceptBCalls = 0;
      const makeWorkspaces = () =>
        Effect.succeed([
          {
            workspaceId: 'ws-exp-a',
            name: 'Exp A',
            genesis: g5,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(5),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.sync(() => {
                nowMs += 60_000;
              }),
          },
          {
            workspaceId: 'ws-exp-b',
            name: 'Exp B',
            genesis: g6,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(6),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.sync(() => {
                acceptBCalls++;
              }),
          },
        ]);
      const p = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: relay as never,
        deviceName: 'Test Device',
        now: () => nowMs,
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const req = await Effect.runPromise(p.requestAccountPairing({ expiresAt: nowMs + 1_000 }));
      const set = joinedByLookup.get(req.lookupId) ?? new Set<string>();
      set.add(`verify:accept:1:${toHex(g5)}:${hashHex}:ws-exp-a`);
      set.add(`verify:accept:1:${toHex(g6)}:${hashHex}:ws-exp-b`);
      joinedByLookup.set(req.lookupId, set);

      nowMs += 999;
      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: relay as never,
        deviceName: 'Test Device',
        now: () => nowMs,
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      await Effect.runPromise(cold.accountPairingRequest());
      expect(acceptBCalls).toBe(0);
      expect(joinedByLookup.get(req.lookupId)?.has('ws-exp-a')).toBe(true);
      expect(joinedByLookup.get(req.lookupId)?.has('ws-exp-b')).toBe(false);
    }
  });

  it('never heals unfinished halted sibling from stale local keys and restores joined receipt after read-only expired reverify', async () => {
    const { makeAccountPairing, pairingApprovalOf } = await import('../src/account-pairing');
    const { derivePairingKeys, encodePairingApproval, pairingApprovalTag, parsePairingString } =
      await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();
    const approverId = new Uint8Array(32).fill(7);
    const hashHex = toHex(sha256(f.admissionRecord));

    const makeStore = (opts?: { failHaltTxOnce?: boolean }) => {
      const halted = new Set<string>();
      const terminals = new Map<string, string>();
      const joinedByLookup = new Map<string, Set<string>>();
      let failHaltTxOnce = opts?.failHaltTxOnce ?? false;
      const requests: {
        lookupId: string;
        request: Uint8Array;
        requestTag: string;
        direction: 'requester-shows' | 'approver-shows';
        expiresAt: number;
      }[] = [];
      const store = {
        terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
        settle: (id: string, _role: 'requester' | 'approver', state: string) =>
          Effect.sync(() => {
            if (!terminals.has(id)) terminals.set(id, state);
          }),
        isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
        recordUpgradeHalt: (id: string) =>
          Effect.sync(() => {
            halted.add(id);
          }),
        recordUpgradeHaltWithEntries: (
          lookupId: string,
          _at: number,
          entries: readonly { lookupId: string; workspaceId: string }[]
        ) =>
          Effect.suspend(() => {
            if (failHaltTxOnce) {
              failHaltTxOnce = false;
              return Effect.fail(new Error('halt tx rollback'));
            }
            halted.add(lookupId);
            for (const entry of entries) {
              const set = joinedByLookup.get(entry.lookupId) ?? new Set<string>();
              set.add(entry.workspaceId);
              joinedByLookup.set(entry.lookupId, set);
            }
            return Effect.void;
          }),
        latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
        hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
        insertRequest: (row: (typeof requests)[number]) =>
          Effect.sync(() => {
            requests.push(row);
          }),
        joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
        addJoined: (id: string, ws: string) =>
          Effect.sync(() => {
            const set = joinedByLookup.get(id) ?? new Set<string>();
            set.add(ws);
            joinedByLookup.set(id, set);
          }),
        approvedRequest: () => Effect.succeed(null),
        insertApprovedRequest: () => Effect.void,
        admissionsByLookup: () => Effect.succeed([]),
        admissionByKey: () => Effect.succeed(null),
        insertAdmission: () => Effect.void,
        setAdmissionInvitation: () => Effect.void,
      };
      return { store, halted, terminals, joinedByLookup, requests };
    };

    const gA = new Uint8Array(32).fill(0xc1);
    const gB = new Uint8Array(32).fill(0xc2);
    const gExp = new Uint8Array(32).fill(0xc3);

    {
      const { store, joinedByLookup } = makeStore({ failHaltTxOnce: true });
      let submitCalls = 0;
      let submitted: {
        lookupId: string;
        requestHex: string;
        approvalHex?: string;
        approvalTagHex?: string;
      } | null = null;
      const makeRelay = () => ({
        submit: (req: { lookupId: string; requestHex: string }) =>
          Effect.sync(() => {
            submitCalls++;
            submitted = { lookupId: req.lookupId, requestHex: req.requestHex };
          }),
        claim: () =>
          Effect.sync(() => ({
            status: 'approved' as const,
            approvals: submitted?.approvalHex
              ? [
                  {
                    approvalHex: submitted.approvalHex,
                    approvalTagHex: submitted.approvalTagHex!,
                    invitations: [],
                  },
                ]
              : [],
            invitations: [],
          })),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      });
      let includeB = true;
      let upgraded = false;
      const makeWorkspaces = (_hints?: unknown, filter?: { workspaceId?: string }) => {
        const all = [
          {
            workspaceId: 'ws-stale-a',
            name: 'Stale A',
            genesis: gA,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(1),
              }),
            admissionSigner: () =>
              upgraded
                ? Effect.fail(
                    Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
                  )
                : Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.suspend(() => {
                upgraded = true;
                return Effect.fail(
                  Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
                );
              }),
          },
          ...(includeB
            ? [
                {
                  workspaceId: 'ws-stale-b',
                  name: 'Stale B',
                  genesis: gB,
                  identity: () =>
                    Effect.succeed({
                      possessionEvidence: f.newDeviceAdmission.evidence,
                      credentialHash: new Uint8Array(32).fill(2),
                    }),
                  admissionSigner: () =>
                    Effect.fail(
                      Object.assign(new Error('e2ee_upgrade-required'), {
                        code: 'upgrade-required',
                      })
                    ),
                  acceptHistory: () =>
                    Effect.fail(
                      Object.assign(new Error('e2ee_upgrade-required'), {
                        code: 'upgrade-required',
                      })
                    ),
                },
              ]
            : []),
        ];
        return Effect.succeed(
          filter?.workspaceId ? all.filter((w) => w.workspaceId === filter.workspaceId) : all
        );
      };
      const p = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const req = await Effect.runPromise(p.requestAccountPairing({}));
      const keys = ok(derivePairingKeys(ok(parsePairingString(req.pairingString!))));
      const approval = pairingApprovalOf(
        sha256(new Uint8Array(Buffer.from(submitted!.requestHex, 'hex'))),
        [
          { genesis: gA, approver: approverId, record: f.admissionRecord },
          { genesis: gB, approver: approverId, record: f.admissionRecord },
        ]
      );
      submitted!.approvalHex = toHex(ok(encodePairingApproval(approval)));
      submitted!.approvalTagHex = toHex(ok(pairingApprovalTag(keys, approval)));
      await expect(Effect.runPromise(p.accountPairingRequest())).rejects.toThrow('e2ee_storage');

      includeB = false;
      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: makeRelay() as never,
        deviceName: 'Test Device',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
        locallyJoinedWorkspaces: (geneses) =>
          Effect.succeed(
            geneses.has(toHex(gB)) ? [{ workspaceId: 'ws-stale-b', genesisHex: toHex(gB) }] : []
          ),
      });
      const firstCold = await Effect.runPromise(cold.accountPairingRequest());
      expect(firstCold?.status).toBe('upgrade-required');
      expect(joinedByLookup.get(req.lookupId)?.has('ws-stale-b')).toBe(false);

      includeB = true;
      await Effect.runPromise(cold.cancelAccountPairing({ expectedLookupId: req.lookupId }));
      expect(
        joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${toHex(gB)}:ws-stale-b`)
      ).toBe(true);
      const retryB = await Effect.runPromise(
        cold.requestAccountPairing({ workspaceId: 'ws-stale-b' })
      );
      expect(retryB.status).toBe('upgrade-required');
      expect(submitCalls).toBe(1);
    }

    {
      const { store, terminals, joinedByLookup } = makeStore();
      let nowMs = 1_700_000_000_000;
      let acceptCalls = 0;
      const relay = {
        submit: () => Effect.void,
        claim: () => Effect.succeed({ status: 'waiting' as const, approvals: [], invitations: [] }),
        lookup: () => Effect.succeed(null),
        approve: () => Effect.void,
        decline: () => Effect.void,
      };
      const makeWorkspaces = () =>
        Effect.succeed([
          {
            workspaceId: 'ws-exp-installed',
            name: 'Expired Installed',
            genesis: gExp,
            identity: () =>
              Effect.succeed({
                possessionEvidence: f.newDeviceAdmission.evidence,
                credentialHash: new Uint8Array(32).fill(3),
              }),
            admissionSigner: () => Effect.succeed(approverId),
            acceptHistory: () =>
              Effect.sync(() => {
                acceptCalls++;
              }),
            isLocallyJoined: () => Effect.succeed(true),
          },
        ]);
      const p = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: relay as never,
        deviceName: 'Test Device',
        now: () => nowMs,
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const req = await Effect.runPromise(p.requestAccountPairing({}));
      const set = joinedByLookup.get(req.lookupId) ?? new Set<string>();
      set.add(`verify:accept:1:${toHex(gExp)}:${hashHex}:ws-exp-installed`);
      joinedByLookup.set(req.lookupId, set);

      nowMs += 30 * 60 * 1000;
      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: relay as never,
        deviceName: 'Test Device',
        now: () => nowMs,
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: makeWorkspaces,
      });
      const state = await Effect.runPromise(cold.accountPairingRequest());
      expect(acceptCalls).toBe(0);
      expect(state?.status).toBe('joined');
      expect(terminals.get(req.lookupId)).toBe('approved');
      expect(joinedByLookup.get(req.lookupId)?.has('ws-exp-installed')).toBe(true);
    }
  });

  it('rejects revoked device during read-only recovery and retries transient local-install read errors without expiring', async () => {
    const { makeAccountPairing } = await import('../src/account-pairing');
    const { makePortableAccountPairingRequester } = await import('../src/account-requester');
    const { encodePairingRequest } = await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();

    const revokePrepared = ok(
      prepareLedgerCommand(f.view, f.owner.deviceId, {
        _tag: 'RevokeDevice',
        target: f.newDevice.deviceId,
      })
    );
    const revokeRecord = await Effect.runPromise(
      signLedgerRecord(revokePrepared, f.owner.ledgerSigner)
    );
    const recordsWithRevoke = [...f.records, revokeRecord];
    const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
    const genesisHex = toHex(f.genesis.toBytes());
    const admissionHashHex = toHex(hashRecordBytes(f.admissionRecord).toBytes());

    const makeStore = () => {
      const halted = new Set<string>();
      const terminals = new Map<string, string>();
      const joinedByLookup = new Map<string, Set<string>>();
      const requests: {
        lookupId: string;
        request: Uint8Array;
        requestTag: string;
        direction: 'requester-shows' | 'approver-shows';
        expiresAt: number;
      }[] = [];
      const store = {
        terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
        settle: (id: string, _role: 'requester' | 'approver', state: string) =>
          Effect.sync(() => {
            if (!terminals.has(id)) terminals.set(id, state);
          }),
        isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
        recordUpgradeHalt: (id: string) =>
          Effect.sync(() => {
            halted.add(id);
          }),
        latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
        hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
        insertRequest: (row: (typeof requests)[number]) =>
          Effect.sync(() => {
            requests.push(row);
          }),
        joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
        addJoined: (id: string, ws: string) =>
          Effect.sync(() => {
            const set = joinedByLookup.get(id) ?? new Set<string>();
            set.add(ws);
            joinedByLookup.set(id, set);
          }),
        approvedRequest: () => Effect.succeed(null),
        insertApprovedRequest: () => Effect.void,
        admissionsByLookup: () => Effect.succeed([]),
        admissionByKey: () => Effect.succeed(null),
        insertAdmission: () => Effect.void,
        setAdmissionInvitation: () => Effect.void,
      };
      return { store, terminals, joinedByLookup };
    };

    {
      const { store, terminals, joinedByLookup } = makeStore();
      const lookupId = '11'.repeat(16);
      const requestBytes = ok(
        encodePairingRequest({
          account: 'acct1111',
          lookupId: new Uint8Array(Buffer.from(lookupId, 'hex')),
          direction: 'requester-shows',
          deviceName: 'Mobile',
          expiresAt: Date.now() + 600_000,
          rows: [
            {
              genesis: f.genesis.toBytes(),
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(5),
            },
          ],
        })
      );
      await Effect.runPromise(
        store.insertRequest({
          lookupId,
          request: requestBytes,
          requestTag: '22'.repeat(32),
          direction: 'requester-shows',
          expiresAt: Date.now() + 600_000,
        })
      );
      await Effect.runPromise(
        store.addJoined(lookupId, `verify:accept:1:${genesisHex}:${admissionHashHex}:ws-revoked`)
      );

      const requester = makePortableAccountPairingRequester({
        accountId: 'acct1111',
        workspaces: () => [{ workspaceId: 'ws-revoked', name: 'Revoked', genesisHash: genesisHex }],
        history: () => Effect.die('should use joinSource'),
        joinSource: () => makeMemoryJoinSource(recordsWithRevoke, snapshots),
        host: () =>
          Effect.succeed({
            workspaceId: 'ws-revoked',
            genesisHash: genesisHex,
            pendingPersonalJoin: () => Effect.succeed(null),
            prepareAccountIdentity: () => Effect.die('should not prepare'),
            acceptAccountHistory: () => Effect.die('should not accept'),
            activate: () => Effect.die('should not activate'),
          }),
      });
      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: {
          submit: () => Effect.die('unused'),
          read: () => Effect.succeed(null),
          decline: () => Effect.void,
          publish: () => Effect.void,
          claim: () => Effect.succeed(null),
        },
        deviceName: 'Mobile',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: requester,
        locallyJoinedWorkspaces: () => Effect.succeed([{ workspaceId: 'ws-revoked', genesisHex }]),
      });
      const state = await Effect.runPromise(cold.accountPairingRequest());
      expect(state?.status).toBe('expired');
      expect(terminals.get(lookupId)).toBe('expired');
      expect(joinedByLookup.get(lookupId)?.has('ws-revoked')).toBe(false);
    }

    {
      const { store, terminals, joinedByLookup } = makeStore();
      let nowMs = 1_700_000_000_000;
      const gTransient = new Uint8Array(32).fill(0xd1);
      const gTransientHex = toHex(gTransient);
      const hashHex = toHex(sha256(f.admissionRecord));
      const lookupId = '33'.repeat(16);
      const requestBytes = ok(
        encodePairingRequest({
          account: 'acct1111',
          lookupId: new Uint8Array(Buffer.from(lookupId, 'hex')),
          direction: 'requester-shows',
          deviceName: 'Mobile',
          expiresAt: nowMs + 60_000,
          rows: [
            {
              genesis: gTransient,
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(6),
            },
          ],
        })
      );
      await Effect.runPromise(
        store.insertRequest({
          lookupId,
          request: requestBytes,
          requestTag: '44'.repeat(32),
          direction: 'requester-shows',
          expiresAt: nowMs + 60_000,
        })
      );
      await Effect.runPromise(
        store.addJoined(lookupId, `verify:accept:1:${gTransientHex}:${hashHex}:ws-transient`)
      );

      nowMs += 30 * 60 * 1000;
      let failLocalReadOnce = true;
      const approverId = new Uint8Array(32).fill(7);
      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: {
          submit: () => Effect.die('unused'),
          read: () => Effect.succeed(null),
          decline: () => Effect.void,
          publish: () => Effect.void,
          claim: () => Effect.succeed(null),
        },
        deviceName: 'Mobile',
        now: () => nowMs,
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: () =>
          Effect.succeed([
            {
              workspaceId: 'ws-transient',
              name: 'Transient Local Read',
              genesis: gTransient,
              identity: () => Effect.die('unused'),
              admissionSigner: () => Effect.succeed(approverId),
              verifyActiveAdmission: () => Effect.succeed(true),
              acceptHistory: () => Effect.die('must not call acceptHistory after expiry'),
            },
          ]),
        locallyJoinedWorkspaces: () =>
          Effect.suspend(() => {
            if (failLocalReadOnce) {
              failLocalReadOnce = false;
              return Effect.fail(new Error('idb read failed'));
            }
            return Effect.succeed([{ workspaceId: 'ws-transient', genesisHex: gTransientHex }]);
          }),
      });
      await expect(Effect.runPromise(cold.accountPairingRequest())).rejects.toThrow(
        'idb read failed'
      );
      expect(terminals.get(lookupId)).toBeUndefined();
      expect(
        [...(joinedByLookup.get(lookupId) ?? [])].some((e) => e.startsWith('verify:done:'))
      ).toBe(false);

      const recovered = await Effect.runPromise(cold.accountPairingRequest());
      expect(recovered?.status).toBe('joined');
      expect(terminals.get(lookupId)).toBe('approved');
      expect(joinedByLookup.get(lookupId)?.has('ws-transient')).toBe(true);
    }
  }, 30_000);

  it('never heals revoked sibling as joined on halted batch and allows cancelling after member removal (tag 10)', async () => {
    const { makeAccountPairing } = await import('../src/account-pairing');
    const { makePortableAccountPairingRequester } = await import('../src/account-requester');
    const { encodePairingRequest } = await import('@lody/e2ee-core/protocol');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const f = await buildCheckpointedLedger();

    const makeStore = () => {
      const halted = new Set<string>();
      const terminals = new Map<string, string>();
      const joinedByLookup = new Map<string, Set<string>>();
      const requests: {
        lookupId: string;
        request: Uint8Array;
        requestTag: string;
        direction: 'requester-shows' | 'approver-shows';
        expiresAt: number;
      }[] = [];
      const store = {
        terminal: (id: string) => Effect.succeed((terminals.get(id) as never) ?? null),
        settle: (id: string, _role: 'requester' | 'approver', state: string) =>
          Effect.sync(() => {
            if (!terminals.has(id)) terminals.set(id, state);
          }),
        isUpgradeHalted: (id: string) => Effect.succeed(halted.has(id)),
        recordUpgradeHalt: (id: string) =>
          Effect.sync(() => {
            halted.add(id);
          }),
        recordUpgradeHaltWithEntries: (
          lookupId: string,
          _at: number,
          entries: readonly { lookupId: string; workspaceId: string }[]
        ) =>
          Effect.sync(() => {
            halted.add(lookupId);
            for (const entry of entries) {
              const set = joinedByLookup.get(entry.lookupId) ?? new Set<string>();
              set.add(entry.workspaceId);
              joinedByLookup.set(entry.lookupId, set);
            }
          }),
        latestRequest: () => Effect.succeed(requests.at(-1) ?? null),
        hasRequest: (id: string) => Effect.succeed(requests.some((r) => r.lookupId === id)),
        insertRequest: (row: (typeof requests)[number]) =>
          Effect.sync(() => {
            requests.push(row);
          }),
        joined: (id: string) => Effect.succeed(new Set(joinedByLookup.get(id) ?? [])),
        addJoined: (id: string, ws: string) =>
          Effect.sync(() => {
            const set = joinedByLookup.get(id) ?? new Set<string>();
            set.add(ws);
            joinedByLookup.set(id, set);
          }),
        approvedRequest: () => Effect.succeed(null),
        insertApprovedRequest: () => Effect.void,
        admissionsByLookup: () => Effect.succeed([]),
        admissionByKey: () => Effect.succeed(null),
        insertAdmission: () => Effect.void,
        setAdmissionInvitation: () => Effect.void,
      };
      return { store, terminals, joinedByLookup };
    };

    {
      const { store, joinedByLookup } = makeStore();
      const gA = new Uint8Array(32).fill(0xe1);
      const gB = new Uint8Array(32).fill(0xe2);
      const gAHex = toHex(gA);
      const gBHex = toHex(gB);
      const hashHex = toHex(sha256(f.admissionRecord));
      const lookupId = '55'.repeat(16);
      const requestBytes = ok(
        encodePairingRequest({
          account: 'acct1111',
          lookupId: new Uint8Array(Buffer.from(lookupId, 'hex')),
          direction: 'requester-shows',
          deviceName: 'Mobile',
          expiresAt: Date.now() + 600_000,
          rows: [
            {
              genesis: gA,
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(1),
            },
            {
              genesis: gB,
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(2),
            },
          ],
        })
      );
      await Effect.runPromise(
        store.insertRequest({
          lookupId,
          request: requestBytes,
          requestTag: '66'.repeat(32),
          direction: 'requester-shows',
          expiresAt: Date.now() + 600_000,
        })
      );
      await Effect.runPromise(
        store.addJoined(lookupId, `verify:accept:1:${gAHex}:${hashHex}:ws-halt-a`)
      );
      await Effect.runPromise(
        store.addJoined(lookupId, `verify:accept:1:${gBHex}:${hashHex}:ws-revoked-b`)
      );

      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: {
          submit: () => Effect.die('unused'),
          read: () => Effect.succeed(null),
          decline: () => Effect.void,
          publish: () => Effect.void,
          claim: () => Effect.succeed(null),
        },
        deviceName: 'Mobile',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: () =>
          Effect.succeed([
            {
              workspaceId: 'ws-halt-a',
              name: 'Halt A',
              genesis: gA,
              identity: () => Effect.die('unused'),
              admissionSigner: () =>
                Effect.fail(
                  Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
                ),
              acceptHistory: () =>
                Effect.fail(
                  Object.assign(new Error('e2ee_upgrade-required'), { code: 'upgrade-required' })
                ),
            },
            {
              workspaceId: 'ws-revoked-b',
              name: 'Revoked B',
              genesis: gB,
              identity: () => Effect.die('unused'),
              admissionSigner: () => Effect.succeed(new Uint8Array(32).fill(7)),
              verifyActiveAdmission: () => Effect.succeed(false),
              acceptHistory: () => Effect.die('unused'),
            },
          ]),
        locallyJoinedWorkspaces: (geneses) =>
          Effect.succeed(
            geneses.has(gBHex) ? [{ workspaceId: 'ws-revoked-b', genesisHex: gBHex }] : []
          ),
      });
      const state = await Effect.runPromise(cold.accountPairingRequest());
      expect(state?.status).toBe('upgrade-required');
      expect(joinedByLookup.get(lookupId)?.has(`verify:inactive:1:${gBHex}`)).toBe(true);
      expect(joinedByLookup.get(lookupId)?.has('ws-revoked-b')).toBe(false);
      expect(joinedByLookup.get(lookupId)?.has(`genesis:${gBHex}:ws-revoked-b`)).toBe(false);
    }

    {
      const { store, terminals, joinedByLookup } = makeStore();
      const dummyMember = ok(Bytes.membershipId(new Uint8Array(16).fill(2)));
      const removePrepared = ok(
        prepareLedgerCommand(f.view, f.owner.deviceId, {
          _tag: 'RemoveMember',
          membershipId: dummyMember,
        })
      );
      const removeRecord = await Effect.runPromise(
        signLedgerRecord(removePrepared, f.owner.ledgerSigner)
      );
      const recordsWithRemove = [...f.records, removeRecord];
      const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
      const genesisHex = toHex(f.genesis.toBytes());
      const admissionHashHex = toHex(hashRecordBytes(f.admissionRecord).toBytes());
      const lookupId = '77'.repeat(16);
      const requestBytes = ok(
        encodePairingRequest({
          account: 'acct2222',
          lookupId: new Uint8Array(Buffer.from(lookupId, 'hex')),
          direction: 'requester-shows',
          deviceName: 'Mobile',
          expiresAt: Date.now() + 600_000,
          rows: [
            {
              genesis: f.genesis.toBytes(),
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(5),
            },
          ],
        })
      );
      await Effect.runPromise(
        store.insertRequest({
          lookupId,
          request: requestBytes,
          requestTag: '88'.repeat(32),
          direction: 'requester-shows',
          expiresAt: Date.now() + 600_000,
        })
      );
      await Effect.runPromise(
        store.addJoined(lookupId, `verify:accept:1:${genesisHex}:${admissionHashHex}:ws-removed`)
      );

      const requester = makePortableAccountPairingRequester({
        accountId: 'acct2222',
        workspaces: () => [{ workspaceId: 'ws-removed', name: 'Removed', genesisHash: genesisHex }],
        history: () => Effect.die('should use joinSource'),
        joinSource: () => makeMemoryJoinSource(recordsWithRemove, snapshots),
        host: () =>
          Effect.succeed({
            workspaceId: 'ws-removed',
            genesisHash: genesisHex,
            pendingPersonalJoin: () => Effect.succeed(null),
            prepareAccountIdentity: () => Effect.die('should not prepare'),
            acceptAccountHistory: () => Effect.die('should not accept'),
            activate: () => Effect.die('should not activate'),
          }),
      });
      const cold = makeAccountPairing({
        account: 'acct2222',
        store: store as never,
        relay: {
          submit: () => Effect.die('unused'),
          read: () => Effect.succeed(null),
          decline: () => Effect.void,
          publish: () => Effect.void,
          claim: () => Effect.succeed(null),
        },
        deviceName: 'Mobile',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: requester,
        locallyJoinedWorkspaces: () => Effect.succeed([{ workspaceId: 'ws-removed', genesisHex }]),
      });
      await Effect.runPromise(cold.cancelAccountPairing({ expectedLookupId: lookupId }));
      expect(terminals.get(lookupId)).toBe('cancelled');
      expect(joinedByLookup.get(lookupId)?.has(`verify:inactive:1:${genesisHex}`)).toBe(true);
      expect(joinedByLookup.get(lookupId)?.has('ws-removed')).toBe(false);
    }

    {
      const { store, joinedByLookup } = makeStore();
      const genesisHex = toHex(f.genesis.toBytes());
      const admissionHashHex = toHex(hashRecordBytes(f.admissionRecord).toBytes());
      const snapshots = new Map([[toHex(f.stateDigest.toBytes()), f.snapshotBytes]]);
      const liveRecords = [...f.records];
      const lookupId = '99'.repeat(16);
      const requestBytes = ok(
        encodePairingRequest({
          account: 'acct1111',
          lookupId: new Uint8Array(Buffer.from(lookupId, 'hex')),
          direction: 'requester-shows',
          deviceName: 'Mobile',
          expiresAt: Date.now() + 600_000,
          rows: [
            {
              genesis: f.genesis.toBytes(),
              possessionEvidence: f.newDeviceAdmission.evidence,
              credentialHash: new Uint8Array(32).fill(5),
            },
          ],
        })
      );
      await Effect.runPromise(
        store.insertRequest({
          lookupId,
          request: requestBytes,
          requestTag: 'aa'.repeat(32),
          direction: 'requester-shows',
          expiresAt: Date.now() + 600_000,
        })
      );
      await Effect.runPromise(
        store.addJoined(lookupId, `verify:accept:1:${genesisHex}:${admissionHashHex}:ws-cap`)
      );

      let failLocalOnce = true;
      const requester = makePortableAccountPairingRequester({
        accountId: 'acct1111',
        workspaces: () => [{ workspaceId: 'ws-cap', name: 'Cap', genesisHash: genesisHex }],
        history: () => Effect.die('should use joinSource'),
        joinSource: () => makeMemoryJoinSource(liveRecords, snapshots),
        host: () =>
          Effect.succeed({
            workspaceId: 'ws-cap',
            genesisHash: genesisHex,
            pendingPersonalJoin: () => Effect.succeed(null),
            prepareAccountIdentity: () => Effect.die('should not prepare'),
            acceptAccountHistory: () => Effect.die('should not accept'),
            activate: () => Effect.die('should not activate'),
          }),
      });
      const cold = makeAccountPairing({
        account: 'acct1111',
        store: store as never,
        relay: {
          submit: () => Effect.die('unused'),
          read: () => Effect.succeed(null),
          decline: () => Effect.void,
          publish: () => Effect.void,
          claim: () => Effect.succeed(null),
        },
        deviceName: 'Mobile',
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: requester,
        locallyJoinedWorkspaces: () =>
          Effect.suspend(() => {
            if (failLocalOnce) {
              failLocalOnce = false;
              return Effect.fail(new Error('transient local read'));
            }
            return Effect.succeed([{ workspaceId: 'ws-cap', genesisHex }]);
          }),
      });

      await expect(Effect.runPromise(cold.accountPairingRequest())).rejects.toThrow(
        'transient local read'
      );

      const { encodeCbor } = await import('../../e2ee-core/src/internal/foundation/cbor');
      const { RECORD_SIGNATURE_CONTEXT } =
        await import('../../e2ee-core/src/internal/ledger/records');
      const capTuple = [f.view.head.toBytes(), f.owner.deviceId.toBytes(), [9, [1, 3]]];
      const capBody = ok(encodeCbor(capTuple));
      const capSig = await Effect.runPromise(
        f.owner.ledgerSigner.signControl(RECORD_SIGNATURE_CONTEXT, capBody)
      );
      const capRecord = ok(encodeCbor([capTuple, capSig]));
      liveRecords.push(capRecord);

      const second = await Effect.runPromise(cold.accountPairingRequest());
      expect(second?.status).toBe('upgrade-required');
      expect(joinedByLookup.get('upgrade-halt:workspace')?.has(`halt:${genesisHex}:ws-cap`)).toBe(
        true
      );
    }
  }, 30_000);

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
});
