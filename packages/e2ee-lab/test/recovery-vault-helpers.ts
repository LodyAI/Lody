import { transportKeyHex } from '@lody/e2ee-core/protocol';
import { deviceByTransportKey } from '@lody/e2ee-core/protocol';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, Effect, Layer, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import { Bytes, LedgerFeed, VerifiedLedger, type LedgerView } from '@lody/e2ee-core';
import { encodeCbor } from '@lody/e2ee-core/protocol';
import { buildSnapshotArchive } from '@lody/e2ee-core/host';
import {
  E2eePasskeyCancelled,
  enrollVaultPasskey,
  unlockVaultWithPasskey,
  type E2eePasskeyPort,
} from '@lody/e2ee-client/passkey-unlock';
import {
  abandonWorkspaceRecovery,
  makeWorkspaceRecovery,
  memoryRecoveryEpochKeys,
  readWorkspaceRecoveryProgress,
  RecoveryVaults,
  type RecoveryVault,
  type RecoverySubmitResult,
  type WorkspaceRecoveryInput,
} from '@lody/e2ee-core';
import {
  readRecoveryHistory,
  recoveryLedger,
  recoveryRestoreIncomplete,
  restoreVaultWorkspaces,
  type VaultRestoreAnchor,
} from '@lody/e2ee-client/recovery-restore';
import {
  abandonVaultReplacement,
  planVaultReplacement,
  recoveryFetchEnvelope,
  recoverySubmitOriginal,
  replaceAccountVault,
} from '@lody/e2ee-client/vault-replacement';
import { RecoveryVaultLocalStore, RecoveryVaultStore } from '@lody/e2ee-core/services';
import {
  verifiedPasskeyPrf,
  verifiedPasskeyRegistration,
  passkeyUserHandle,
  vaultIdFromPasskeyUserHandle,
  vaultPrfInput,
  disposePrf,
  wipeRecoveryPackage,
  generateRecoveryPackage,
  vaultCiphertextDigest,
  deriveRecoveryAccessCredential,
} from '@lody/e2ee-core/protocol';
import {
  createRecoveryVault,
  openRecoveryVault,
  openRecoveryVaultWithPasskey,
} from '@lody/e2ee-core/internal';
import {
  extendLedger,
  verifyLedger,
  hashRecordBytes,
  epochHistoryPacket,
  restoreVerifiedState,
} from '@lody/e2ee-core/protocol';
import {
  decodeRecord,
  prepareDeviceAdmission,
  signGenesisRecord,
  prepareLedgerCommand,
} from '@lody/e2ee-core/protocol';
import { prepareLedgerRecord, signLedgerRecord } from '@lody/e2ee-core/protocol';
import { prepareEpochEnvelope } from '@lody/e2ee-core/protocol';
import { commitEpochKey, sealHistoryPacket } from '@lody/e2ee-core/protocol';
import { makeSqliteProtectedEpochKeys } from '@lody/e2ee-core/internal';
import {
  WorkspaceScope,
  LedgerViewSource,
  LedgerViewSourceError,
  LedgerLog,
  LedgerLogError,
  SubmissionJournal,
} from '@lody/e2ee-core/services';
import { submitRecord, acknowledgeSubmission } from '@lody/e2ee-core/internal';
import {
  sqliteRecoveryVaultLocalStore,
  sqliteSubmissionJournal,
  sqliteLedgerFeedStore,
  sqliteLedgerPinStore,
} from '@lody/e2ee-core/adapters/node-sqlite';
import { withInitialDeclaration } from './ledger-fixture';
import { generateDevice } from '../src/platform/device';
import { labSyntheticProtector } from '../src/platform/synthetic-protection';
import { makeLabRecoveryVaultStore } from '../src/platform/recovery-vault-sqlite';
export const ok = Result.getOrThrow;
export const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
export const inDir = async (run: (directory: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-recovery-vault-'));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
export const fixture = Effect.fnUntraced(function* () {
  const owner = yield* generateDevice(),
    personal = yield* generateDevice(),
    epochKey = ok(Bytes.epochKey(new Uint8Array(32).fill(57))),
    membership = ok(Bytes.membershipId(new Uint8Array(16).fill(58)));
  const initial = yield* signGenesisRecord({
    userId: ok(Bytes.userId(new Uint8Array(32).fill(59))),
    membershipId: membership,
    initialKey: epochKey,
    signer: owner.ledgerSigner,
  });
  const records = [initial.record];
  let cachedView: LedgerView | undefined;
  const view = () => {
    const tip = { head: hashRecordBytes(records.at(-1)!), length: records.length };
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
    cachedView = ok(verifyLedger({ anchor: initial.genesis, records, checkpoint: tip }));
    return cachedView;
  };
  records.push(
    new Uint8Array(
      (yield* withInitialDeclaration(view(), owner.deviceId, owner.ledgerSigner)).record
    )
  );
  const remote = LedgerLog.of({
    read: () =>
      Effect.sync(() => ({
        records: records.map((row) => new Uint8Array(row)),
        checkpoint: { head: view().head, length: records.length },
      })),
    appendCas: (_anchor, expected, record) =>
      Effect.suspend(() => {
        const before = view();
        if (!expected.head.equals(before.head) || expected.length !== before.length)
          return Effect.fail(new LedgerLogError());
        return Effect.sync(() => {
          ok(
            extendLedger(before, [record], {
              head: hashRecordBytes(record),
              length: before.length + 1,
            })
          );
          records.push(new Uint8Array(record));
        });
      }),
  });
  return { owner, personal, epochKey, membership, initial, records, view, remote };
});
export const replacementFixture = Effect.fnUntraced(function* (dir: string) {
  const f = yield* fixture(),
    storage = yield* makeLabRecoveryVaultStore({
      path: join(dir, 'vault.sqlite'),
      mode: 'create',
    }),
    journal = yield* Layer.build(sqliteSubmissionJournal({ path: join(dir, 'p09.sqlite') })).pipe(
      Effect.map((context) => Context.get(context, SubmissionJournal))
    ),
    installed = yield* makeSqliteProtectedEpochKeys({
      path: join(dir, 'keys.sqlite'),
      mode: 'create',
      genesis: f.initial.genesis,
      recipient: f.owner.deviceId,
      ledger: () => Effect.sync(f.view),
      protector: labSyntheticProtector,
    });
  let compactView: LedgerView | undefined;
  const ledger = () =>
    Effect.sync(() => {
      if (!compactView) return f.view();
      const full = f.view();
      compactView = ok(
        extendLedger(compactView, f.records.slice(compactView.length), {
          head: full.head,
          length: full.length,
        })
      );
      return compactView;
    });
  const advance = Effect.fnUntraced(function* () {
    // Pad to checkpoint position 129, emit a checkpoint, then append 65 records
    // so the pending position moves outside the retained hash window.
    let curView = f.view();
    const pushRecord = (record: Uint8Array) => {
      const copy = new Uint8Array(record);
      f.records.push(copy);
      curView = ok(
        extendLedger(curView, [copy], {
          head: hashRecordBytes(copy),
          length: curView.length + 1,
        })
      );
    };
    while (f.records.length < 129) {
      pushRecord(
        yield* signLedgerRecord(
          ok(
            prepareLedgerCommand(curView, f.owner.deviceId, {
              _tag: 'DeclareCapabilities',
              capabilities: [1, 2],
            })
          ),
          f.owner.ledgerSigner
        )
      );
    }
    pushRecord(
      yield* signLedgerRecord(
        ok(prepareLedgerCommand(curView, f.owner.deviceId, { _tag: 'Checkpoint' })),
        f.owner.ledgerSigner
      )
    );
    for (let n = 0; n < 32; n++) {
      const peer = yield* generateDevice();
      const admission = yield* prepareDeviceAdmission({
        genesis: f.initial.genesis,
        membershipId: f.membership,
        kind: 'personal',
        signer: peer.ledgerSigner,
      });
      const commands =
        n === 31
          ? [admission.command]
          : [admission.command, { _tag: 'RevokeDevice', target: peer.deviceId } as const];
      for (const command of commands)
        pushRecord(
          yield* signLedgerRecord(
            ok(prepareLedgerCommand(curView, f.owner.deviceId, command)),
            f.owner.ledgerSigner
          )
        );
    }
  });
  const compact = Effect.fnUntraced(function* () {
    const pre = f.records.slice(0, 129);
    const preView = ok(
      verifyLedger({
        anchor: f.initial.genesis,
        records: pre,
        checkpoint: { head: hashRecordBytes(pre[pre.length - 1]!), length: pre.length },
      })
    );
    const archive = ok(buildSnapshotArchive(preView));
    const checkpointRecord = f.records[129]!;
    const snapView = ok(
      extendLedger(preView, [checkpointRecord], {
        head: hashRecordBytes(checkpointRecord),
        length: 130,
      })
    );
    const stores = Layer.mergeAll(
      sqliteLedgerFeedStore({ path: join(dir, 'compact-feed.sqlite'), mode: 'create-or-open' }),
      sqliteLedgerPinStore({ path: join(dir, 'compact-pin.sqlite'), mode: 'create-or-open' })
    ).pipe(Layer.provideMerge(Layer.succeed(WorkspaceScope, { genesis: f.initial.genesis })));
    const context = yield* Layer.build(
      LedgerFeed.layer({
        origin: {
          kind: 'checkpoint',
          checkpoint: {
            join: {
              genesis: f.initial.genesis,
              position: 129,
              checkpointRecord,
              checkpointHash: hashRecordBytes(checkpointRecord),
              snapshot: archive.snapshotBytes,
              budget: 130 * 4096,
            },
            offset: 'compact:snap',
          },
        },
        expected: { head: snapView.head, length: snapView.length },
        budget: { maxRecords: 1000, maxBytes: 1_000_000 },
      }).pipe(Layer.provide(stores))
    );
    const feed = Context.get(context, LedgerFeed);
    const full = f.view();
    yield* feed.accept(
      {
        requestOffset: 'compact:snap',
        nextOffset: 'compact:end',
        records: f.records.slice(snapView.length),
        upToDate: true,
      },
      { head: full.head, length: full.length }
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
    return compactView;
  });
  let intercept:
    | ((record: Uint8Array) => Effect.Effect<RecoverySubmitResult | void, unknown>)
    | null = null;
  const submit = (
    record: Uint8Array,
    _registration: unknown = null,
    evidence: Uint8Array | null = null
  ) =>
    Effect.gen(function* () {
      const intercepted = intercept ? yield* intercept(record) : undefined;
      if (intercepted) return intercepted;
      const result = yield* submitRecord(f.initial.genesis, record, evidence).pipe(
        Effect.provideService(SubmissionJournal, journal),
        Effect.provideService(LedgerLog, f.remote)
      );
      yield* acknowledgeSubmission(f.initial.genesis, result).pipe(
        Effect.provideService(SubmissionJournal, journal),
        Effect.provideService(LedgerLog, f.remote)
      );
      return result;
    });
  let envelopeFails = false;
  let envelopeHeld = false;
  let beforeEnvelope: Effect.Effect<void, unknown> = Effect.void;
  const credentials: Uint8Array[] = [];
  const fetchEnvelope: WorkspaceRecoveryInput['fetchCurrentEnvelope'] = (
    recipient,
    epoch,
    _identity,
    credential
  ) =>
    Effect.gen(function* () {
      credentials.push(new Uint8Array(credential));
      if (envelopeFails) return yield* Effect.fail(new Error('synthetic no envelope'));
      if (envelopeHeld) return { pending: true as const };
      const envelope = {
        sender: f.owner.deviceId,
        frame: yield* prepareEpochEnvelope({
          context: {
            genesis: f.initial.genesis,
            epoch: ok(Bytes.epochNumber(epoch)),
            sender: f.owner.deviceId,
            recipient,
          },
          key: f.epochKey,
          signer: f.owner.ledgerSigner,
          ledger: () => Effect.sync(f.view),
        }),
      };
      yield* beforeEnvelope;
      return envelope;
    });
  const owner = (vault: RecoveryVault, keys: WorkspaceRecoveryInput['installed'] = installed) =>
    makeWorkspaceRecovery({
      vault,
      local: storage.local,
      genesis: f.initial.genesis,
      membershipId: f.membership,
      personalSigner: f.owner.ledgerSigner,
      ledger,
      submitOriginal: submit,
      installed: keys,
      trust: {
        source: 'synthetic device that verified the workspace',
        genesisRecord: f.initial.record,
        head: hex(f.view().head.toBytes()),
        length: f.records.length,
      },
      fetchCurrentEnvelope: fetchEnvelope,
    });
  const recoveryDevices = () =>
    [...f.view().inspectState().devices.values()]
      .filter((device) => device.kind === 'recovery')
      .map(transportKeyHex);
  const oldVault = yield* createRecoveryVault({
    locator: 'https://synthetic.invalid/vault',
    ...storage,
  });
  const oldOwner = yield* owner(oldVault.vault);
  yield* oldOwner.setup();
  const [oldR] = recoveryDevices();
  const newVault = yield* createRecoveryVault({
    locator: 'https://synthetic.invalid/vault',
    ...storage,
  });
  const newOwner = yield* owner(newVault.vault);
  const replace = (
    workflow: Effect.Success<ReturnType<typeof owner>>,
    finish: () => Effect.Effect<void>
  ) =>
    replaceAccountVault({
      workspaces: [
        {
          id: 'synthetic',
          name: 'synthetic workspace',
          setup: workflow.setup,
          revokeOtherRecoveryDevices: workflow.revokeOtherRecoveryDevices,
        },
      ],
      finish,
    });
  const submitOnce = (record: Uint8Array, evidence: Uint8Array | null = null) =>
    f.records.some((row) => hex(row) === hex(record))
      ? Effect.succeed({ outcome: 'Committed' as const, record: new Uint8Array(record) })
      : submit(record, null, evidence);
  return {
    f,
    compact,
    advance,
    useView: (view: LedgerView) => {
      compactView = view;
    },
    useFullHistory: () => {
      compactView = undefined;
    },
    oldVault,
    fetchEnvelope,
    submitOnce,
    local: storage.local,
    seenCredentials: () => credentials,
    owner,
    oldR,
    newVault,
    newOwner,
    oldOwner,
    submit,
    recoveryDevices,
    replace,
    beforeEnvelope: (next: typeof beforeEnvelope) => {
      beforeEnvelope = next;
    },
    holdEnvelope: (held: boolean) => {
      envelopeHeld = held;
    },
    failEnvelope: (fails: boolean) => {
      envelopeFails = fails;
    },
    interceptSubmit: (next: typeof intercept) => {
      intercept = next;
    },
  };
});

export const runDisplacementCase = ({
  operation,
  compacted,
}: {
  readonly operation: 'setup' | 'restore' | 'replace';
  readonly compacted: boolean;
}) =>
  inDir(async (dir) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const r = yield* replacementFixture(dir);
          if (operation === 'restore') yield* r.newOwner.setup();
          const workflow = operation === 'replace' ? r.oldOwner : r.newOwner;
          const invoke = (): Effect.Effect<unknown, unknown> =>
            operation === 'setup'
              ? workflow.setup()
              : operation === 'restore'
                ? workflow.restoreFromRecovery({
                    personal: { ...r.f.personal, encryptionPublicKey: r.f.personal.enc },
                    submitOriginalAsRecovery: (record, _identity, credential, evidence) => {
                      credential.fill(0);
                      return r.submit(record, null, evidence);
                    },
                  })
                : workflow.replace({ requestId: 'displaced-revoke', compromised: true });
          const originals: Uint8Array[] = [];
          let displace = false;
          r.interceptSubmit((record) =>
            Effect.gen(function* () {
              originals.push(record.slice());
              if (displace) {
                displace = false;
                const peer = yield* generateDevice();
                const command = yield* prepareDeviceAdmission({
                  genesis: r.f.initial.genesis,
                  membershipId: r.f.membership,
                  kind: 'personal',
                  signer: peer.ledgerSigner,
                });
                r.f.records.push(
                  new Uint8Array(
                    yield* signLedgerRecord(
                      ok(prepareLedgerCommand(r.f.view(), r.f.owner.deviceId, command.command)),
                      r.f.owner.ledgerSigner
                    )
                  )
                );
              }
              if (compacted && originals.length === 3) {
                yield* r.advance();
                return { outcome: 'Pending' as const, record: record.slice() };
              }
              return { outcome: 'Conflict' as const, record: record.slice() };
            })
          );
          // A service hint alone cannot authorize another signature.
          yield* Effect.result(invoke());
          yield* Effect.result(invoke());
          expect(originals).toHaveLength(2);
          expect(originals[1]).toEqual(originals[0]);
          displace = true;
          yield* Effect.result(invoke());
          expect(originals[2]).toEqual(originals[0]);
          if (compacted) {
            // The owner observes the advanced full head before feed retention,
            // just as VerifiedLedger does before rebase. Its next Conflict is
            // checked against the compact view, with the pending position gone.
            yield* workflow.status();
            const view = yield* r.compact();
            expect(view.historyStart).toBeGreaterThanOrEqual(r.f.records.length - 65);
            if (operation === 'restore') {
              // Package-checkpoint qualification still requires full history;
              // compact again only for the post-submission conflict proof.
              r.useFullHistory();
              r.interceptSubmit((record) =>
                Effect.sync(() => {
                  originals.push(record.slice());
                  r.useView(view);
                  return { outcome: 'Conflict' as const, record: record.slice() };
                })
              );
            }
            yield* Effect.result(invoke());
            expect(originals[3]).toEqual(originals[0]);
          }

          // Reopen the workflow to prove the replacement was persisted, not cached.
          r.interceptSubmit(null);
          // Restore must requalify the package's earlier checkpoint from full
          // history. The conflicting submission above used the rebased view.
          if (operation === 'restore') r.useFullHistory();
          const reopened = yield* r.owner(
            operation === 'replace' ? r.oldVault.vault : r.newVault.vault
          );
          if (operation === 'setup') {
            expect((yield* reopened.setup()).status.recoverable).toBe(true);
          } else if (operation === 'restore') {
            expect(
              (yield* reopened.restoreFromRecovery({
                personal: { ...r.f.personal, encryptionPublicKey: r.f.personal.enc },
                submitOriginalAsRecovery: (record, _identity, credential, evidence) => {
                  credential.fill(0);
                  return r.submit(record, null, evidence);
                },
              })).outcome
            ).toBe('Committed');
            expect(
              deviceByTransportKey(r.f.view().inspectState(), r.f.personal.publicKey) !== undefined
            ).toBe(true);
          } else {
            expect(
              (yield* reopened.replace({ requestId: 'displaced-revoke', compromised: true }))
                .recoverable
            ).toBe(true);
            expect(r.recoveryDevices()).not.toContain(r.oldR);
          }
          const oldBody = ok(decodeRecord(originals[0]!)).body;
          const replacement = r.f.records
            .map((raw) => ok(decodeRecord(raw)).body)
            .find(
              (body) =>
                body.type === 'ordinary' &&
                oldBody.type === 'ordinary' &&
                body.operation.type === oldBody.operation.type &&
                (body.operation.type === 'admitDevice' && oldBody.operation.type === 'admitDevice'
                  ? Buffer.from(body.operation.keyBundle.transportPublicKey).equals(
                      Buffer.from(oldBody.operation.keyBundle.transportPublicKey)
                    )
                  : body.operation.type === 'revokeDevice' &&
                    oldBody.operation.type === 'revokeDevice' &&
                    body.operation.target.equals(oldBody.operation.target))
            );
          expect(replacement).toBeDefined();
          expect(r.f.records.some((raw) => hex(raw) === hex(originals[0]!))).toBe(false);
        })
      )
    );
  });
