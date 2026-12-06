import { transportKeyHex } from '@lody/e2ee-core/protocol';
import { deviceByTransportKey } from '@lody/e2ee-core/protocol';
import Database from 'better-sqlite3';
import { KeyDistributor } from '@lody/e2ee-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, Effect, Layer, Result } from 'effect';
import { expect, it } from 'vitest';
import { Bytes } from '@lody/e2ee-core';
import { E2eeWorkspace, WorkspacePlatform } from '@lody/e2ee-core';
import { type WorkspaceRecoveryInput } from '@lody/e2ee-core';
import { createRecoveryVault, openRecoveryVault } from '@lody/e2ee-core/internal';
import {
  decodeRecord,
  deriveRecoveryAccessCredential,
  wipeRecoveryPackage,
} from '@lody/e2ee-core/protocol';
import { makeSqliteProtectedEpochKeys } from '@lody/e2ee-core/internal';
import {
  listVaultWorkspaces,
  prepareVaultRestore,
  type VaultRestorePorts,
} from '@lody/e2ee-client/recovery-restore';
import { nativeDeviceSigner } from '@lody/e2ee-core/services';
import { makeLabRecoveryVaultStore } from '../src/platform/recovery-vault-sqlite';
import { makeLabScenarioFixture } from '../src/platform/scenario-fixture';
import { openLabWorkspaceSession, makeLabWorkspacePlatform } from '../src/platform/full-session';
import { openLabExistingWorkspace } from '../src/platform/workspace-session';
import { makeLabHttpIdentity } from '../src/platform/http-identity';
import { makeLabMailboxRemote } from '../src/platform/key-mailbox';
import { generateDevice } from '../src/platform/device';
import { labSyntheticProtector } from '../src/platform/synthetic-protection';
const ok = Result.getOrThrow;
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** R's identity holds no Ed25519 signer; the synthetic Riverrun credential challenge
 * still authenticates its transport key, so this Lab-only signer imports it from that
 * exact R's vault entry, including a replacement candidate not yet in the index. */
const labTransportSigner = (
  vault: Effect.Success<ReturnType<typeof openRecoveryVault>>,
  vaultPath: string,
  identity: { readonly publicKey: Bytes.SigningPublicKey }
) =>
  Effect.gen(function* () {
    const sql = new Database(vaultPath, { readonly: true });
    const ids = sql
      .prepare('SELECT entryId FROM vault_entries')
      .all()
      .map((row) => (row as { entryId: string }).entryId);
    sql.close();
    for (const id of ids) {
      const read = yield* Effect.option(vault.readCandidate(id));
      if (read._tag === 'None' || !read.value) continue;
      const bundle = read.value.value;
      try {
        if (!Buffer.from(bundle.transportPublic).equals(Buffer.from(identity.publicKey.toBytes())))
          continue;
        const key = yield* Effect.promise(() =>
          crypto.subtle.importKey(
            'pkcs8',
            new Uint8Array(bundle.transportPrivate),
            'Ed25519',
            false,
            ['sign']
          )
        );
        return Result.getOrThrow(nativeDeviceSigner(identity.publicKey, key));
      } finally {
        wipeRecoveryPackage(bundle);
      }
    }
    throw new Error('recovery-entry-missing');
  });

it('uses the public facade to set up/test a real R via HTTP, then restores into independent C after closing the old owner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lab-workspace-vault-'));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* makeLabScenarioFixture(join(root, 'fixture'));
          const body = ok(decodeRecord(f.records[0]!)).body;
          if (body.type !== 'genesis') throw new Error('actual-genesis');
          const membershipId = body.membershipId;
          const storage = yield* makeLabRecoveryVaultStore({
            path: join(root, 'vault.sqlite'),
            mode: 'create',
          });
          const created = yield* createRecoveryVault({
            locator: 'https://synthetic.invalid/vault',
            ...storage,
          });
          const trust = {
            source: 'independently witnessed actual original genesis',
            genesisRecord: new Uint8Array(f.records[0]!),
            head: hex(f.point().head.toBytes()),
            length: f.point().length,
          };
          let delivery: KeyDistributor['Service'] | undefined;
          const registered: { record: Uint8Array; hash: Uint8Array }[] = [];
          const fetchCurrentEnvelope: WorkspaceRecoveryInput['fetchCurrentEnvelope'] = (
            recipient,
            epoch,
            identity
          ) =>
            Effect.scoped(
              Effect.gen(function* () {
                const native = yield* makeLabHttpIdentity({
                  baseUrl: f.host.baseUrl,
                  genesis: f.genesis,
                });
                const auth = yield* native.authenticate(
                  yield* labTransportSigner(created.vault, join(root, 'vault.sqlite'), identity)
                );
                const mailbox = yield* makeLabMailboxRemote({ url: auth.url, fetch: auth.fetch });
                let page = yield* mailbox.fetch(epoch, null, 100);
                if (page.items.length === 0) {
                  if (!delivery) throw new Error('no-original-publisher');
                  yield* delivery.reconcileCurrentEpoch(100);
                  yield* delivery.resumePendingDeliveries(100);
                  page = yield* mailbox.fetch(epoch, null, 100);
                }
                const row = page.items[0];
                if (!row) throw new Error('actual-R-envelope-required');
                expect(
                  Buffer.from(recipient.toBytes()).equals(Buffer.from(identity.deviceId))
                ).toBe(true);
                return {
                  sender: ok(Bytes.deviceId(new Uint8Array(Buffer.from(row.sender, 'hex')))),
                  frame: row.frame,
                };
              })
            );
          const template = f.input('owner', 'create');
          const owner = yield* openLabWorkspaceSession({
            ...template,
            documents: template.documents.filter((row) => row.model !== 'flock'),
            recoveryConfiguration: ({ distribution }) => {
              delivery = distribution;
              return Effect.succeed({
                vault: created.vault,
                local: storage.local,
                membershipId,
                trust,
                fetchCurrentEnvelope,
                // The Lab service authenticates R by signature; record what a
                // credential-based service would register with R's admission.
                registerRecoveryCredential: ({ record, recoveryCredentialHash }) =>
                  Effect.sync(() => {
                    registered.push({ record, hash: recoveryCredentialHash });
                  }),
              });
            },
          });
          yield* owner.createDocument('loro');
          yield* owner.append('loro', 'history recovered through R');
          expect(yield* owner.recovery.status()).toMatchObject({
            paired: false,
            envelopeAvailable: false,
            recoverable: false,
          });
          expect(
            yield* Effect.result(owner.recovery.skip({ confirmedRecoveryLoss: false }))
          ).toMatchObject({ _tag: 'Failure', failure: { code: 'invalid-input' } });
          expect(yield* owner.recovery.status()).toMatchObject({ skipped: false });
          expect(yield* owner.recovery.skip({ confirmedRecoveryLoss: true })).toMatchObject({
            skipped: true,
            paired: false,
            recoverable: false,
          });
          expect(
            yield* Effect.result(owner.recovery.replace({ requestId: '', compromised: false }))
          ).toMatchObject({ _tag: 'Failure', failure: { code: 'invalid-input' } });
          expect(registered).toHaveLength(0);
          expect(yield* owner.recovery.setup()).toMatchObject({
            outcome: 'Committed',
            status: { paired: true, envelopeAvailable: true, recoverable: true, skipped: false },
          });
          // Exactly R's admission registered the hash derived from R's own package.
          const index = yield* created.vault.readIndex();
          const expectedHash = yield* Effect.acquireUseRelease(
            created.vault.readEntry(index.value.entries.find((ref) => !ref.retired)!),
            (bundle) =>
              Effect.sync(() => {
                const derived = deriveRecoveryAccessCredential(bundle);
                derived.credential.fill(0);
                return derived.credentialHash;
              }),
            (bundle) => Effect.sync(() => wipeRecoveryPackage(bundle))
          );
          expect(registered).toHaveLength(1);
          expect(registered[0]!.hash).toEqual(expectedHash);
          expect(
            [...f.records].some(
              (row) =>
                row.length === registered[0]!.record.length &&
                row.every((byte, i) => byte === registered[0]!.record[i])
            )
          ).toBe(true);
          expect(yield* owner.recovery.test()).toMatchObject({
            paired: true,
            envelopeAvailable: true,
            recoverable: true,
            testedEpoch: 0,
          });
          const afterSetup = f.view(),
            recoveryRows = [...afterSetup.inspectState().devices.values()]
              .filter((device) => device.kind === 'recovery')
              .map((device) => [transportKeyHex(device), device] as const);
          expect(recoveryRows).toHaveLength(1);
          const recoveryPublic = ok(
            Bytes.signingPublicKey(new Uint8Array(Buffer.from(recoveryRows[0]![0], 'hex')))
          );
          yield* owner.close();
          delivery = undefined;
          const fresh = yield* generateDevice(),
            base = f.input('peer', 'create'),
            file = (name: string) => join(root, `fresh-${name}.sqlite`);
          const cInput = {
            ...base,
            signer: fresh,
            path: file('feed'),
            journalPath: file('journal'),
            keys: {
              ...base.keys,
              path: file('receive'),
              pair: fresh.encryption,
              keyStore: { ...base.keys.keyStore, path: file('keys'), mode: 'create' as const },
              repairStore: { path: file('repair'), mode: 'create' as const },
              sendStore: { path: file('send'), mode: 'create' as const },
              outboxStore: { path: file('outbox'), mode: 'create' as const },
            },
            documents: base.documents
              .filter((row) => row.model !== 'flock')
              .map((row) => ({ ...row, path: file('loro') })),
          };
          const adapter = yield* makeLabWorkspacePlatform(cInput),
            context = yield* Layer.build(adapter.layer),
            platform = Context.get(context, WorkspacePlatform);
          let temporaryInstalled:
            | Effect.Success<ReturnType<typeof makeSqliteProtectedEpochKeys>>
            | undefined;
          const restored = yield* E2eeWorkspace.restoreFromRecovery({
            personal: { ...fresh, encryptionPublicKey: fresh.enc },
          }).pipe(
            Effect.provide(
              WorkspacePlatform.layer({
                ...platform,
                prepareRecovery: () =>
                  Effect.gen(function* () {
                    const vault = yield* openRecoveryVault({
                      recoveryFile: created.recoveryFile,
                      locator: created.vault.locator,
                      ...storage,
                    });
                    const [reference, ...others] = yield* listVaultWorkspaces(vault);
                    expect(others).toHaveLength(0);
                    return yield* prepareVaultRestore({
                      vault,
                      local: storage.local,
                      reference: reference!,
                      ports: ({ genesis, membershipId: selected, recovery }) =>
                        Effect.gen(function* () {
                          expect(genesis.equals(f.genesis)).toBe(true);
                          expect(selected.equals(membershipId)).toBe(true);
                          const installed = yield* makeSqliteProtectedEpochKeys({
                            path: join(root, 'temporary-R-keys.sqlite'),
                            mode: 'create',
                            genesis,
                            recipient: recovery,
                            ledger: f.ledger,
                            protector: labSyntheticProtector,
                          });
                          temporaryInstalled = installed;
                          return {
                            personalSigner: fresh.ledgerSigner,
                            ledger: f.ledger,
                            installed,
                            fetchCurrentEnvelope,
                            submitOriginalAsRecovery: (record, identity, _credential, evidence) =>
                              Effect.scoped(
                                Effect.gen(function* () {
                                  const r = yield* openLabExistingWorkspace({
                                    baseUrl: f.host.baseUrl,
                                    genesis,
                                    signer: {
                                      ...(yield* labTransportSigner(
                                        vault,
                                        join(root, 'vault.sqlite'),
                                        identity
                                      )),
                                      ledgerSigner: identity.ledgerSigner,
                                    },
                                    path: join(root, 'temporary-R-feed.sqlite'),
                                    journalPath: join(root, 'temporary-R-journal.sqlite'),
                                    mode: 'create',
                                    checkpoint: () => Effect.sync(f.point),
                                    budget: { maxRecords: 100, maxBytes: 1024 * 1024 },
                                  });
                                  const result = yield* r.control.executeOriginal(record, evidence);
                                  yield* r.control.acknowledge(result);
                                  return result;
                                })
                              ),
                            acquirePersonal: () => platform.acquire('create'),
                          } satisfies VaultRestorePorts;
                        }),
                    });
                  }),
              })
            )
          );
          expect(restored.outcome).toBe('Committed');
          if (!restored.workspace) throw new Error('actual-restored-workspace');
          expect(restored.workspace.signer.publicKey.equals(fresh.publicKey)).toBe(true);
          const closedTemporary = yield* Effect.result(temporaryInstalled!.read(0));
          expect(Result.isFailure(closedTemporary)).toBe(true);
          if (Result.isFailure(closedTemporary))
            expect(closedTemporary.failure).toMatchObject({
              _tag: 'InstalledKeyError',
              reason: 'closed',
            });
          const personal = yield* adapter.adapt(restored.workspace);
          yield* personal.pull('loro');
          expect(yield* personal.text('loro')).toBe('history recovered through R');
          const actual = deviceByTransportKey(f.view().inspectState(), fresh.publicKey);
          expect(actual?.kind).toBe('personal');
          expect(actual?.membershipId.equals(membershipId)).toBe(true);
          const sql = new Database(cInput.keys.keyStore.path, { readonly: true });
          try {
            expect(sql.prepare('SELECT epoch FROM installed_epoch_keys').all()).toEqual([
              { epoch: 0 },
            ]);
          } finally {
            sql.close();
          }
        })
      )
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('resumes a replacement interrupted between selecting the candidate and re-pointing progress', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lab-workspace-replace-'));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* makeLabScenarioFixture(join(root, 'fixture'));
          const body = ok(decodeRecord(f.records[0]!)).body;
          if (body.type !== 'genesis') throw new Error('actual-genesis');
          const storage = yield* makeLabRecoveryVaultStore({
            path: join(root, 'vault.sqlite'),
            mode: 'create',
          });
          const created = yield* createRecoveryVault({
            locator: 'https://synthetic.invalid/vault',
            ...storage,
          });
          let delivery: KeyDistributor['Service'] | undefined;
          // Simulate a crash after the journal records the selected candidate and
          // before the progress record is re-pointed to it.
          let journalWrites = 0,
            interruptProgress = false;
          const progressKey = /\/workspace\/[0-9a-f]+\/[0-9a-f]+$/;
          const local: typeof storage.local = {
            ...storage.local,
            compareAndSwap: (key, expected, next) => {
              if (key.includes('/replacement/') && ++journalWrites === 2) interruptProgress = true;
              else if (interruptProgress && progressKey.test(key)) {
                interruptProgress = false;
                return Effect.succeed('Conflict' as const);
              }
              return storage.local.compareAndSwap(key, expected, next);
            },
          };
          const owner = yield* openLabWorkspaceSession({
            ...f.input('owner', 'create'),
            documents: f.input('owner', 'create').documents.filter((row) => row.model !== 'flock'),
            recoveryConfiguration: ({ distribution }) => {
              delivery = distribution;
              return Effect.succeed({
                vault: created.vault,
                local,
                membershipId: body.membershipId,
                trust: {
                  source: 'independently witnessed actual original genesis',
                  genesisRecord: new Uint8Array(f.records[0]!),
                  head: hex(f.point().head.toBytes()),
                  length: f.point().length,
                },
                fetchCurrentEnvelope: (_recipient, epoch, identity) =>
                  Effect.scoped(
                    Effect.gen(function* () {
                      const native = yield* makeLabHttpIdentity({
                        baseUrl: f.host.baseUrl,
                        genesis: f.genesis,
                      });
                      const auth = yield* native.authenticate(
                        yield* labTransportSigner(
                          created.vault,
                          join(root, 'vault.sqlite'),
                          identity
                        )
                      );
                      const mailbox = yield* makeLabMailboxRemote({
                        url: auth.url,
                        fetch: auth.fetch,
                      });
                      let page = yield* mailbox.fetch(epoch, null, 100);
                      if (page.items.length === 0) {
                        yield* delivery!.reconcileCurrentEpoch(100);
                        yield* delivery!.resumePendingDeliveries(100);
                        page = yield* mailbox.fetch(epoch, null, 100);
                      }
                      const row = page.items[0];
                      if (!row) throw new Error('actual-R-envelope-required');
                      return {
                        sender: ok(Bytes.deviceId(new Uint8Array(Buffer.from(row.sender, 'hex')))),
                        frame: row.frame,
                      };
                    })
                  ),
                registerRecoveryCredential: () => Effect.void,
              });
            },
          });
          yield* owner.createDocument('loro');
          expect(yield* owner.recovery.setup()).toMatchObject({ outcome: 'Committed' });
          const request = { requestId: 'replace-after-crash', compromised: false };
          expect(yield* Effect.result(owner.recovery.replace(request))).toMatchObject({
            _tag: 'Failure',
            failure: { code: 'conflict' },
          });

          expect(yield* owner.recovery.replace(request)).toMatchObject({
            paired: true,
            envelopeAvailable: true,
            recoverable: true,
          });
          // Status reads the progress reference, so `paired` proves it is the
          // admitted replacement and not the revoked original.
          const index = yield* created.vault.readIndex();
          expect(index.value.entries.filter((ref) => !ref.retired)).toHaveLength(1);
          yield* owner.close();
          expect(index.value.entries.length).toBeGreaterThan(1);
          expect(yield* listVaultWorkspaces(created.vault)).toHaveLength(1);
        })
      )
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
