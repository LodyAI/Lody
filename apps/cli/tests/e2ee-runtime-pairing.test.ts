import { reuseRuntimeKeyPairs } from './e2ee-runtime-key-pairs';
import { createDaemonLossRegistry } from '../src/lib/e2ee/client-loss-observer';
import { getLogger } from '../src/utils/logger';
import { type WorkspaceId } from '@lody/shared';
import { LoroDocumentManager } from '../src/lib/loro/doc';
import {
  createCliSqliteRepoStore,
  type CliSqliteRepoStore,
} from '../src/lib/loro/sqlite-repo-store';
import { CloudE2eeMemberRemoved } from '../src/lib/cloud-e2ee-errors';
import { randomUUID } from 'node:crypto';
import { resetCliE2eeIdentity } from '../src/lib/e2ee/reset-identity';
import { leaseE2eeIdentity } from '@lody/shared/node/e2ee-identity';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import {
  Clock,
  Context,
  Effect,
  Layer,
  Result,
  Exit as TokenExit,
  Scope as TokenScope,
} from 'effect';
import { LoroDoc } from 'loro-crdt';
import {
  LoroStreamsTokenPorts,
  makeLoroStreamsTokenProvider,
  makeLoroStreamsTokenWebPorts,
} from '@lody/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  Bytes,
  commitEpochKey,
  encodeCbor,
  extendLedger,
  hashRecordBytes,
  inspectContentFrame,
  prepareEpochEnvelope,
  prepareLedgerRecord,
  sealHistoryPacket,
  transportKeyHex,
  evidenceKeyBundle,
  verifyLedger,
} from '@lody/e2ee-core/protocol';
import { verifyDeviceCredentialBindingV2 } from '@lody/shared/e2ee-device-signature';
import {
  prepareDeviceAdmission,
  prepareJoinRequest,
  prepareLedgerCommand,
  signGenesisRecord,
  signLedgerRecord,
  machineAdmissionFromMaterial,
} from './e2ee-ledger-v2';
import { makeNodeE2eeCustody } from '@lody/e2ee-core/adapters/node-custody';
import { makeCliE2eeCustody } from '../src/lib/e2ee/custody';
import { makeCliE2eeRuntime } from '../src/lib/e2ee/runtime';
import { makeCliE2eeExecutionAuthorization } from '../src/lib/e2ee/execution-authorization';
import { makeEncryptedRpcReceiver } from '../src/lib/e2ee/realtime-rpc';
import { openMachinePairingJournal } from '../src/lib/e2ee/pairing-journal';
import { Lody } from '../src/lib/lody';
import { makeDesktopLocalPairing } from '../../electron/src/main/services/e2ee-local-pairing.mts';
import {
  activateAndPromoteCliE2eeWorkspaceLegacy,
  activateCliE2eeWorkspaceLegacy,
  openCliE2eePairingRuntimeLegacy,
  openCliE2eeWorkspaceLegacy,
  prepareCliE2eeMachineLegacy,
  retainCliE2eeWorkspaceBinding,
  validateCliE2eePairingIntentLegacy,
} from '../src/lib/e2ee/workspace-legacy';
import type { CloudE2eePort } from '@lody/platform';
import { e2eeRpcRequestStream } from '@lody/loro-streams-rpc/e2ee-resource';
import { KeyMailbox } from '@lody/e2ee-core/services';
import { makeSqliteKeyMailbox, referenceKeyMailbox } from '@lody/e2ee-core/adapters/node-sqlite';
import type { E2eeMailboxRequests, E2eeWorkspaceHistoryPage } from '@lody/cloud-api';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import {
  admittedBeforeKey,
  automationOrigin,
  execute,
  hex,
  memberAccount,
  noKeyring,
  ownerAccount,
  page,
  queuedConfig,
  queuedSessionId,
  run,
  setup,
  soleCredentialFile,
  threeDays,
  wrapper,
  materialTransport,
} from './e2ee-runtime-helpers';
import { createTestCloudPort } from './test-cloud-port';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});
const streamsGateway = vi.hoisted(() => ({
  client: undefined as import('@lody/loro-streams-rpc').LoroStreamsJsonStreamClient | undefined,
}));
vi.mock('@lody/loro-streams-rpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lody/loro-streams-rpc')>();
  return {
    ...actual,
    createLoroStreamsJsonStreamClient: (
      ...args: Parameters<typeof actual.createLoroStreamsJsonStreamClient>
    ) => streamsGateway.client ?? actual.createLoroStreamsJsonStreamClient(...args),
  };
});
reuseRuntimeKeyPairs();

describe('machine E2EE local runtime', () => {
  it('refuses archival while another scoped native owner holds the identity lease', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-reset-busy-'));
    vi.stubEnv('LODY_DATA_DIR', directory);
    try {
      const root = join(
        getLodyDataDir(),
        'e2ee',
        createHash('sha256').update('account').digest('hex'),
        'workspace'
      );
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      await fs.writeFile(join(root, 'evidence'), 'original', { mode: 0o600 });
      const { Scope, Exit } = await import('effect');
      const owner = Effect.runSync(Scope.make());
      try {
        await Effect.runPromise(leaseE2eeIdentity(root).pipe(Scope.provide(owner)));
        await expect(
          execute(
            resetCliE2eeIdentity({
              accountId: 'account',
              workspaceId: 'workspace',
              resetId: randomUUID(),
              now: 0,
            })
          )
        ).rejects.toThrow();
        expect(await readFile(join(root, 'evidence'), 'utf8')).toBe('original');
      } finally {
        await Effect.runPromise(Scope.close(owner, Exit.void));
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects same-session device loss before creating any replacement original', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-partial-loss-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    try {
      const fixture = await execute(setup(directory));
      const accountId = 'partial-loss-account';
      const root = join(
        getLodyDataDir(),
        'e2ee',
        createHash('sha256').update(accountId).digest('hex'),
        'workspace'
      );
      const input = {
        accountId,
        machineId: 'machine',
        workspaceId: 'workspace',
        genesisHash: hex(fixture.genesis.toBytes()),
        membershipId: '0a'.repeat(16),
        ...fixture.approverPins,
        keyring: noKeyring,
      };
      const material = await prepareCliE2eeMachineLegacy({
        ...input,
        pairingSessionId: '01'.repeat(16),
      });
      const credentialPath = await soleCredentialFile(join(root, 'custody'), input.genesisHash);
      const credential = await readFile(credentialPath);
      const devicePath = join(root, 'custody', `${input.genesisHash}.machine.device`);
      await rm(devicePath);
      await expect(
        prepareCliE2eeMachineLegacy({ ...input, pairingSessionId: '01'.repeat(16) })
      ).rejects.toThrow();
      await expect(readFile(devicePath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(credentialPath)).toEqual(credential);
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['feed', 'origin'] as const)(
    'keeps accepted ledger progress when auxiliary %s compaction storage fails',
    async (fault) => {
      const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-compaction-'));
      const warnings: unknown[] = [];
      const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => {
        warnings.push(args);
      });
      try {
        const fixture = await execute(setup(directory, 70));
        const openRuntime = Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          return yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
          });
        });
        await execute(
          Effect.gen(function* () {
            const runtime = yield* openRuntime;
            const history = new DatabaseSync(join(directory, 'runtime', 'history.sqlite'));
            const cache = history.prepare('SELECT name FROM cache WHERE id=1').get();
            if (!cache || typeof cache.name !== 'string') throw new Error('missing feed cache');
            const feed = new DatabaseSync(join(directory, 'runtime', cache.name));
            const db = fault === 'feed' ? feed : history;
            db.exec(
              `CREATE TRIGGER fail_compaction BEFORE UPDATE OF origin ON ${fault === 'feed' ? 'feed_meta' : 'cache'} BEGIN SELECT RAISE(ABORT,'synthetic auxiliary failure'); END`
            );
            try {
              yield* runtime.ingest(page(fixture.records, 0, 64));
              yield* runtime.ingest(page(fixture.records, 64, 70));
              expect((yield* runtime.status()).length).toBe(70);
              expect(history.prepare('SELECT COUNT(*) AS n FROM records').get()?.n).toBe(70);
              yield* runtime.ingest(page(fixture.records, 70));
              expect((yield* runtime.status()).length).toBe(71);
              expect(warnings).toEqual([
                ['[E2EE] Ledger compaction pending', { code: 'e2ee_ledger_compaction_pending' }],
              ]);
            } finally {
              db.exec('DROP TRIGGER fail_compaction');
              feed.close();
              history.close();
            }
          })
        );
        await execute(
          Effect.gen(function* () {
            const runtime = yield* openRuntime;
            expect((yield* runtime.status()).length).toBe(71);
          })
        );
      } finally {
        warn.mockRestore();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.each(['history', 'pin'] as const)(
    'classifies authoritative %s damage without replacing originals or trusted pins',
    async (damage) => {
      const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-history-recovery-'));
      try {
        const fixture = await execute(setup(directory));
        const openRuntime = Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          return yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
          });
        });
        await execute(
          Effect.flatMap(openRuntime, (runtime) => runtime.ingest(page(fixture.records)))
        );
        const pinPath = join(directory, 'runtime', 'ledger-pin.sqlite');
        const pin = new DatabaseSync(pinPath);
        const trusted = pin.prepare('SELECT * FROM ledger_pin').all();
        if (damage === 'pin') pin.exec('UPDATE ledger_pin SET count=0');
        pin.close();
        const damaged = fixture.record.slice();
        damaged[8] ^= 1;
        const history = new DatabaseSync(join(directory, 'runtime', 'history.sqlite'));
        if (damage === 'history')
          history.prepare('UPDATE records SET record=? WHERE position=2').run(damaged);
        const result = await execute(Effect.result(openRuntime));
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isSuccess(result)) throw new Error('expected local recovery failure');
        expect(result.failure).toMatchObject({
          code:
            damage === 'history' ? 'local-history-recovery-required' : 'trusted-pin-unavailable',
        });
        const after = new DatabaseSync(pinPath);
        if (damage === 'history') {
          expect(after.prepare('SELECT * FROM ledger_pin').all()).toEqual(trusted);
          expect(
            new Uint8Array(
              history.prepare('SELECT record FROM records WHERE position=2').get()!
                .record as Uint8Array
            )
          ).toEqual(damaged);
        } else expect(after.prepare('SELECT count FROM ledger_pin').get()!.count).toBe(0);
        after.close();
        history.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.each(['history', 'pin'] as const)(
    'preserves a corrupt %s SQLite image and distinguishes it from temporary I/O',
    async (damage) => {
      const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-corrupt-image-'));
      try {
        const fixture = await execute(setup(directory));
        const openRuntime = Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          return yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
          });
        });
        await execute(openRuntime);
        const path = join(
          directory,
          'runtime',
          damage === 'history' ? 'history.sqlite' : 'ledger-pin.sqlite'
        );
        const original = Buffer.from('synthetic damaged SQLite image');
        await fs.writeFile(path, original);
        const failed = await execute(Effect.result(openRuntime));
        expect(Result.isFailure(failed)).toBe(true);
        if (Result.isSuccess(failed)) throw new Error('expected local damage');
        expect(failed.failure).toMatchObject({
          code:
            damage === 'history' ? 'local-history-recovery-required' : 'trusted-pin-unavailable',
        });
        expect(await readFile(path)).toEqual(original);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it('reopens entirely offline with the same accepted position and credential', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-runtime-'));
    try {
      const fixture = await execute(setup(directory));
      const fetch = vi.fn(() => Promise.reject(new Error('network must not be used')));
      vi.stubGlobal('fetch', fetch);
      const first = await execute(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
          });
          const status = yield* runtime.ingest(page(fixture.records));
          expect(status.length).toBe(3);
          expect(status.hasCurrentKey).toBe(false);
          expect(yield* runtime.credential()).toBe(fixture.credential);
          return status;
        })
      );
      const reopened = await execute(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
          });
          return yield* runtime.status();
        })
      );
      expect(reopened).toEqual(first);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reopens a retained feed after its 64-record threshold and recovers a damaged disposable cache locally', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-retained-'));
    try {
      const fixture = await execute(setup(directory, 66));
      await execute(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
          });
          yield* runtime.ingest(page(fixture.records, 0, 64));
          expect((yield* runtime.ingest(page(fixture.records, 64))).length).toBe(67);
        })
      );
      const inspect = () =>
        execute(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({
              directory: join(directory, 'machine'),
              keyring: noKeyring,
            });
            const device = yield* custody.openDevice(fixture.genesis);
            const runtime = yield* makeCliE2eeRuntime({
              directory: join(directory, 'runtime'),
              workspaceId: 'workspace',
              custody,
              device,
              genesisRecord: fixture.genesisRecord,
            });
            return yield* runtime.status();
          })
        );
      const before = await inspect();
      expect(before.length).toBe(67);
      const cache = new DatabaseSync(join(directory, 'runtime', 'history.sqlite'));
      try {
        const origin = JSON.parse(
          String(cache.prepare('SELECT origin FROM cache WHERE id=1').get()?.origin)
        );
        expect(origin.length).toBe(67);
        cache.prepare('UPDATE cache SET origin=? WHERE id=1').run('{corrupt');
      } finally {
        cache.close();
      }
      expect(await inspect()).toEqual(before);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('halts instead of rebuilding when the retained origin was written by a newer Lody', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-retained-newer-'));
    try {
      const fixture = await execute(setup(directory, 66));
      let halted = 0;
      const open = (ingest: boolean) =>
        execute(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({
              directory: join(directory, 'machine'),
              keyring: noKeyring,
            });
            const device = yield* custody.openDevice(fixture.genesis);
            const runtime = yield* Effect.result(
              makeCliE2eeRuntime({
                directory: join(directory, 'runtime'),
                workspaceId: 'workspace',
                custody,
                device,
                genesisRecord: fixture.genesisRecord,
                onUpgradeRequired: () => {
                  halted++;
                },
              })
            );
            if (Result.isFailure(runtime)) return runtime.failure;
            if (ingest) {
              yield* runtime.success.ingest(page(fixture.records, 0, 64));
              yield* runtime.success.ingest(page(fixture.records, 64));
            }
            return yield* runtime.success.status();
          })
        );
      await open(true);
      expect(await open(false)).toMatchObject({ length: 67 });
      const readOrigin = () => {
        const cache = new DatabaseSync(join(directory, 'runtime', 'history.sqlite'));
        try {
          return String(cache.prepare('SELECT origin FROM cache WHERE id=1').get()?.origin);
        } finally {
          cache.close();
        }
      };
      const readOriginChunk0 = () => {
        const cache = new DatabaseSync(join(directory, 'runtime', 'history.sqlite'));
        try {
          return new Uint8Array(
            (
              cache.prepare('SELECT data FROM origin_chunks WHERE chunk_index=0').get() as {
                data: Uint8Array;
              }
            ).data
          );
        } finally {
          cache.close();
        }
      };
      const bytes = Buffer.from(readOriginChunk0());
      const versionAt = bytes[0] === 0x98 ? 2 : 1;
      expect(bytes[versionAt]).toBe(7);
      bytes[versionAt] = 8;
      const cache = new DatabaseSync(join(directory, 'runtime', 'history.sqlite'));
      try {
        cache.prepare('UPDATE origin_chunks SET data=? WHERE chunk_index=0').run(bytes);
      } finally {
        cache.close();
      }
      const beforeOrigin = readOrigin();
      for (let attempt = 0; attempt < 2; attempt++)
        expect(await open(false)).toMatchObject({ code: 'upgrade-required' });
      expect(halted).toBe(2);
      expect(readOrigin()).toBe(beforeOrigin);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps startup and reopen local while a single background history request is pending', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-host-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    let host: Awaited<ReturnType<typeof openCliE2eePairingRuntimeLegacy>> | undefined;
    let resolveHistory: ((page: E2eeWorkspaceHistoryPage) => void) | undefined;
    try {
      const fixture = await execute(setup(directory));
      const material = await prepareCliE2eeMachineLegacy({
        accountId: 'account',
        machineId: 'machine',
        ...fixture.approverPins,
        workspaceId: 'workspace',
        genesisHash: hex(fixture.genesis.toBytes()),
        membershipId: '0a'.repeat(16),
        pairingSessionId: '0b'.repeat(16),
        keyring: noKeyring,
      });
      expect(material.protection).toBe('file');
      const credentialPath = await soleCredentialFile(
        join(
          getLodyDataDir(),
          'e2ee',
          createHash('sha256').update('account').digest('hex'),
          'workspace',
          'custody'
        ),
        hex(fixture.genesis.toBytes())
      );
      const originalCredential = await readFile(credentialPath);
      await fs.unlink(credentialPath);
      await expect(
        prepareCliE2eeMachineLegacy({
          accountId: 'account',
          machineId: 'machine',
          ...fixture.approverPins,
          workspaceId: 'workspace',
          genesisHash: hex(fixture.genesis.toBytes()),
          membershipId: '0a'.repeat(16),
          pairingSessionId: '0b'.repeat(16),
          keyring: noKeyring,
        })
      ).rejects.toThrow();
      await expect(fs.stat(credentialPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await fs.writeFile(credentialPath, originalCredential, { mode: 0o600 });

      for (const changed of [
        { approverDeviceId: '01'.repeat(32) },
        { membershipId: '01'.repeat(16) },
        { machineId: 'another-machine' },
      ]) {
        await expect(
          prepareCliE2eeMachineLegacy({
            accountId: 'account',
            machineId: 'machine',
            ...fixture.approverPins,
            workspaceId: 'workspace',
            genesisHash: hex(fixture.genesis.toBytes()),
            membershipId: '0a'.repeat(16),
            pairingSessionId: '0b'.repeat(16),
            keyring: noKeyring,
            ...changed,
          })
        ).rejects.toThrow();
      }

      const proofContext = {
        genesis: fixture.genesis.toBytes(),
        pairingSessionId: Buffer.from(material.pairingSessionId, 'hex'),
        deviceId: Buffer.from(material.deviceId, 'hex'),
        credentialHash: Buffer.from(material.credentialHash, 'hex'),
      };
      const machineKey = Result.getOrThrow(
        evidenceKeyBundle(Buffer.from(material.possessionEvidenceHex, 'hex'))
      ).signingPublicKey;
      const bindingSignature = Buffer.from(material.bindingSignature, 'hex');
      expect(
        await execute(verifyDeviceCredentialBindingV2(proofContext, machineKey, bindingSignature))
      ).toBe(true);
      expect(
        await execute(
          verifyDeviceCredentialBindingV2(
            { ...proofContext, pairingSessionId: new Uint8Array(16) },
            machineKey,
            bindingSignature
          )
        )
      ).toBe(false);
      expect(material).toEqual(
        await prepareCliE2eeMachineLegacy({
          accountId: 'account',
          machineId: 'machine',
          ...fixture.approverPins,
          workspaceId: 'workspace',
          genesisHash: hex(fixture.genesis.toBytes()),
          membershipId: '0a'.repeat(16),
          pairingSessionId: '0b'.repeat(16),
          keyring: noKeyring,
        })
      );
      const admission = await execute(
        Effect.gen(function* () {
          const custody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'owner'),
            wrapper,
          });
          const owner = yield* custody.openDevice(fixture.genesis);
          const prefix = fixture.records.slice(0, 2);
          const view = Result.getOrThrow(
            verifyLedger({
              anchor: fixture.genesis,
              records: prefix,
              checkpoint: { length: 2, head: hashRecordBytes(prefix[1]!) },
            })
          );
          return yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(view, owner.publicKey, machineAdmissionFromMaterial(material))
            ),
            owner
          );
        })
      );
      let history = Promise.withResolvers<E2eeWorkspaceHistoryPage>();
      resolveHistory = history.resolve;
      let genesisReads = 0;
      const genesisPage = {
        ...page([fixture.genesisRecord]),
        workspaceId: 'workspace',
        genesisHash: hex(fixture.genesis.toBytes()),
      };
      const cloud = {
        getHistory: (input: Parameters<CloudE2eePort['getHistory']>[0]) => {
          if (genesisReads++ === 0) {
            expect(input.fromIndex).toBe(0);
            expect(input.limit).toBe(1);
            return Promise.resolve(genesisPage);
          }
          return history.promise;
        },
        getContentToken: async () => {
          throw new Error('local open must not request content token');
        },
        mailboxCall: async (method: string) =>
          method === 'fetch' ? { items: [], next: null } : null,
      } as CloudE2eePort;
      const options = {
        accountId: 'account',
        machineId: 'machine',
        ...fixture.approverPins,
        workspaceId: 'workspace',
        genesisHash: hex(fixture.genesis.toBytes()),
        cloud,
        keyring: noKeyring,
        onUnavailable: () => {
          throw new Error('unexpected background failure');
        },
      };
      host = await openCliE2eePairingRuntimeLegacy(options);
      expect((await host.status()).length).toBe(1);
      expect('content' in host).toBe(false);
      await expect(openCliE2eeWorkspaceLegacy(options)).rejects.toThrow('e2ee_pairing_required');
      const records = [fixture.genesisRecord, fixture.records[1]!, admission];
      history.resolve({
        ...page(records),
        workspaceId: 'workspace',
        genesisHash: options.genesisHash,
      });
      await host.refresh();
      expect((await host.status()).length).toBe(3);
      await host.close();
      history = Promise.withResolvers<E2eeWorkspaceHistoryPage>();
      resolveHistory = history.resolve;
      const readsBeforeReopen = genesisReads;
      host = await openCliE2eePairingRuntimeLegacy(options);
      expect((await host.status()).length).toBe(3);
      expect(genesisReads).toBe(readsBeforeReopen + 1);
      history.resolve({
        ...page(records, 3),
        workspaceId: 'workspace',
        genesisHash: options.genesisHash,
      });
      await host.refresh();
      await host.close();
      host = undefined;
    } finally {
      if (host) {
        resolveHistory?.({
          workspaceId: 'workspace',
          genesisHash: '',
          startIndex: 0,
          recordsHex: [],
          nextCursor: null,
          position: 'invalid',
          checkpoint: { length: 0, headHash: '' },
        });
        await host.close().catch(() => undefined);
      }
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('continues an interrupted first activation from another explicitly approving same-member frontend', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-second-frontend-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
    try {
      const accountId = 'synthetic-second-frontend-account';
      const machineDirectory = join(
        getLodyDataDir(),
        'e2ee',
        createHash('sha256').update(accountId).digest('hex'),
        'workspace'
      );
      await fs.mkdir(machineDirectory, { recursive: true, mode: 0o700 });
      const fixture = await execute(
        Effect.gen(function* () {
          const custody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'owner'),
            wrapper,
          });
          const a0 = yield* custody.prepareDevice();
          const membershipId = Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(10)));
          const key = Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(20)));
          const signed = yield* signGenesisRecord({
            signer: a0,
            encryptionPublicKey: a0.enc,
            initialKey: key,
            userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(30))),
            membershipId,
          });
          const a = yield* custody.retainDevice(signed.genesis, a0);
          const bCustody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'second-frontend'),
            wrapper,
          });
          const b = yield* bCustody.createDevice(signed.genesis, 'personal');
          const context = {
            version: 2 as const,
            accountId,
            machineId: 'machine',
            workspaceId: 'workspace',
            genesisHash: hex(signed.genesis.toBytes()),
            membershipId: hex(membershipId.toBytes()),
            approverDeviceId: hex(a.deviceId),
            approverSigningPublicKey: hex(a.ledgerSigner.keyBundle.signingPublicKey),
            checkpointPosition: 0,
            checkpointHash: hex(signed.genesis.toBytes()),
            pairingSessionId: '11'.repeat(16),
          };
          const acquire = makeCliE2eeCustody({
            directory: join(machineDirectory, 'custody'),
            keyring: noKeyring,
          });
          const prepare = (input: typeof context) =>
            Effect.scoped(
              Effect.gen(function* () {
                const journal = yield* openMachinePairingJournal(machineDirectory);
                return yield* journal.prepare(input, acquire);
              })
            );
          const original = yield* prepare(context);
          const records = [signed.record];
          let view = Result.getOrThrow(
            verifyLedger({
              anchor: signed.genesis,
              records,
              checkpoint: { length: 1, head: hashRecordBytes(signed.record) },
            })
          );
          const append = Effect.fnUntraced(function* (
            command: Parameters<typeof prepareLedgerCommand>[2]
          ) {
            const record = yield* signLedgerRecord(
              Result.getOrThrow(prepareLedgerCommand(view, a.publicKey, command)),
              a
            );
            records.push(record);
            view = Result.getOrThrow(
              extendLedger(view, [record], {
                length: records.length,
                head: hashRecordBytes(record),
              })
            );
          });
          yield* append({ _tag: 'DeclareCapabilities', capabilities: [1, 2] });
          yield* append(machineAdmissionFromMaterial(original));
          yield* append(
            yield* prepareDeviceAdmission({
              genesis: signed.genesis,
              membershipId,
              signer: b,
              encryptionPublicKey: b.enc,
              kind: 'personal',
            })
          );
          const foreign = yield* custody.prepareDevice();
          const foreignMembership = Result.getOrThrow(
            Bytes.membershipId(new Uint8Array(16).fill(40))
          );
          yield* append({
            _tag: 'AdmitMember',
            membershipId: foreignMembership,
            request: yield* prepareJoinRequest({
              genesis: signed.genesis,
              requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(50))),
              userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(60))),
              encryptionPublicKey: foreign.enc,
              expiresAt: null,
              signer: foreign,
            }),
          });
          const db = new DatabaseSync(':memory:');
          try {
            db.exec('CREATE TABLE records(position INTEGER PRIMARY KEY,record BLOB NOT NULL)');
            records.forEach((record, index) =>
              db.prepare('INSERT INTO records VALUES(?,?)').run(index, record)
            );
            const desktop = makeDesktopLocalPairing({
              db,
              workspaceId: 'workspace',
              genesis: signed.genesis,
              signer: b,
              ledgerSigner: b.ledgerSigner,
              current: () => Effect.succeed(view),
            });
            const bContext = { ...context, ...(yield* desktop.context()) };
            const material = yield* prepare(bContext);
            expect(materialTransport(material)).toBe(materialTransport(original));
            expect(material.credentialHash).toBe(original.credentialHash);
            expect(
              yield* desktop.stage({ ok: true, type: 'prepare', machineId: 'machine', ...material })
            ).toMatchObject({ admitted: true });
            expect(yield* desktop.approve(material.pairingSessionId)).toBeNull();
            yield* desktop.confirmed(material.pairingSessionId);
            const confirm = (
              input: typeof context,
              candidateView = view,
              candidateRecords = records
            ) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const journal = yield* openMachinePairingJournal(machineDirectory);
                  yield* journal.confirm(input, candidateView, candidateRecords);
                })
              );
            const journalDb = new DatabaseSync(join(machineDirectory, 'pairings.sqlite'));
            try {
              journalDb.exec(
                "CREATE TRIGGER unavailable_admission BEFORE UPDATE OF admission ON pairings BEGIN SELECT RAISE(ABORT, 'synthetic admission storage failure'); END"
              );
              const unavailable = yield* Effect.result(confirm(bContext));
              expect(Result.isFailure(unavailable)).toBe(true);
              if (Result.isFailure(unavailable)) expect(unavailable.failure.code).toBe('storage');
              expect(
                journalDb
                  .prepare('SELECT admission FROM pairings WHERE session=?')
                  .get(bContext.pairingSessionId)?.admission
              ).toBeNull();
              journalDb.exec('DROP TRIGGER unavailable_admission');
            } finally {
              journalDb.close();
            }
            yield* confirm(bContext);
            yield* confirm(bContext); // native SQLite and custody reopen
            expect(Result.isFailure(yield* Effect.result(confirm(context)))).toBe(true);
            for (const [index, changed] of [
              { approverDeviceId: '01'.repeat(32) },
              { approverSigningPublicKey: '04' + '01'.repeat(96) },
              { machineId: 'different-machine' },
            ].entries()) {
              const invalid = {
                ...bContext,
                ...changed,
                pairingSessionId: String(index + 2).repeat(32),
              };
              yield* prepare(invalid);
              const rejected = yield* Effect.result(confirm(invalid));
              expect(Result.isFailure(rejected)).toBe(true);
              if (Result.isFailure(rejected)) expect(rejected.failure.code).toBe('not-admitted');
            }
            const revokedRecord = yield* signLedgerRecord(
              Result.getOrThrow(
                prepareLedgerCommand(view, a.publicKey, {
                  _tag: 'RevokeDevice',
                  target: b.publicKey,
                })
              ),
              a
            );
            const revokedRecords = [...records, revokedRecord];
            const revokedView = Result.getOrThrow(
              extendLedger(view, [revokedRecord], {
                length: revokedRecords.length,
                head: hashRecordBytes(revokedRecord),
              })
            );
            const revokedContext = { ...bContext, pairingSessionId: '77'.repeat(16) };
            yield* prepare(revokedContext);
            const revoked = yield* Effect.result(
              confirm(revokedContext, revokedView, revokedRecords)
            );
            expect(Result.isFailure(revoked)).toBe(true);
            if (Result.isFailure(revoked)) expect(revoked.failure.code).toBe('not-admitted');
            const resumedContext = { ...bContext, ...(yield* desktop.context()) };
            const resumed = yield* prepare(resumedContext);
            yield* desktop.stage({ ok: true, type: 'prepare', machineId: 'machine', ...resumed });
            expect(yield* desktop.approve(resumedContext.pairingSessionId)).toBeNull();
            const confirmed = yield* desktop.confirmed(resumedContext.pairingSessionId);
            expect(confirmed.pairingSessionId).toBe(resumedContext.pairingSessionId);
            yield* confirm(resumedContext);
            expect(materialTransport(resumed)).toBe(materialTransport(original));
            expect(resumed.credentialHash).toBe(original.credentialHash);
            const machine = yield* acquire;
            const device = yield* machine.openDevice(signed.genesis);
            const frame = yield* prepareEpochEnvelope({
              context: {
                genesis: signed.genesis,
                epoch: Result.getOrThrow(Bytes.epochNumber(0)),
                sender: Result.getOrThrow(Bytes.deviceId(a.ledgerSigner.deviceId)),
                recipient: Result.getOrThrow(Bytes.deviceId(device.ledgerSigner.deviceId)),
              },
              key,
              signer: a.ledgerSigner,
              ledger: () => Effect.succeed(view),
            });
            const credential = yield* machine.deviceCredential(signed.genesis, device.deviceId);
            return {
              genesisRecordHex: hex(signed.record),
              originalContext: context,
              context: resumedContext,
              confirmed,
              material: resumed,
              records,
              frame,
              senderDeviceId: hex(a.ledgerSigner.deviceId),
              credential,
            };
          } finally {
            db.close();
          }
        })
      );
      let reportHex: string | undefined;
      const cloud = {
        getHistory: async (input: Parameters<CloudE2eePort['getHistory']>[0]) => ({
          ...page(fixture.records, input.after ? fixture.records.length : 0),
          workspaceId: 'workspace',
          genesisHash: fixture.context.genesisHash,
        }),
        getContentToken: async () => {
          throw new Error('unexpected-content-token');
        },
        mailboxCall: async (
          method: keyof E2eeMailboxRequests,
          input: E2eeMailboxRequests[keyof E2eeMailboxRequests]
        ) => {
          if (method === 'fetch')
            return {
              items: [{ sender: fixture.senderDeviceId, frameHex: hex(fixture.frame) }],
              next: null,
            };
          if (method === 'status')
            return {
              ...(input as E2eeMailboxRequests['status']).slot,
              revision: 0,
              status: reportHex ? 'InstallationReported' : 'EnvelopeStored',
            };
          if (method === 'report') {
            reportHex = (input as E2eeMailboxRequests['report']).reportHex;
            return null;
          }
          throw new Error('unexpected-mailbox-operation');
        },
      } as CloudE2eePort;
      const options = {
        accountId,
        workspaceId: 'workspace',
        genesisHash: fixture.context.genesisHash,
        pairingSessionId: fixture.context.pairingSessionId,
        approverDeviceId: fixture.context.approverDeviceId,
        expectedDeviceId: fixture.material.deviceId,
        cloud,
        keyring: noKeyring,
        onUnavailable: () => undefined,
      };
      await expect(
        validateCliE2eePairingIntentLegacy({
          ...fixture.originalContext,
          deviceId: fixture.material.deviceId,
        })
      ).rejects.toThrow();
      await validateCliE2eePairingIntentLegacy({
        ...fixture.context,
        deviceId: fixture.material.deviceId,
      });
      for (const moved of [
        { checkpointPosition: 129, checkpointHash: fixture.context.checkpointHash },
        { checkpointPosition: 0, checkpointHash: 'ab'.repeat(32) },
      ])
        await expect(
          validateCliE2eePairingIntentLegacy({
            ...fixture.context,
            ...moved,
            deviceId: fixture.material.deviceId,
          })
        ).rejects.toThrow('e2ee_binding_conflict');
      await retainCliE2eeWorkspaceBinding(accountId, {
        workspaceId: 'workspace',
        genesisHash: fixture.context.genesisHash,
        genesisRecordHex: fixture.genesisRecordHex,
      });
      await expect(openCliE2eeWorkspaceLegacy(options)).rejects.toThrow('e2ee_pairing_required');
      await activateCliE2eeWorkspaceLegacy(options);
      expect(reportHex).toBeTypeOf('string');
      await activateCliE2eeWorkspaceLegacy(options);
      expect(JSON.parse(await readFile(join(machineDirectory, 'activation.json'), 'utf8'))).toEqual(
        { genesisHash: options.genesisHash, signingPublicKey: materialTransport(fixture.material) }
      );
      host = await openCliE2eeWorkspaceLegacy(options);
      await host.refresh();
      expect(await host.status()).toMatchObject({
        hasCurrentKey: true,
        devicePublicKey: materialTransport(fixture.material),
      });
      await host.close();
      host = undefined;
    } finally {
      await host?.close();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps the first checkpoint for every cursor page before receiving and installing keys', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-paged-cloud-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
    try {
      const accountId = 'synthetic-paged-account';
      const machineDirectory = join(
        getLodyDataDir(),
        'e2ee',
        createHash('sha256').update(accountId).digest('hex'),
        'workspace',
        'custody'
      );
      const fixture = await execute(setup(directory, 67, machineDirectory));
      const binding = {
        workspaceId: 'workspace',
        genesisHash: hex(fixture.genesis.toBytes()),
      };
      const preparedPairing = await prepareCliE2eeMachineLegacy({
        accountId,
        machineId: 'machine',
        ...fixture.approverPins,
        ...binding,
        membershipId: '0a'.repeat(16),
        pairingSessionId: '72'.repeat(16),
        keyring: noKeyring,
      });
      const first = {
        ...page(fixture.records, 0, 64),
        workspaceId: binding.workspaceId,
        genesisHash: binding.genesisHash,
      };
      const last = {
        ...page(fixture.records, 64),
        workspaceId: binding.workspaceId,
        genesisHash: binding.genesisHash,
      };
      const diagnostics: string[] = [];
      let reportHex: string | undefined;
      let deliverEnvelope = false;
      const cloud = {
        getHistory: async (input: Parameters<CloudE2eePort['getHistory']>[0]) => {
          if (input.cursor) {
            if (
              input.cursor !== first.nextCursor ||
              input.after !== undefined ||
              input.checkpoint?.length !== first.checkpoint.length ||
              input.checkpoint.headHash !== first.checkpoint.headHash
            )
              throw new Error('cursor_requires_original_checkpoint');
            return last;
          }
          if (input.checkpoint !== undefined) throw new Error('checkpoint_requires_cursor');
          if (input.after !== undefined) {
            if (input.after !== last.position) throw new Error('unexpected_after');
            return { ...last, startIndex: fixture.records.length, recordsHex: [] };
          }
          return first;
        },
        getContentToken: async () => {
          throw new Error('local_refresh_must_not_request_content_token');
        },
        mailboxCall: async (
          method: keyof E2eeMailboxRequests,
          input: E2eeMailboxRequests[keyof E2eeMailboxRequests]
        ) => {
          if (method === 'fetch')
            return {
              items: deliverEnvelope
                ? [{ sender: fixture.senderDeviceId, frameHex: hex(fixture.frame) }]
                : [],
              next: null,
            };
          if (method === 'status')
            return {
              ...(input as E2eeMailboxRequests['status']).slot,
              revision: 0,
              status: reportHex ? 'InstallationReported' : 'EnvelopeStored',
            };
          if (method === 'report') {
            reportHex = (input as E2eeMailboxRequests['report']).reportHex;
            return null;
          }
          throw new Error('unexpected_mailbox_operation');
        },
      } as CloudE2eePort;
      const hostOptions = {
        pairingSessionId: preparedPairing.pairingSessionId,
        approverDeviceId: fixture.approverPins.approverDeviceId,
        expectedDeviceId: preparedPairing.deviceId,
        accountId,
        workspaceId: binding.workspaceId,
        genesisHash: binding.genesisHash,
        cloud,
        keyring: noKeyring,
        onUnavailable: () => {
          diagnostics.push('background-unavailable');
        },
      };
      await expect(openCliE2eeWorkspaceLegacy(hostOptions)).rejects.toThrow(
        'e2ee_pairing_required'
      );
      for (const changed of [
        { approverDeviceId: '01'.repeat(32) },
        { pairingSessionId: '01'.repeat(16) },
        { expectedDeviceId: '01'.repeat(32) },
      ]) {
        await expect(
          activateCliE2eeWorkspaceLegacy({ ...hostOptions, ...changed })
        ).rejects.toThrow(/e2ee_(pairing_unconfirmed|binding_conflict)/);
        expect(reportHex).toBeUndefined();
      }
      await expect(activateCliE2eeWorkspaceLegacy(hostOptions)).rejects.toThrow(
        'e2ee_waiting_for_key'
      );
      const journalPath = join(machineDirectory, '..', 'pairings.sqlite');
      const journal = new DatabaseSync(journalPath);
      const originalAdmission = journal
        .prepare('SELECT admission FROM pairings WHERE session=?')
        .get(preparedPairing.pairingSessionId)?.admission as Uint8Array;
      expect(originalAdmission).toBeInstanceOf(Uint8Array);
      const damaged = new Uint8Array(originalAdmission);
      damaged[damaged.length - 1] ^= 1;
      journal
        .prepare('UPDATE pairings SET admission=? WHERE session=?')
        .run(damaged, preparedPairing.pairingSessionId);
      deliverEnvelope = true;
      await expect(activateCliE2eeWorkspaceLegacy(hostOptions)).rejects.toThrow(
        /e2ee_(pairing_unconfirmed|binding_conflict)/
      );
      expect(reportHex).toBeUndefined();
      journal
        .prepare('UPDATE pairings SET admission=? WHERE session=?')
        .run(originalAdmission, preparedPairing.pairingSessionId);
      journal.close();
      diagnostics.length = 0;

      await expect(openCliE2eeWorkspaceLegacy(hostOptions)).rejects.toThrow(
        'e2ee_pairing_required'
      );
      deliverEnvelope = true;
      await activateCliE2eeWorkspaceLegacy(hostOptions);
      const { retainCliE2eeMachineBootstrapLegacy, loadCliE2eeMachineBootstrapLegacy } =
        await import('../src/lib/e2ee/workspace-legacy');
      const routing = {
        accountId,
        workspaceId: binding.workspaceId,
        genesisHash: binding.genesisHash,
        deviceId: preparedPairing.deviceId,
        machineId: 'machine',
        deploymentUrl: 'https://cloud.synthetic.test',
      };
      await retainCliE2eeMachineBootstrapLegacy(routing, noKeyring);
      const legacyLoaded = await loadCliE2eeMachineBootstrapLegacy(
        `${accountId}/${binding.workspaceId}`,
        'machine',
        noKeyring
      );
      expect(legacyLoaded.credential).toBe(fixture.credential);
      expect(legacyLoaded.bootstrap.ingressUrl).toBeUndefined();
      const routingWithIngress = {
        ...routing,
        ingressUrl: 'https://edge.synthetic.test',
      };
      await retainCliE2eeMachineBootstrapLegacy(routingWithIngress, noKeyring);
      const loadedWithIngress = await loadCliE2eeMachineBootstrapLegacy(
        `${accountId}/${binding.workspaceId}`,
        'machine',
        noKeyring
      );
      expect(loadedWithIngress.credential).toBe(fixture.credential);
      expect(loadedWithIngress.bootstrap.ingressUrl).toBe('https://edge.synthetic.test');
      const { Scope: bootstrapScope, Exit: bootstrapExit } = await import('effect');
      const leaseScope = await Effect.runPromise(bootstrapScope.make());
      await Effect.runPromise(
        leaseE2eeIdentity(join(machineDirectory, '..'), true).pipe(
          bootstrapScope.provide(leaseScope)
        )
      );
      try {
        await expect(
          loadCliE2eeMachineBootstrapLegacy(
            `${accountId}/${binding.workspaceId}`,
            'machine',
            noKeyring
          )
        ).rejects.toThrow('e2ee_identity-busy');
        await expect(retainCliE2eeMachineBootstrapLegacy(routing, noKeyring)).rejects.toThrow(
          'e2ee_identity-busy'
        );
      } finally {
        await Effect.runPromise(bootstrapScope.close(leaseScope, bootstrapExit.void));
      }
      const routingPath = join(machineDirectory, '..', 'remote-bootstrap.json');
      const retainedRouting = await readFile(routingPath, 'utf8');
      await fs.writeFile(
        routingPath,
        JSON.stringify({
          ...JSON.parse(retainedRouting),
          deploymentUrl: 'https://foreign.synthetic.test',
        })
      );
      await expect(
        loadCliE2eeMachineBootstrapLegacy(
          `${accountId}/${binding.workspaceId}`,
          'machine',
          noKeyring
        )
      ).rejects.toThrow('e2ee_binding_conflict');
      await fs.writeFile(routingPath, retainedRouting);
      const originalFs =
        await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      for (const file of [
        'activation.json',
        'binding.json',
        join('custody', `${binding.genesisHash}.machine.device`),
      ]) {
        const failure = Object.assign(new Error('synthetic file descriptor exhaustion'), {
          code: 'EMFILE',
        });
        const failedPath = join(machineDirectory, '..', file);
        const fileOpen = vi.spyOn(fs, 'open').mockImplementation((path, ...args) => {
          if (path === failedPath) return Promise.reject(failure);
          return originalFs.open(path, ...args);
        });
        try {
          await expect(openCliE2eeWorkspaceLegacy(hostOptions)).rejects.toBe(failure);
        } finally {
          fileOpen.mockRestore();
        }
        host = await openCliE2eeWorkspaceLegacy(hostOptions);
        expect((await host.status()).hasCurrentKey).toBe(true);
        await host.close();
        host = undefined;
      }
      host = await openCliE2eeWorkspaceLegacy(hostOptions);
      await host.refresh();
      const status = await host.status();
      expect(status.length).toBe(fixture.records.length);
      expect(status.position).toBe(last.position);
      expect(status.hasCurrentKey).toBe(true);
      expect(reportHex).toMatch(/^[0-9a-f]+$/);
      expect(diagnostics).toEqual([]);
      await host.close();
      host = await openCliE2eeWorkspaceLegacy({
        ...hostOptions,
        cloud: {
          ...cloud,
          getHistory: async () => {
            throw new Error('offline');
          },
        },
        onUnavailable: () => {},
      });
      expect((await host.status()).hasCurrentKey).toBe(true);
      expect((await host.status()).length).toBe(fixture.records.length);
    } finally {
      await host?.close();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  describe('same-machine activation from the pinned anchor and in-place promotion', () => {
    /** A genuine admitted machine identity, its mailbox envelope and history from `setup`. */
    const handoffFixture = async (name: string, count: number) => {
      const directory = await mkdtemp(join(tmpdir(), `cli-e2ee-handoff-${name}-`));
      vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
      const accountId = `synthetic-handoff-${name}`;
      const identity = join(
        getLodyDataDir(),
        'e2ee',
        createHash('sha256').update(accountId).digest('hex'),
        'workspace'
      );
      const fixture = await execute(setup(directory, count, join(identity, 'custody')));
      const genesisHash = hex(fixture.genesis.toBytes());
      const prepared = await prepareCliE2eeMachineLegacy({
        accountId,
        machineId: 'machine',
        ...fixture.approverPins,
        workspaceId: 'workspace',
        genesisHash,
        membershipId: '0a'.repeat(16),
        pairingSessionId: '73'.repeat(16),
        keyring: noKeyring,
      });
      if ('superseded' in prepared) throw new Error('unexpected superseded preparation');
      const historyReads: Parameters<CloudE2eePort['getHistory']>[0][] = [];
      let history: (
        input: Parameters<CloudE2eePort['getHistory']>[0]
      ) => ReturnType<typeof page> = () => {
        throw new Error('history_must_not_be_read');
      };
      const cloud = {
        getHistory: async (input: Parameters<CloudE2eePort['getHistory']>[0]) => {
          historyReads.push(input);
          return { ...history(input), workspaceId: 'workspace', genesisHash };
        },
        getContentToken: async () => {
          throw new Error('unexpected_content_token');
        },
        mailboxCall: async (
          method: keyof E2eeMailboxRequests,
          input: E2eeMailboxRequests[keyof E2eeMailboxRequests]
        ) => {
          if (method === 'fetch')
            return {
              items: [{ sender: fixture.senderDeviceId, frameHex: hex(fixture.frame) }],
              next: null,
            };
          if (method === 'status')
            return {
              ...(input as E2eeMailboxRequests['status']).slot,
              revision: 0,
              status: 'InstallationReported',
            };
          if (method === 'report') return null;
          throw new Error('unexpected_mailbox_operation');
        },
      } as CloudE2eePort;
      const options = {
        machineId: 'machine',
        accountId,
        workspaceId: 'workspace',
        genesisHash,
        pairingSessionId: prepared.pairingSessionId,
        approverDeviceId: fixture.approverPins.approverDeviceId,
        expectedDeviceId: prepared.deviceId,
        cloud,
        keyring: noKeyring,
        onUnavailable: () => undefined,
      };
      const leaseFree = () =>
        Effect.runPromise(
          Effect.scoped(leaseE2eeIdentity(identity, true)).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false))
          )
        );
      return {
        directory,
        identity,
        fixture,
        options,
        historyReads,
        prepared,
        serve: (next: typeof history) => {
          history = next;
        },
        leaseFree,
      };
    };

    it('activates from paged history read from the pinned genesis, then starts the runtime on the same owner without reopening custody', async () => {
      const t = await handoffFixture('offline', 67);
      t.serve((input) => {
        const start = input.cursor ? Number(input.cursor.slice('cursor-'.length)) : 0;
        return page(t.fixture.records, start, Math.min(start + 64, t.fixture.records.length));
      });
      let promoted:
        | Awaited<ReturnType<typeof activateAndPromoteCliE2eeWorkspaceLegacy>>
        | undefined;
      const original = join(t.identity, 'custody', `${t.options.genesisHash}.machine.device`);
      const originalOpens = () =>
        vi.mocked(fs.open).mock.calls.filter(([path]) => path === original).length;
      try {
        const before = originalOpens();
        promoted = await activateAndPromoteCliE2eeWorkspaceLegacy(t.options);
        expect(t.historyReads.map((input) => input.cursor)).toEqual([undefined, 'cursor-64']);
        const activationOpens = originalOpens() - before;
        expect(activationOpens).toBeGreaterThan(0);
        expect(await promoted.status()).toMatchObject({
          length: t.fixture.records.length,
          hasCurrentKey: true,
          deviceId: t.options.expectedDeviceId,
        });
        expect(JSON.parse(await readFile(join(t.identity, 'activation.json'), 'utf8'))).toEqual({
          genesisHash: t.options.genesisHash,
          signingPublicKey: materialTransport(t.prepared),
        });
        expect(await t.leaseFree()).toBe(false);
        let attached: unknown;
        const create = vi
          .spyOn(LoroDocumentManager, 'create')
          .mockImplementation(async (_workspaceId, _userId, _logger, managerOptions) => {
            attached = managerOptions?.encryptedWorkspace;
            throw new Error('synthetic room attach failure');
          });
        try {
          await expect(
            Lody.create({
              logger: getLogger('e2ee-handoff-test'),
              workspaceId: 'workspace' as WorkspaceId,
              contentMode: 'e2ee',
              genesisHash: t.options.genesisHash,
              token: 'token',
              userId: t.options.accountId,
              machineId: 'machine',
              machineName: 'machine',
              cloudPort: { ...createTestCloudPort(), e2ee: t.options.cloud },
              encryptedWorkspace: promoted,
            } as unknown as Parameters<typeof Lody.create>[0])
          ).rejects.toThrow('synthetic room attach failure');
        } finally {
          create.mockRestore();
        }
        expect(attached).toBe(promoted);
        expect(originalOpens() - before).toBe(activationOpens);
        expect(await t.leaseFree()).toBe(true);
        await expect(promoted.status()).rejects.toThrow('e2ee_closed');
      } finally {
        await promoted?.close();
        vi.unstubAllEnvs();
        await rm(t.directory, { recursive: true, force: true });
      }
    });

    it('refuses a first history page whose record is not the pinned genesis, retaining nothing', async () => {
      const t = await handoffFixture('tampered', 2);
      let promoted:
        | Awaited<ReturnType<typeof activateAndPromoteCliE2eeWorkspaceLegacy>>
        | undefined;
      try {
        const genesisFile = join(t.identity, `genesis-${t.options.genesisHash}.record`);
        t.serve(() => page(t.fixture.records.slice(1)));
        await expect(activateAndPromoteCliE2eeWorkspaceLegacy(t.options)).rejects.toThrow(
          'e2ee_binding_conflict'
        );
        await expect(fs.stat(genesisFile)).rejects.toMatchObject({ code: 'ENOENT' });
        t.serve(() => page(t.fixture.records));
        promoted = await activateAndPromoteCliE2eeWorkspaceLegacy(t.options);
        expect(await promoted.status()).toMatchObject({ length: 3, hasCurrentKey: true });
        expect(new Uint8Array(await readFile(genesisFile))).toEqual(t.fixture.genesisRecord);
      } finally {
        await promoted?.close();
        vi.unstubAllEnvs();
        await rm(t.directory, { recursive: true, force: true });
      }
    });
  });

  it.each(['not-a-staging-recipient', 'temporary-io'])(
    'installs a late-admitted machine key from the real mailbox despite %s',
    async (reason) => {
      const directory = await mkdtemp(join(tmpdir(), 'cli-staging-mailbox-'));
      try {
        const fixture = await execute(setup(directory, 2, join(directory, 'machine'), true, true));
        await execute(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({
              directory: join(directory, 'late-machine'),
              keyring: noKeyring,
            });
            const device = yield* custody.createDevice(fixture.genesis);
            const ownerCustody = yield* makeNodeE2eeCustody({
              directory: join(directory, 'owner'),
              wrapper,
            });
            const owner = yield* ownerCustody.openDevice(fixture.genesis);
            const records = [...fixture.records, ...fixture.rotationSuffix];
            let view = Result.getOrThrow(
              verifyLedger({
                anchor: fixture.genesis,
                records,
                checkpoint: { length: records.length, head: hashRecordBytes(records.at(-1)!) },
              })
            );
            const admission = yield* prepareDeviceAdmission({
              genesis: fixture.genesis,
              membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(10))),
              signer: device,
              encryptionPublicKey: device.enc,
              kind: 'machine',
              machineId: 'late-machine',
            });
            const record = yield* signLedgerRecord(
              Result.getOrThrow(prepareLedgerCommand(view, owner.publicKey, admission)),
              owner
            );
            records.push(record);
            view = Result.getOrThrow(
              extendLedger(view, [record], {
                length: records.length,
                head: hashRecordBytes(record),
              })
            );
            expect(
              fixture.stagedGroup!.envelopes.some(
                (row) => row.recipient === hex(device.ledgerSigner.deviceId)
              )
            ).toBe(false);
            const mailboxHost = yield* makeSqliteKeyMailbox({
              path: join(directory, 'mailbox.sqlite'),
              mode: 'create',
              genesis: fixture.genesis,
              ledger: () => Effect.succeed(view),
            });
            const mailbox = Context.get(
              yield* Layer.build(
                referenceKeyMailbox(
                  mailboxHost,
                  Result.getOrThrow(Bytes.deviceId(device.ledgerSigner.deviceId))
                )
              ),
              KeyMailbox
            );
            const runtime = yield* makeCliE2eeRuntime({
              directory: join(directory, 'runtime'),
              workspaceId: 'workspace',
              custody,
              device,
              genesisRecord: fixture.genesisRecord,
              mailbox,
              staging: { readGroup: () => Effect.fail(new Error(reason)) },
            });
            yield* runtime.ingest(page(records));
            for (let attempt = 0; attempt < 2; attempt++) {
              yield* runtime.receiveKeys();
              expect((yield* runtime.status()).hasCurrentKey).toBe(false);
              expect((yield* runtime.status()).writeEpoch).toBeNull();
            }
            const frame = yield* prepareEpochEnvelope({
              context: {
                genesis: fixture.genesis,
                epoch: Result.getOrThrow(Bytes.epochNumber(1)),
                sender: Result.getOrThrow(Bytes.deviceId(owner.ledgerSigner.deviceId)),
                recipient: Result.getOrThrow(Bytes.deviceId(device.ledgerSigner.deviceId)),
              },
              key: Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(72))),
              signer: owner.ledgerSigner,
              ledger: () => Effect.succeed(view),
            });
            const senderMailbox = Context.get(
              yield* Layer.build(
                referenceKeyMailbox(
                  mailboxHost,
                  Result.getOrThrow(Bytes.deviceId(owner.ledgerSigner.deviceId))
                )
              ),
              KeyMailbox
            );
            yield* senderMailbox.put('01'.repeat(16), frame);
            yield* runtime.receiveKeys();
            expect((yield* runtime.status()).hasCurrentKey).toBe(true);
            const binding = yield* runtime.binding('doc:late-machine', 'loro', 1);
            const input = {
              context: {
                protocol: 'loro-streams-crdt-payload-protection' as const,
                version: 2 as const,
                kind: 'update_batch' as const,
              },
              plaintext: new Uint8Array([4, 5]),
              additionalData: () => new Uint8Array([3]),
            };
            const sealed = yield* binding.seal(input);
            expect(
              yield* binding.open({ ...input, ...sealed, additionalData: new Uint8Array([3]) })
            ).toEqual(input.plaintext);
            const recoveryKey = Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(73)));
            const baseKey = Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(20)));
            for (const op of [
              [9, [2]],
              [
                11,
                2,
                Result.getOrThrow(commitEpochKey(fixture.genesis, 2, recoveryKey)).toBytes(),
                0,
                Result.getOrThrow(
                  sealHistoryPacket({
                    genesis: fixture.genesis,
                    epoch: 2,
                    baseEpoch: 0,
                    currentKey: recoveryKey,
                    previousKey: baseKey,
                  })
                ),
              ],
            ] as const) {
              const body = Result.getOrThrow(encodeCbor([view.head.toBytes(), owner.deviceId, op]));
              const record = yield* signLedgerRecord(
                Result.getOrThrow(prepareLedgerRecord(view, body)),
                owner
              );
              records.push(record);
              view = Result.getOrThrow(
                extendLedger(view, [record], {
                  head: hashRecordBytes(record),
                  length: records.length,
                })
              );
            }
            yield* runtime.ingest(page(records));
            expect((yield* runtime.status()).writeEpoch).toBeNull();
            expect((yield* runtime.status()).writeEpoch).toBeNull();
          })
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it('creates the receive journal on first key reception and never opens an unused repair journal', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-lazy-journals-'));
    try {
      const fixture = await execute(setup(directory));
      const journals = async () =>
        (await readdir(join(directory, 'runtime'))).filter((name) =>
          ['receive.sqlite', 'repair.sqlite'].includes(name)
        );
      await execute(
        Effect.gen(function* () {
          const view = Result.getOrThrow(
            verifyLedger({
              anchor: fixture.genesis,
              records: fixture.records,
              checkpoint: {
                head: hashRecordBytes(fixture.records.at(-1)!),
                length: fixture.records.length,
              },
            })
          );
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          const backend = yield* makeSqliteKeyMailbox({
            path: join(directory, 'mailbox.sqlite'),
            mode: 'create',
            genesis: fixture.genesis,
            ledger: () => Effect.succeed(view),
          });
          const sender = Result.getOrThrow(
            Bytes.deviceId(Buffer.from(fixture.senderDeviceId, 'hex'))
          );
          yield* Context.get(
            yield* Layer.build(referenceKeyMailbox(backend, sender)),
            KeyMailbox
          ).put('ad'.repeat(16), fixture.frame);
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
            mailbox: Context.get(
              yield* Layer.build(
                referenceKeyMailbox(
                  backend,
                  Result.getOrThrow(Bytes.deviceId(device.ledgerSigner.deviceId))
                )
              ),
              KeyMailbox
            ),
          });
          yield* runtime.ingest(page(fixture.records));
          expect(yield* Effect.promise(journals)).toEqual([]);
          yield* runtime.receiveKeys();
          expect((yield* runtime.status()).hasCurrentKey).toBe(true);
          expect(yield* Effect.promise(journals)).toEqual(['receive.sqlite']);
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not reject a good mailbox envelope after a temporary installed-key write failure', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-mailbox-io-'));
    try {
      const fixture = await execute(setup(directory));
      await execute(
        Effect.gen(function* () {
          const view = Result.getOrThrow(
            verifyLedger({
              anchor: fixture.genesis,
              records: fixture.records,
              checkpoint: {
                head: hashRecordBytes(fixture.records.at(-1)!),
                length: fixture.records.length,
              },
            })
          );
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          const mailboxPath = join(directory, 'mailbox.sqlite');
          const backend = yield* makeSqliteKeyMailbox({
            path: mailboxPath,
            mode: 'create',
            genesis: fixture.genesis,
            ledger: () => Effect.succeed(view),
          });
          const sender = Result.getOrThrow(
            Bytes.deviceId(Buffer.from(fixture.senderDeviceId, 'hex'))
          );
          const outgoing = Context.get(
            yield* Layer.build(referenceKeyMailbox(backend, sender)),
            KeyMailbox
          );
          const mailbox = Context.get(
            yield* Layer.build(
              referenceKeyMailbox(
                backend,
                Result.getOrThrow(Bytes.deviceId(device.ledgerSigner.deviceId))
              )
            ),
            KeyMailbox
          );
          yield* outgoing.put('ad'.repeat(16), fixture.frame);
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
            mailbox,
          });
          yield* runtime.ingest(page(fixture.records));
          const local = new DatabaseSync(join(directory, 'runtime', 'installed-keys.sqlite'));
          const remote = new DatabaseSync(mailboxPath);
          try {
            local.exec(
              "CREATE TRIGGER block_install BEFORE INSERT ON installed_epoch_keys BEGIN SELECT RAISE(ABORT,'synthetic storage unavailable'); END"
            );
            const failed = yield* Effect.result(runtime.receiveKeys());
            expect(Result.isFailure(failed)).toBe(true);
            expect(remote.prepare('SELECT count(*) AS n FROM mailbox_rejected').get()!.n).toBe(0);
            expect(remote.prepare('SELECT revision FROM mailbox_slots').get()!.revision).toBe(0);
            local.exec('DROP TRIGGER block_install');
            yield* runtime.receiveKeys();
            expect((yield* runtime.status()).hasCurrentKey).toBe(true);
          } finally {
            remote.close();
            local.close();
          }
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('installs a committed staged epoch on a machine after the publisher scope is gone', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-staged-epoch-'));
    let elapsed = 0;
    const realClock = Effect.runSync(Clock.Clock);
    const clock: Clock.Clock = Object.assign(Object.create(realClock), {
      currentTimeMillisUnsafe: () => 1_800_000_000_000 + elapsed,
      monotonicTimeNanosUnsafe: () => BigInt(elapsed) * 1_000_000n,
    });
    try {
      const fixture = await execute(setup(directory, 2, join(directory, 'machine'), true, true));
      const stagedGroup = fixture.stagedGroup;
      if (!stagedGroup) throw new Error('missing synthetic group');
      const mailbox: KeyMailbox['Service'] = {
        fetch: (slot) =>
          Effect.succeed({
            items: slot === 0 ? [{ sender: fixture.senderDeviceId, frame: fixture.frame }] : [],
            next: null,
          }),
        status: (slot) => Effect.succeed({ ...slot, revision: 0, status: 'NeedsEnvelope' }),
        report: () => Effect.void,
        put: () => Effect.void,
        read: () => Effect.succeed(null),
        repair: () => Effect.void,
      };
      const records = [...fixture.records, ...fixture.rotationSuffix];
      const request = {
        context: {
          protocol: 'loro-streams-crdt-payload-protection',
          version: 2,
          kind: 'update_batch',
        } as const,
        plaintext: new Uint8Array([1, 2]),
        additionalData: () => new Uint8Array([3]),
      };
      let retained: { header: Uint8Array; sealed: Uint8Array } | undefined;
      for (const reopened of [false, true])
        await execute(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({
              directory: join(directory, 'machine'),
              keyring: noKeyring,
            });
            const device = yield* custody.openDevice(fixture.genesis);
            const runtime = yield* makeCliE2eeRuntime({
              directory: join(directory, 'runtime'),
              workspaceId: 'workspace',
              custody,
              device,
              genesisRecord: fixture.genesisRecord,
              mailbox,
              staging: { readGroup: () => Effect.succeed(stagedGroup) },
            });
            if (!reopened) {
              yield* runtime.ingest(page(fixture.records));
              yield* runtime.receiveKeys();
              const prior = yield* runtime.binding('doc:after-rotation', 'loro', 0);
              retained = yield* prior.seal(request);
              yield* runtime.ingest(page(records, fixture.records.length));
            }
            expect((yield* runtime.status()).hasCurrentKey).toBe(false);
            const retainedStatus = yield* runtime.status();
            expect(retainedStatus.writeEpoch, JSON.stringify({ reopened, ...retainedStatus })).toBe(
              0
            );
            const old = yield* runtime.binding('doc:after-rotation', 'loro', 0);
            elapsed = reopened ? 900_000 : 899_999;
            const outcome = yield* Effect.result(old.seal(request));
            if (reopened)
              expect(outcome).toMatchObject({
                _tag: 'Failure',
                failure: { code: 'key-update-required' },
              });
            else
              expect(
                Result.getOrThrow(inspectContentFrame(Result.getOrThrow(outcome).sealed)).epoch
              ).toBe(0);
            if (!retained) throw new Error('missing pre-rotation original');
            expect(
              yield* old.open({ ...request, ...retained, additionalData: new Uint8Array([3]) })
            ).toEqual(request.plaintext);
            if (!reopened) return;
            yield* runtime.receiveKeys();
            expect((yield* runtime.status()).hasCurrentKey).toBe(true);
            const sealed = yield* old.seal({
              context: {
                protocol: 'loro-streams-crdt-payload-protection',
                version: 2,
                kind: 'update_batch',
              },
              plaintext: new Uint8Array([1, 2]),
              additionalData: () => new Uint8Array([3]),
            });
            expect(Result.getOrThrow(inspectContentFrame(sealed.sealed)).epoch).toBe(1);
            expect(sealed.sealed.length).toBeGreaterThan(2);
          }).pipe(Effect.provideService(Clock.Clock, clock))
        );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('installs a real signed envelope, reports it, and protects content after reopening', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-receive-'));
    try {
      const fixture = await execute(setup(directory));
      let report: Uint8Array | undefined;
      const mailbox: KeyMailbox['Service'] = {
        fetch: () =>
          Effect.succeed({
            items: [{ sender: fixture.senderDeviceId, frame: fixture.frame }],
            next: null,
          }),
        status: (slot) =>
          Effect.succeed({
            ...slot,
            revision: 0,
            status: report ? 'InstallationReported' : 'EnvelopeStored',
          }),
        report: (value) =>
          Effect.sync(() => {
            report = value.slice();
          }),
        put: () => Effect.void,
        read: () => Effect.succeed(null),
        repair: () => Effect.void,
      };
      const context = {
        protocol: 'loro-streams-crdt-payload-protection' as const,
        version: 2 as const,
        kind: 'update_batch' as const,
      };
      const plaintext = new TextEncoder().encode('CANARY-SYNTHETIC-CLI-CONTENT');
      const sealed = await execute(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
            mailbox,
          });
          yield* runtime.ingest(page(fixture.records));
          yield* runtime.receiveKeys();
          expect((yield* runtime.status()).hasCurrentKey).toBe(true);
          const binding = yield* runtime.binding('doc:synthetic', 'loro', 0);
          return yield* binding.seal({
            context,
            plaintext,
            additionalData: (header) => new Uint8Array([...header, 9]),
          });
        })
      );
      expect(report?.length).toBeGreaterThan(0);
      expect(Buffer.from(sealed.sealed).includes(plaintext)).toBe(false);
      const reopened = await execute(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
          });
          expect((yield* runtime.status()).hasCurrentKey).toBe(true);
          const binding = yield* runtime.binding('doc:synthetic', 'loro', 0);
          return yield* binding.open({
            ...sealed,
            context,
            additionalData: new Uint8Array([...sealed.header, 9]),
          });
        })
      );
      expect(reopened).toEqual(plaintext);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps an existing content binding sending when another device is revoked', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-rotation-stop-'));
    try {
      const fixture = await execute(setup(directory, 2, join(directory, 'machine'), true));
      const mailbox: KeyMailbox['Service'] = {
        fetch: () =>
          Effect.succeed({
            items: [{ sender: fixture.senderDeviceId, frame: fixture.frame }],
            next: null,
          }),
        status: (slot) => Effect.succeed({ ...slot, revision: 0, status: 'EnvelopeStored' }),
        report: () => Effect.void,
        put: () => Effect.void,
        read: () => Effect.succeed(null),
        repair: () => Effect.void,
      };
      await execute(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
            mailbox,
          });
          yield* runtime.ingest(page(fixture.records));
          yield* runtime.receiveKeys();
          const binding = yield* runtime.binding('doc:synthetic', 'loro', 0);
          const plaintext = new TextEncoder().encode('local edit retained after revocation');
          const request = {
            context: {
              protocol: 'loro-streams-crdt-payload-protection',
              version: 2,
              kind: 'update_batch',
            } as const,
            plaintext,
            additionalData: () => new Uint8Array([3]),
          };
          const before = yield* binding.seal(request);
          expect(before.sealed.byteLength).toBeGreaterThan(plaintext.byteLength);
          const full = [...fixture.records, ...fixture.rotationSuffix];
          yield* runtime.ingest(page(full, fixture.records.length));
          expect((yield* runtime.status()).rotationRequired).toBe(true);
          expect((yield* runtime.status()).hasCurrentKey).toBe(true);
          expect(Result.isSuccess(yield* Effect.result(binding.seal(request)))).toBe(true);
          expect(new TextDecoder().decode(plaintext)).toBe('local edit retained after revocation');
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a tampered suffix without advancing, then accepts a valid retry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-tamper-'));
    try {
      const fixture = await execute(setup(directory));
      await execute(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(fixture.genesis);
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord: fixture.genesisRecord,
          });
          const damaged = fixture.record.slice();
          damaged[damaged.length - 1] ^= 1;
          expect(
            Result.isFailure(
              yield* Effect.result(
                runtime.ingest(page([fixture.genesisRecord, fixture.records[1]!, damaged]))
              )
            )
          ).toBe(true);
          expect((yield* runtime.status()).position).toBe(null);
          expect((yield* runtime.ingest(page(fixture.records))).length).toBe(3);
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it('records an exact device revocation so the next offer uses a fresh identity offline', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-device-revoked-'));
  vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
  const { CloudE2eeDeviceRevoked } = await import('../src/lib/cloud-e2ee-errors');
  const accountId = 'revoked-account';
  const { systemMachineConfigVault } = await import('../src/plugins/plugin-machine-config');
  const credentials = new Set<string>();
  const erase = vi
    .spyOn(systemMachineConfigVault, 'remove')
    .mockImplementation(async (key) => credentials.delete(key));
  const root = join(
    getLodyDataDir(),
    'e2ee',
    createHash('sha256').update(accountId).digest('hex'),
    'workspace'
  );
  let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
  try {
    const fixture = await execute(setup(directory, 2, join(root, 'custody')));
    const binding = {
      workspaceId: 'workspace',
      genesisHash: hex(fixture.genesis.toBytes()),
      genesisRecordHex: hex(fixture.genesisRecord),
    };
    await retainCliE2eeWorkspaceBinding(accountId, binding);
    const key = await execute(
      Effect.gen(function* () {
        const custody = yield* makeCliE2eeCustody({
          directory: join(root, 'custody'),
          keyring: noKeyring,
        });
        return hex((yield* custody.openDevice(fixture.genesis)).publicKey.toBytes());
      })
    );
    await fs.writeFile(
      join(root, 'activation.json'),
      JSON.stringify({ genesisHash: binding.genesisHash, signingPublicKey: key })
    );
    let revoked = false;
    let confirmed = false;
    const removed: string[] = [];
    host = await openCliE2eeWorkspaceLegacy({
      accountId,
      ...binding,
      keyring: noKeyring,
      onUnavailable: () => {},
      onRemoved: async (reason) => {
        removed.push(String(reason));
      },
      cloud: {
        getHistory: async () => {
          if (revoked) throw new Error('unauthorized');
          return page(fixture.records);
        },
        getContentToken: async () => {
          if (confirmed) throw new CloudE2eeDeviceRevoked();
          throw new Error('unauthorized');
        },
        mailboxCall: async (method: string) => {
          if (method === 'fetch') return { items: [], next: null };
          throw new Error('unavailable');
        },
      } as unknown as CloudE2eePort,
    });
    const active = join(host.repositoryDirectory, 'plugins');
    const otherRoots = [
      join(root, 'content', 'ff'.repeat(32), key, 'plugins'),
      join(root, 'content', binding.genesisHash, 'aa'.repeat(32), 'plugins'),
      join(
        getLodyDataDir(),
        'e2ee',
        createHash('sha256').update('other-account').digest('hex'),
        'workspace',
        'content',
        binding.genesisHash,
        key,
        'plugins'
      ),
      join(getLodyDataDir(), 'plugins', 'workspace'),
    ];
    for (const owner of [active, ...otherRoots]) {
      await fs.mkdir(owner, { recursive: true });
      await fs.writeFile(join(owner, 'catalog.json'), '[]');
    }
    for (const owner of [active, ...otherRoots]) {
      await fs.mkdir(join(owner, 'settings'));
      credentials.add(JSON.stringify(['encrypted-plugin-config', owner]));
    }
    await host.refresh();
    const history = join(host.repositoryDirectory, 'roost');
    const sibling = join(root, '..', 'sibling', 'content', binding.genesisHash, key, 'roost');
    await fs.mkdir(history, { recursive: true });
    await fs.mkdir(sibling, { recursive: true });
    for (const name of [
      'history.sqlite3',
      'history.sqlite3-wal',
      'history.sqlite3-shm',
      'history.sqlite3.identity.sqlite3',
    ])
      await fs.writeFile(join(history, name), 'synthetic');
    await fs.writeFile(join(sibling, 'history.sqlite3'), 'sibling history');
    revoked = true;
    await host.settleRejectedMachineAccess();
    expect(await fs.readFile(join(history, 'history.sqlite3'), 'utf8')).toBe('synthetic');
    await expect(fs.access(join(root, 'revoked-device.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    confirmed = true;
    await host.settleRejectedMachineAccess();
    await expect(fs.stat(history)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(join(sibling, 'history.sqlite3'), 'utf8')).toBe('sibling history');
    expect(credentials).toEqual(
      new Set(otherRoots.map((owner) => JSON.stringify(['encrypted-plugin-config', owner])))
    );
    expect(host.pluginAuthoritySignal.aborted).toBe(true);
    await expect(fs.access(active)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const owner of otherRoots)
      expect(await fs.readFile(join(owner, 'catalog.json'), 'utf8')).toBe('[]');
    expect(removed).toEqual(['device-revoked']);
    await expect(fs.readFile(join(root, 'removed.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await fs.readFile(join(root, 'revoked-device.json'), 'utf8'))).toEqual({
      genesisHash: binding.genesisHash,
      signingPublicKey: key,
    });
    await host.close();
    host = undefined;
    await fs.mkdir(history, { recursive: true });
    await fs.writeFile(join(history, 'history.sqlite3-wal'), 'pending');
    await expect(
      openCliE2eeWorkspaceLegacy({
        accountId,
        ...binding,
        keyring: noKeyring,
        cloud: {} as CloudE2eePort,
        onUnavailable: () => {},
      })
    ).rejects.toThrow('e2ee_device_revoked');
    await expect(fs.stat(history)).rejects.toMatchObject({ code: 'ENOENT' });
    const next = await prepareCliE2eeMachineLegacy({
      accountId,
      ...binding,
      machineId: 'synthetic-machine',
      ...fixture.approverPins,
      membershipId: 'ef'.repeat(16),
      pairingSessionId: 'ef'.repeat(16),
      keyring: noKeyring,
    });
    if ('superseded' in next) throw new Error('unexpected supersession');
    expect(materialTransport(next)).not.toBe(key);
    expect(
      await fs.readFile(
        join(root, 'custody', `${binding.genesisHash}-${key}.machine-revoked.device`)
      )
    ).toBeInstanceOf(Buffer);
  } finally {
    await host?.close().catch(() => undefined);
    erase.mockRestore();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('discovers device revocation from the bounded authority check without a caller refresh', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-authority-check-'));
  vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
  const { CloudE2eeDeviceRevoked } = await import('../src/lib/cloud-e2ee-errors');
  const accountId = 'authority-check-account';
  const root = join(
    getLodyDataDir(),
    'e2ee',
    createHash('sha256').update(accountId).digest('hex'),
    'workspace'
  );
  let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
  const intervals: Array<() => void> = [];
  const realSetInterval = globalThis.setInterval;
  const intervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
    callback: Parameters<typeof setInterval>[0],
    delay?: number,
    ...args: never[]
  ) => {
    if (delay === 5 * 60_000) {
      intervals.push(() => {
        if (typeof callback === 'function') callback(...args);
      });
      return 0 as unknown as ReturnType<typeof setInterval>;
    }
    return realSetInterval(callback, delay, ...args);
  }) as typeof setInterval);
  try {
    const fixture = await execute(setup(directory, 2, join(root, 'custody')));
    const binding = {
      workspaceId: 'workspace',
      genesisHash: hex(fixture.genesis.toBytes()),
      genesisRecordHex: hex(fixture.genesisRecord),
    };
    await retainCliE2eeWorkspaceBinding(accountId, binding);
    const key = await execute(
      Effect.gen(function* () {
        const custody = yield* makeCliE2eeCustody({
          directory: join(root, 'custody'),
          keyring: noKeyring,
        });
        return hex((yield* custody.openDevice(fixture.genesis)).publicKey.toBytes());
      })
    );
    await fs.writeFile(
      join(root, 'activation.json'),
      JSON.stringify({ genesisHash: binding.genesisHash, signingPublicKey: key })
    );
    const removed: string[] = [];
    const removedSignal = Promise.withResolvers<void>();
    host = await openCliE2eeWorkspaceLegacy({
      accountId,
      ...binding,
      keyring: noKeyring,
      onUnavailable: () => {},
      onRemoved: async (reason) => {
        removed.push(String(reason));
        removedSignal.resolve();
      },
      cloud: {
        getHistory: async () => page(fixture.records),
        getContentToken: async () => {
          throw new CloudE2eeDeviceRevoked();
        },
        mailboxCall: async (method: string) => {
          if (method === 'fetch') return { items: [], next: null };
          throw new Error('unavailable');
        },
      } as unknown as CloudE2eePort,
    });
    await host.refresh();
    expect(intervals).toHaveLength(1);
    intervals[0]!();
    await removedSignal.promise;
    await host.removalCleanup();
    expect(removed).toEqual(['device-revoked']);
    expect(JSON.parse(await fs.readFile(join(root, 'revoked-device.json'), 'utf8'))).toEqual({
      genesisHash: binding.genesisHash,
      signingPublicKey: key,
    });
  } finally {
    await host?.close().catch(() => undefined);
    intervalSpy.mockRestore();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('stops appending a feature request once an unsupported capability declaration halts the host', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-feature-halt-'));
  vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
  vi.stubEnv('LODY_LORO_STREAMS_WS_ENABLED', '0');
  const accountId = 'feature-halt-account';
  const root = join(
    getLodyDataDir(),
    'e2ee',
    createHash('sha256').update(accountId).digest('hex'),
    'workspace'
  );
  let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
  try {
    const { fixture, declaration } = await execute(
      Effect.gen(function* () {
        const fixture = yield* setup(directory, 2, join(root, 'custody'));
        const body = [
          hashRecordBytes(fixture.records.at(-1)!).toBytes(),
          fixture.owner.deviceId,
          [9, [3]],
        ];
        const signature = yield* fixture.owner.ledgerSigner.signControl(
          new TextEncoder().encode('lody-e2ee/sig/v2\0'),
          Result.getOrThrow(encodeCbor(body))
        );
        return { fixture, declaration: Result.getOrThrow(encodeCbor([body, signature])) };
      })
    );
    const binding = {
      workspaceId: 'workspace',
      genesisHash: hex(fixture.genesis.toBytes()),
      genesisRecordHex: hex(fixture.genesisRecord),
    };
    await retainCliE2eeWorkspaceBinding(accountId, binding);
    const key = await execute(
      Effect.gen(function* () {
        const custody = yield* makeCliE2eeCustody({
          directory: join(root, 'custody'),
          keyring: noKeyring,
        });
        return hex((yield* custody.openDevice(fixture.genesis)).publicKey.toBytes());
      })
    );
    await fs.writeFile(
      join(root, 'activation.json'),
      JSON.stringify({ genesisHash: binding.genesisHash, signingPublicKey: key })
    );
    let halted = false;
    let reportHex: string | undefined;
    const appended: Array<{ stream: string; id: string; frame: string }> = [];
    streamsGateway.client = {
      ensureJsonStream: async () => {},
      appendJson: async (stream, value) => {
        appended.push({ stream, ...(value as { id: string; frame: string }) });
        if (appended.length === 1) {
          halted = true;
          await host!.refresh().catch(() => undefined);
        }
        return String(appended.length);
      },
      readJsonLive: (_stream, _state, _onBatch, options) =>
        new Promise<void>((resolve) => {
          if (options?.signal?.aborted) resolve();
          else options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        }),
    };
    host = await openCliE2eeWorkspaceLegacy({
      accountId,
      ...binding,
      keyring: noKeyring,
      onUnavailable: () => {},
      cloud: {
        createContentTokenProvider: () =>
          Effect.gen(function* () {
            const ports = makeLoroStreamsTokenWebPorts({
              credential: Effect.succeed('synthetic-credential'),
              fetchImpl: async () =>
                Response.json({
                  token: 'synthetic-token',
                  expiresIn: 900,
                  expiresAt: 1_000_000,
                  gatewayBaseUrl: 'https://synthetic.invalid',
                }),
            });
            const provider = yield* makeLoroStreamsTokenProvider({
              endpoint: 'https://synthetic.invalid',
              workspaceId: 'workspace',
            }).pipe(
              Effect.provideService(LoroStreamsTokenPorts, {
                ...ports,
                now: Effect.succeed(100_000),
              })
            );
            return { ...provider, getBucketId: () => 'synthetic-bucket' };
          }),
        getHistory: async () => page(halted ? [...fixture.records, declaration] : fixture.records),
        getContentToken: async () => {
          throw new Error('unavailable');
        },
        mailboxCall: async (
          method: keyof E2eeMailboxRequests,
          input: E2eeMailboxRequests[keyof E2eeMailboxRequests]
        ) => {
          if (method === 'fetch')
            return {
              items: [{ sender: fixture.senderDeviceId, frameHex: hex(fixture.frame) }],
              next: null,
            };
          if (method === 'status')
            return {
              ...(input as E2eeMailboxRequests['status']).slot,
              revision: 0,
              status: reportHex ? 'InstallationReported' : 'EnvelopeStored',
            };
          if (method === 'report') {
            reportHex = (input as E2eeMailboxRequests['report']).reportHex;
            return null;
          }
          throw new Error('unexpected_mailbox_operation');
        },
      } as unknown as CloudE2eePort,
    });
    await host.refresh();
    expect(await host.status()).toMatchObject({ hasCurrentKey: true, upgradeRequired: null });
    const response = await host.requestFeature({
      workspaceId: 'workspace',
      machineId: 'machine',
      method: 'machine/ping',
      params: { requestId: 'p'.repeat(300 * 1024) },
      timeoutMs: 5_000,
    });
    expect(response).toBeNull();
    expect((await host.status()).upgradeRequired).toBe(fixture.records.length);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.stream).toBe(e2eeRpcRequestStream('workspace', 'machine'));
  } finally {
    streamsGateway.client = undefined;
    await host?.close().catch(() => undefined);
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps the J07 owner-retired member fence when the verified ledger cannot advance', () => {
  const deviceKey = 'cd'.repeat(32);
  const authority = {
    membershipId: 'ef'.repeat(16),
    ownerMembershipId: 'ef'.repeat(16),
    devicePresent: true,
    memberPresent: true,
    length: 11,
    generation: 0,
  };
  const observed = createDaemonLossRegistry(true);
  const receipt = observed.register(
    { workspaceId: 'workspace', machineId: 'machine', accountId: 'account', deviceKey },
    () => ({
      intakeClosed: true,
      pending: {
        processorActive: 0,
        processorQueued: 0,
        watcherChecks: 0,
        executionTurns: 0,
        executionBookkeeping: 0,
      },
    }),
    () => authority
  );
  receipt!.loss('e2ee_member_removed');
  receipt!.retired();
  expect(observed.inspect('workspace', deviceKey)).toMatchObject({
    code: 'e2ee_member_removed',
    fence: 'owner-retired',
    drained: true,
    retired: true,
    authorityLength: 11,
    authorityGeneration: 0,
  });
});

it('retries a transient history refresh without waiting for the periodic check', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-history-retry-'));
  vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
  const accountId = 'history-retry-account';
  const root = join(
    getLodyDataDir(),
    'e2ee',
    createHash('sha256').update(accountId).digest('hex'),
    'workspace'
  );
  let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
  try {
    const fixture = await execute(setup(directory, 2, join(root, 'custody')));
    const binding = {
      workspaceId: 'workspace',
      genesisHash: hex(fixture.genesis.toBytes()),
      genesisRecordHex: hex(fixture.genesisRecord),
    };
    await retainCliE2eeWorkspaceBinding(accountId, binding);
    const key = await execute(
      Effect.gen(function* () {
        const custody = yield* makeCliE2eeCustody({
          directory: join(root, 'custody'),
          keyring: noKeyring,
        });
        return hex((yield* custody.openDevice(fixture.genesis)).publicKey.toBytes());
      })
    );
    await fs.writeFile(
      join(root, 'activation.json'),
      JSON.stringify({ genesisHash: binding.genesisHash, signingPublicKey: key })
    );
    let historyCalls = 0;
    let failNext = false;
    let retryAt = 0;
    const retried = Promise.withResolvers<void>();
    host = await openCliE2eeWorkspaceLegacy({
      accountId,
      ...binding,
      keyring: noKeyring,
      onUnavailable: () => {},
      cloud: {
        getHistory: async () => {
          historyCalls++;
          if (retryAt !== 0 && historyCalls === retryAt) retried.resolve();
          if (failNext) {
            failNext = false;
            throw new Error('temporary_network_failure');
          }
          return page(fixture.records);
        },
        getContentToken: async () => ({
          token: 'synthetic-token',
          bucketId: 'synthetic-bucket',
          gatewayBaseUrl: 'https://synthetic.invalid',
          expiresIn: 60,
          expiresAt: 1_000_000,
        }),
        mailboxCall: async (method: string) => {
          if (method === 'fetch') return { items: [], next: null };
          throw new Error('unavailable');
        },
      } as unknown as CloudE2eePort,
    });
    await host.refresh();
    const callsAfterOpen = historyCalls;
    retryAt = callsAfterOpen + 2;
    const retryCallbacks: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: Parameters<typeof setTimeout>[0],
      delay?: number,
      ...args: never[]
    ) => {
      if (delay === 1_000) {
        retryCallbacks.push(() => {
          if (typeof callback === 'function') callback(...args);
        });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(callback, delay, ...args);
    }) as typeof setTimeout);
    try {
      failNext = true;
      await host.refresh();
      expect(historyCalls).toBe(callsAfterOpen + 1);
      expect(retryCallbacks).toHaveLength(1);
      retryCallbacks[0]!();
      await retried.promise;
      expect(historyCalls).toBe(callsAfterOpen + 2);
      expect((await host.status()).length).toBe(fixture.records.length);
    } finally {
      timeoutSpy.mockRestore();
    }
  } finally {
    await host?.close().catch(() => undefined);
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('fences a credential-confirmed revoked device when the verified ledger cannot advance', () => {
  const deviceKey = 'ab'.repeat(32);
  const authority = {
    membershipId: 'cd'.repeat(16),
    ownerMembershipId: 'cd'.repeat(16),
    devicePresent: true,
    memberPresent: true,
    length: 14,
    generation: 0,
  };
  const observed = createDaemonLossRegistry(true);
  const receipt = observed.register(
    { workspaceId: 'workspace', machineId: 'machine', accountId: 'account', deviceKey },
    () => ({
      intakeClosed: true,
      pending: {
        processorActive: 0,
        processorQueued: 0,
        watcherChecks: 0,
        executionTurns: 0,
        executionBookkeeping: 0,
      },
    }),
    () => authority
  );
  expect(receipt).toBeDefined();
  expect(observed.inspect('workspace', deviceKey)).toMatchObject({
    code: null,
    fence: null,
    drained: false,
    authorityLength: 14,
    authorityGeneration: 0,
  });
  receipt!.loss('e2ee_device_revoked');
  receipt!.retired();
  expect(observed.inspect('workspace', deviceKey)).toMatchObject({
    code: 'e2ee_device_revoked',
    fence: 'owner-retired',
    drained: true,
    retired: true,
    authorityLength: 14,
    authorityGeneration: 0,
  });
  expect(observed.inspect('workspace', 'ef'.repeat(32))).toMatchObject({
    code: null,
    fence: null,
    drained: false,
  });
});

it.each(['history', 'renewal', 'account-race', 'close-race', 'receipt-error'] as const)(
  'member removal drains the machine owner before erasing managed data and requires a fresh member (%s)',
  async (source) => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-member-removal-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    const accountId = 'removed-account';
    const root = join(
      getLodyDataDir(),
      'e2ee',
      createHash('sha256').update(accountId).digest('hex'),
      'workspace'
    );
    let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
    let store: CliSqliteRepoStore | undefined;
    let replacementStore: CliSqliteRepoStore | undefined;
    let replacementHost: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
    const historyEntered = Promise.withResolvers<void>();
    const historyReleased = Promise.withResolvers<void>();
    let holdHistory = false;
    let restoreMarkerWrite: (() => void) | undefined;
    const markerFailure = new Error('synthetic removal marker disk error');
    const ownerEntered = Promise.withResolvers<void>();
    const tokenScope = await Effect.runPromise(TokenScope.make());
    const ownerReleased = Promise.withResolvers<void>();
    try {
      const fixture = await execute(setup(directory, 2, join(root, 'custody')));
      const binding = {
        workspaceId: 'workspace',
        genesisHash: hex(fixture.genesis.toBytes()),
        genesisRecordHex: hex(fixture.genesisRecord),
      };
      await retainCliE2eeWorkspaceBinding(accountId, binding);
      const key = await execute(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(root, 'custody'),
            keyring: noKeyring,
          });
          return hex((yield* custody.openDevice(fixture.genesis)).publicKey.toBytes());
        })
      );
      await fs.writeFile(
        join(root, 'activation.json'),
        JSON.stringify({ genesisHash: binding.genesisHash, signingPublicKey: key })
      );
      const project = join(directory, 'user-project');
      await fs.mkdir(project);
      await fs.writeFile(join(project, 'keep.txt'), 'user source');
      let denied = false;
      let rejection = 'e2ee_device_revoked';
      let tokenRemoved = false;
      const cloud = {
        createContentTokenProvider: () =>
          Effect.gen(function* () {
            const ports = makeLoroStreamsTokenWebPorts({
              credential: Effect.succeed('synthetic-credential'),
              fetchImpl: async () => {
                if (tokenRemoved) throw new CloudE2eeMemberRemoved();
                return Response.json({
                  token: 'synthetic-token',
                  expiresIn: 900,
                  expiresAt: 1_000_000,
                  gatewayBaseUrl: 'https://synthetic.invalid',
                });
              },
            });
            const provider = yield* makeLoroStreamsTokenProvider({
              endpoint: 'https://synthetic.invalid',
              workspaceId: 'workspace',
            }).pipe(
              Effect.provideService(LoroStreamsTokenPorts, {
                ...ports,
                now: Effect.succeed(100_000),
              })
            );
            return { ...provider, getBucketId: () => 'synthetic-bucket' };
          }),
        getHistory: async () => {
          if (denied) {
            if (holdHistory) {
              historyEntered.resolve();
              await historyReleased.promise;
            }
            throw new Error('unauthorized');
          }
          return page(fixture.records);
        },
        getContentToken: async () => {
          if (rejection === 'e2ee_member_removed') throw new CloudE2eeMemberRemoved();
          throw new Error(rejection);
        },
        mailboxCall: async (method: string) => {
          if (method === 'fetch') return { items: [], next: null };
          throw new Error('unavailable');
        },
      } as unknown as CloudE2eePort;
      const options = {
        accountId,
        ...binding,
        cloud,
        keyring: noKeyring,
        onUnavailable: () => {},
        onRemoved: async () => {
          await store?.sqliteStore.close();
          ownerEntered.resolve();
          if (source !== 'receipt-error') await ownerReleased.promise;
        },
      };
      host = await openCliE2eeWorkspaceLegacy(options);
      await host.refresh();
      store = await createCliSqliteRepoStore(
        'workspace' as never,
        undefined,
        host.repositoryDirectory
      );
      const roost = join(host.repositoryDirectory, 'roost');
      await fs.mkdir(roost, { recursive: true });
      await fs.writeFile(join(roost, 'history.sqlite3.identity.sqlite3'), 'synthetic identity');
      const repo = store.baseDir;
      const originalDoc = new LoroDoc();
      originalDoc.getText('text').insert(0, 'synthetic local content');
      originalDoc.commit();
      await store.storageAdapter.save({
        type: 'doc-snapshot',
        docId: 'original',
        snapshot: originalDoc.export({ mode: 'snapshot' }),
      });
      denied = true;
      await host.refresh();
      expect((await store.storageAdapter.loadDoc('original'))?.getText('text').toString()).toBe(
        'synthetic local content'
      );
      expect(await host.status()).toMatchObject({ devicePublicKey: key });
      rejection = 'e2ee_member_removed';
      if (source === 'receipt-error') {
        const realOpen = vi.mocked(fs.open).getMockImplementation();
        if (!realOpen) throw new Error('missing real filesystem fixture');
        vi.mocked(fs.open).mockImplementation((...args) => {
          if (
            typeof args[0] === 'string' &&
            args[0].includes('/removed-') &&
            args[0].endsWith('.pending')
          )
            return Promise.reject(markerFailure);
          return realOpen(...args);
        });
        restoreMarkerWrite = () => {
          vi.mocked(fs.open).mockImplementation(realOpen);
        };
        await host.refresh();
        await ownerEntered.promise;
        await expect(host.removalCleanup()).rejects.toBe(markerFailure);
        await Effect.runPromise(Effect.scoped(leaseE2eeIdentity(root, true)));
        await expect(host.close()).rejects.toBe(markerFailure);
        expect((await fs.stat(store.dbPath)).isFile()).toBe(true);
        return;
      }

      if (source === 'close-race') {
        holdHistory = true;
        const refreshing = host.refresh();
        await historyEntered.promise;
        const closing = host.close();
        historyReleased.resolve();
        await refreshing;
        await closing;
        expect(JSON.parse(await fs.readFile(join(root, 'removed.json'), 'utf8'))).toMatchObject({
          signingPublicKey: key,
        });
      } else if (source === 'history' || source === 'account-race') await host.refresh();
      else if (source === 'renewal') {
        denied = false;
        const provider = await Effect.runPromise(
          host.tokens.createTokenProvider().pipe(TokenScope.provide(tokenScope))
        );
        expect(await Effect.runPromise(provider.getToken())).toBe('synthetic-token');
        tokenRemoved = true;
        await Effect.runPromise(provider.invalidate('unauthorized'));
        expect(Result.isFailure(await Effect.runPromise(Effect.result(provider.getToken())))).toBe(
          true
        );
      } else {
        denied = false;
        host.content.snapshotUpload?.onSnapshotRecovery?.(
          'https://synthetic.invalid/stream/synthetic-document',
          true
        );
        await ownerEntered.promise;
      }
      await expect(host.status()).rejects.toThrow('e2ee_member_removed');
      await ownerEntered.promise;
      await Effect.runPromise(TokenScope.close(tokenScope, TokenExit.void));
      expect((await fs.stat(join(repo, 'repo.sqlite3'))).isFile()).toBe(true);
      if (source === 'account-race') {
        await host.close();
        const nextAccount = 'replacement-account';
        const nextRoot = join(
          getLodyDataDir(),
          'e2ee',
          createHash('sha256').update(nextAccount).digest('hex'),
          'workspace'
        );
        const nextFixture = await execute(
          setup(join(directory, 'replacement'), 2, join(nextRoot, 'custody'))
        );
        const nextBinding = {
          workspaceId: 'workspace',
          genesisHash: hex(nextFixture.genesis.toBytes()),
          genesisRecordHex: hex(nextFixture.genesisRecord),
        };
        await retainCliE2eeWorkspaceBinding(nextAccount, nextBinding);
        const nextKey = await execute(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({
              directory: join(nextRoot, 'custody'),
              keyring: noKeyring,
            });
            return hex((yield* custody.openDevice(nextFixture.genesis)).publicKey.toBytes());
          })
        );
        await fs.writeFile(
          join(nextRoot, 'activation.json'),
          JSON.stringify({ genesisHash: nextBinding.genesisHash, signingPublicKey: nextKey })
        );
        replacementHost = await openCliE2eeWorkspaceLegacy({
          ...options,
          accountId: nextAccount,
          ...nextBinding,
          onRemoved: undefined,
          cloud: { ...cloud, getHistory: async () => page(nextFixture.records) },
        });
        await replacementHost.refresh();
        replacementStore = await createCliSqliteRepoStore(
          'workspace' as never,
          undefined,
          replacementHost.repositoryDirectory
        );
        const doc = new LoroDoc();
        doc.getText('text').insert(0, 'replacement account unsynced content');
        doc.commit();
        await replacementStore.storageAdapter.save({
          type: 'doc-snapshot',
          docId: 'replacement',
          snapshot: doc.export({ mode: 'snapshot' }),
        });
      }
      ownerReleased.resolve();
      await host.removalCleanup();
      if (replacementStore) {
        expect((await fs.stat(replacementStore.dbPath)).isFile()).toBe(true);
        expect(
          (await replacementStore.storageAdapter.loadDoc('replacement'))?.getText('text').toString()
        ).toBe('replacement account unsynced content');
      }

      await expect(fs.stat(roost)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.readFile(join(repo, 'repo.sqlite3'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(
        fs.readFile(join(root, 'custody', binding.genesisHash + '.machine.device'))
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(join(project, 'keep.txt'), 'utf8')).toBe('user source');
      await expect(openCliE2eeWorkspaceLegacy(options)).rejects.toThrow('e2ee_member_removed');
      const tombstone = JSON.parse(await fs.readFile(join(root, 'removed.json'), 'utf8')) as {
        membershipId: string;
      };
      await expect(
        prepareCliE2eeMachineLegacy({
          ...options,
          machineId: 'synthetic-machine',
          ...fixture.approverPins,
          membershipId: tombstone.membershipId,
          pairingSessionId: 'fe'.repeat(16),
        })
      ).rejects.toThrow('e2ee_member_removed');
      const next = await prepareCliE2eeMachineLegacy({
        ...options,
        machineId: 'synthetic-machine',
        ...fixture.approverPins,
        membershipId: 'ef'.repeat(16),
        pairingSessionId: 'ef'.repeat(16),
      });
      expect(next).not.toHaveProperty('superseded');
      expect('signingPublicKey' in next && materialTransport(next)).not.toBe(key);
    } finally {
      restoreMarkerWrite?.();
      historyReleased.resolve();
      ownerReleased.resolve();
      await replacementStore?.sqliteStore.close();
      await replacementHost?.close();
      await store?.sqliteStore.close();
      await host?.removalCleanup().catch(() => undefined);
      await Effect.runPromise(TokenScope.close(tokenScope, TokenExit.void));
      await host?.close().catch((cause: unknown) => {
        if (source !== 'receipt-error') throw cause;
      });
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

async function createRemovedMemberFixture(directory: string, accountId: string) {
  const root = join(
    getLodyDataDir(),
    'e2ee',
    createHash('sha256').update(accountId).digest('hex'),
    'workspace'
  );
  const fixture = await execute(setup(directory, 2, join(root, 'custody')));
  const binding = {
    workspaceId: 'workspace',
    genesisHash: hex(fixture.genesis.toBytes()),
    genesisRecordHex: hex(fixture.genesisRecord),
  };
  await retainCliE2eeWorkspaceBinding(accountId, binding);
  const { machinePublicKey, revokedRecord } = await execute(
    Effect.gen(function* () {
      const custody = yield* makeCliE2eeCustody({
        directory: join(root, 'custody'),
        keyring: noKeyring,
      });
      const device = yield* custody.openDevice(fixture.genesis);
      const ownerCustody = yield* makeNodeE2eeCustody({
        directory: join(directory, 'owner'),
        wrapper,
      });
      const ownerDevice = yield* ownerCustody.openDevice(fixture.genesis);
      const record = yield* signLedgerRecord(
        Result.getOrThrow(
          prepareLedgerCommand(fixture.current, ownerDevice.publicKey, {
            _tag: 'RevokeDevice',
            target: device.publicKey,
          })
        ),
        ownerDevice
      );
      return { machinePublicKey: hex(device.publicKey.toBytes()), revokedRecord: record };
    })
  );
  await fs.writeFile(
    join(root, 'activation.json'),
    JSON.stringify({ genesisHash: binding.genesisHash, signingPublicKey: machinePublicKey })
  );
  return { root, fixture, binding, machinePublicKey, revokedRecord };
}

it('erases custody and roost on member removal when ledger already refreshed to membershipId=null', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-member-removed-null-id-'));
  vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
  let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
  try {
    const accountId = 'removed-after-refresh-account';
    const { root, fixture, binding, machinePublicKey, revokedRecord } =
      await createRemovedMemberFixture(directory, accountId);
    let historyRecords = fixture.records;
    let removed = false;
    const cloud = {
      getHistory: async () => {
        if (removed) throw new Error('unauthorized');
        return page(historyRecords);
      },
      getContentToken: async () => {
        if (removed) throw new CloudE2eeMemberRemoved();
        return {
          token: 'synthetic-token',
          expiresIn: 900,
          expiresAt: Date.now() + 900_000,
          gatewayBaseUrl: 'https://synthetic.invalid',
          bucketId: 'synthetic-bucket',
        };
      },
      mailboxCall: async (method: string) => {
        if (method === 'fetch') return { items: [], next: null };
        throw new Error('unavailable');
      },
    } as unknown as CloudE2eePort;
    host = await openCliE2eeWorkspaceLegacy({
      accountId,
      ...binding,
      cloud,
      keyring: noKeyring,
      onUnavailable: () => {},
    });
    await host.refresh();
    const expectedMembershipId = hex(fixture.membershipId.toBytes());
    expect(await host.status()).toMatchObject({ membershipId: expectedMembershipId });

    const roost = join(host.repositoryDirectory, 'roost');
    await fs.mkdir(roost, { recursive: true });
    await fs.writeFile(join(roost, 'history.sqlite3'), 'synthetic-ciphertext');

    historyRecords = [...fixture.records, revokedRecord];
    await host.refresh();
    expect((await host.status()).membershipId).toBeNull();

    removed = true;
    await host.refresh();
    await host.removalCleanup();

    expect(JSON.parse(await fs.readFile(join(root, 'removed.json'), 'utf8'))).toEqual({
      genesisHash: binding.genesisHash,
      signingPublicKey: machinePublicKey,
      membershipId: expectedMembershipId,
    });
    await expect(fs.stat(roost)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(join(root, 'custody'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await host?.removalCleanup().catch(() => undefined);
    await host?.close().catch(() => undefined);
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('erases roost and custody on cold-start corrupt journal, fails closed on busy mutex, and replays removal on remote bootstrap', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-cold-removed-corrupt-journal-'));
  vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
  const { loadCliE2eeMachineBootstrapLegacy } = await import('../src/lib/e2ee/workspace-legacy');
  const { acquirePairingMutex } = await import('../src/lib/e2ee/pairing-journal');
  let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
  try {
    const accountId = 'cold-removed-account';
    const { root, fixture, binding, machinePublicKey, revokedRecord } =
      await createRemovedMemberFixture(directory, accountId);
    let removed = false;
    const cloud = {
      getHistory: async () => {
        if (removed) throw new Error('unauthorized');
        return page([...fixture.records, revokedRecord]);
      },
      getContentToken: async () => {
        if (removed) throw new CloudE2eeMemberRemoved();
        return {
          token: 'synthetic-token',
          expiresIn: 900,
          expiresAt: Date.now() + 900_000,
          gatewayBaseUrl: 'https://synthetic.invalid',
          bucketId: 'synthetic-bucket',
        };
      },
      mailboxCall: async (method: string) => {
        if (method === 'fetch') return { items: [], next: null };
        throw new Error('unavailable');
      },
    } as unknown as CloudE2eePort;
    const options = {
      accountId,
      ...binding,
      cloud,
      keyring: noKeyring,
      onUnavailable: () => {},
    };
    host = await openCliE2eeWorkspaceLegacy(options);
    await host.refresh();
    await host.close();

    await fs.writeFile(join(root, 'pairings.sqlite'), 'corrupt-sqlite-bytes', { mode: 0o600 });

    host = await openCliE2eeWorkspaceLegacy(options);
    expect((await host.status()).membershipId).toBeNull();
    const roost = join(host.repositoryDirectory, 'roost');
    await fs.mkdir(roost, { recursive: true });
    await fs.writeFile(join(roost, 'history.sqlite3'), 'synthetic-roost');

    removed = true;
    await host.refresh();
    await host.removalCleanup();

    expect(JSON.parse(await fs.readFile(join(root, 'removed.json'), 'utf8'))).toEqual({
      genesisHash: binding.genesisHash,
      signingPublicKey: machinePublicKey,
      membershipId: null,
    });
    await expect(fs.stat(roost)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(join(root, 'custody'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(join(root, 'activation.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(join(root, 'pairings.sqlite'))).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.mkdir(roost, { recursive: true });
    await fs.writeFile(join(roost, 'leftover.sqlite3'), 'interrupted-roost');
    await execute(
      Effect.gen(function* () {
        yield* acquirePairingMutex(root);
        yield* Effect.promise(() =>
          expect(
            loadCliE2eeMachineBootstrapLegacy(`${accountId}/workspace`, 'machine', noKeyring)
          ).rejects.toMatchObject({ code: 'busy' })
        );
      })
    );
    await expect(
      loadCliE2eeMachineBootstrapLegacy(`${accountId}/workspace`, 'machine', noKeyring)
    ).rejects.toThrow('e2ee_member_removed');
    await expect(fs.stat(roost)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await host?.removalCleanup().catch(() => undefined);
    await host?.close().catch(() => undefined);
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

describe('remote machine command', () => {
  it('keeps waiting after admission until the approving desktop delivers the current key', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'remote-machine-key-wait-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    const legacy = await import('../src/lib/e2ee/workspace-legacy');
    const { pairRemoteMachineLegacy } = await import('../src/lib/e2ee/remote-pairing');
    let keyDelivered = false;
    const activation = vi
      .spyOn(legacy, 'activateCliE2eeWorkspaceLegacy')
      .mockImplementation(async () => {
        if (!keyDelivered) throw new Error('e2ee_waiting_for_key');
      });
    const retained = vi
      .spyOn(legacy, 'retainCliE2eeMachineBootstrapLegacy')
      .mockResolvedValue(undefined as never);
    try {
      const { offer, encoded } = await admittedBeforeKey(directory);
      const statuses: string[] = [];
      let polls = 0;
      const result = await pairRemoteMachineLegacy({
        encodedOffer: encoded,
        machineId: 'machine',
        cloud: {} as CloudE2eePort,
        signal: new AbortController().signal,
        keyring: noKeyring,
        claim: async (body) => {
          const { material } = JSON.parse(body);
          return {
            pairingSessionId: offer.pairingSessionId,
            status: polls === 0 ? 'claimed' : 'admitted',
            expiresAt: offer.expiresAt,
            material,
            location: null,
          };
        },
        show: (value) => statuses.push(value.status),
        wait: async () => {
          polls += 1;
          if (statuses.filter((status) => status === 'waiting-for-key').length === 2)
            keyDelivered = true;
        },
        now: () => 0,
      });

      expect(result).toMatchObject({ workspaceId: 'workspace', machineId: 'machine', ready: true });
      expect(statuses).toContain('waiting-for-key');
    } finally {
      activation.mockRestore();
      retained.mockRestore();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('retries transient claim 5xx/network errors with bounded backoff and never re-calls claim after admission', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'remote-machine-claim-retry-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    const legacy = await import('../src/lib/e2ee/workspace-legacy');
    const { pairRemoteMachineLegacy } = await import('../src/lib/e2ee/remote-pairing');
    let activationCalls = 0;
    const activation = vi
      .spyOn(legacy, 'activateCliE2eeWorkspaceLegacy')
      .mockImplementation(async () => {
        activationCalls += 1;
        if (activationCalls < 3) throw new Error('e2ee_waiting_for_key');
      });
    const retained = vi
      .spyOn(legacy, 'retainCliE2eeMachineBootstrapLegacy')
      .mockResolvedValue(undefined as never);
    try {
      const { offer, encoded } = await admittedBeforeKey(directory);
      const delays: number[] = [];
      let clock = 0;
      let claimCalls = 0;
      const result = await pairRemoteMachineLegacy({
        encodedOffer: encoded,
        machineId: 'machine',
        cloud: {} as CloudE2eePort,
        signal: new AbortController().signal,
        keyring: noKeyring,
        claim: async (body) => {
          claimCalls += 1;
          if (claimCalls === 1)
            throw Object.assign(new Error('e2ee_pairing_unavailable_retry_same_command'), {
              status: 503,
            });
          if (claimCalls === 2) throw new TypeError('fetch failed');
          if (claimCalls === 3) {
            return {
              pairingSessionId: offer.pairingSessionId,
              status: 'admitted',
              expiresAt: offer.expiresAt,
              material: JSON.parse(body).material,
              location: null,
            };
          }
          return {
            pairingSessionId: offer.pairingSessionId,
            status: 'expired',
            expiresAt: offer.expiresAt,
            material: JSON.parse(body).material,
            location: null,
          };
        },
        show: () => {},
        wait: async (_signal, delayMs) => {
          delays.push(delayMs);
          clock += delayMs;
        },
        now: () => clock,
      });

      expect(result).toMatchObject({ workspaceId: 'workspace', machineId: 'machine', ready: true });
      expect(claimCalls).toBe(3);
      expect(activationCalls).toBe(3);
      expect(delays.slice(0, 2)).toEqual([1500, 3000]);
    } finally {
      activation.mockRestore();
      retained.mockRestore();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('stops retrying transient claim failures once the bounded retry budget is exhausted', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'remote-machine-claim-budget-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    const { pairRemoteMachineLegacy } = await import('../src/lib/e2ee/remote-pairing');
    try {
      const { encoded } = await admittedBeforeKey(directory);
      let clock = 0;
      let claimCalls = 0;
      await expect(
        pairRemoteMachineLegacy({
          encodedOffer: encoded,
          machineId: 'machine',
          cloud: {} as CloudE2eePort,
          signal: new AbortController().signal,
          keyring: noKeyring,
          claim: async () => {
            claimCalls += 1;
            throw Object.assign(new Error('e2ee_pairing_unavailable_retry_same_command'), {
              status: 503,
            });
          },
          show: () => {},
          wait: async (_signal, delayMs) => {
            clock += delayMs;
          },
          now: () => clock,
        })
      ).rejects.toThrow('e2ee_pairing_unavailable_retry_same_command');
      expect(claimCalls).toBeGreaterThan(1);
      expect(claimCalls).toBeLessThanOrEqual(8);

      let permanentCalls = 0;
      await expect(
        pairRemoteMachineLegacy({
          encodedOffer: encoded,
          machineId: 'machine',
          cloud: {} as CloudE2eePort,
          signal: new AbortController().signal,
          keyring: noKeyring,
          claim: async () => {
            permanentCalls += 1;
            throw Object.assign(new Error('http_401'), { status: 401 });
          },
          show: () => {},
          wait: async () => {
            throw new Error('must not retry permanent 4xx');
          },
          now: () => 0,
        })
      ).rejects.toThrow('http_401');
      expect(permanentCalls).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('propagates activation abort to underlying cloud-cli-port requests and blocks activation.json after deadline', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'remote-machine-activate-signal-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    vi.stubEnv('LODY_PLATFORM', 'cloud');
    vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
    const { createCloudE2eePort } = await import('../src/lib/cloud-cli-port');
    const originalFetch = globalThis.fetch;
    try {
      const { offer } = await admittedBeforeKey(directory);
      const root = join(
        getLodyDataDir(),
        'e2ee',
        createHash('sha256').update(offer.accountId).digest('hex'),
        offer.workspaceId
      );
      const prepared = await prepareCliE2eeMachineLegacy({
        ...offer,
        machineId: 'machine',
        keyring: noKeyring,
      });
      if ('superseded' in prepared) throw new Error('unexpected superseded');

      const fetchStarted = Promise.withResolvers<void>();
      let observedSignal: AbortSignal | undefined;
      globalThis.fetch = (async (_url, init) => {
        observedSignal = init?.signal ?? undefined;
        fetchStarted.resolve();
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(observedSignal?.reason ?? new Error('aborted'));
          if (observedSignal?.aborted) onAbort();
          else observedSignal?.addEventListener('abort', onAbort, { once: true });
        });
      }) as typeof fetch;

      const controller = new AbortController();
      const cloud = createCloudE2eePort({
        authBaseUrl: offer.deploymentUrl,
        logger: getLogger('test'),
      });
      const activationPromise = activateCliE2eeWorkspaceLegacy({
        accountId: offer.accountId,
        workspaceId: offer.workspaceId,
        genesisHash: offer.genesisHash,
        pairingSessionId: offer.pairingSessionId,
        approverDeviceId: offer.approverDeviceId,
        expectedDeviceId: prepared.deviceId,
        cloud,
        onUnavailable: () => undefined,
        keyring: noKeyring,
        signal: controller.signal,
        timeoutMs: 60_000,
      });

      await fetchStarted.promise;
      expect(observedSignal).toBeDefined();
      expect(observedSignal?.aborted).toBe(false);
      controller.abort(new Error('ctrl_c'));
      await expect(activationPromise).rejects.toThrow('ctrl_c');
      expect(observedSignal?.aborted).toBe(true);
      await expect(fs.stat(join(root, 'activation.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      let clock = 1_000;
      await expect(
        activateCliE2eeWorkspaceLegacy({
          accountId: offer.accountId,
          workspaceId: offer.workspaceId,
          genesisHash: offer.genesisHash,
          pairingSessionId: offer.pairingSessionId,
          approverDeviceId: offer.approverDeviceId,
          expectedDeviceId: prepared.deviceId,
          cloud,
          onUnavailable: () => undefined,
          keyring: noKeyring,
          timeoutMs: 0,
          now: () => clock,
        })
      ).rejects.toThrow('e2ee_waiting_for_key');
      await expect(fs.stat(join(root, 'activation.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('stops waiting for the key at its deadline and keeps other activation failures terminal', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'remote-machine-key-deadline-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    const legacy = await import('../src/lib/e2ee/workspace-legacy');
    const { pairRemoteMachineLegacy } = await import('../src/lib/e2ee/remote-pairing');
    let failure = new Error('e2ee_waiting_for_key');
    const activation = vi
      .spyOn(legacy, 'activateCliE2eeWorkspaceLegacy')
      .mockImplementation(async () => {
        throw failure;
      });
    try {
      const { offer, encoded } = await admittedBeforeKey(directory);
      let clock = 0;
      const run = () =>
        pairRemoteMachineLegacy({
          encodedOffer: encoded,
          machineId: 'machine',
          cloud: {} as CloudE2eePort,
          signal: new AbortController().signal,
          keyring: noKeyring,
          claim: async (body) => ({
            pairingSessionId: offer.pairingSessionId,
            status: 'admitted',
            expiresAt: offer.expiresAt,
            material: JSON.parse(body).material,
            location: null,
          }),
          show: () => {},
          wait: async () => {
            clock += 60_000;
          },
          now: () => clock,
        });
      await expect(run()).rejects.toThrow('e2ee_waiting_for_key');
      expect(clock).toBeGreaterThanOrEqual(10 * 60_000);

      clock = 0;
      failure = new Error('e2ee_binding_conflict');
      await expect(run()).rejects.toThrow('e2ee_binding_conflict');
      expect(clock).toBe(0);
    } finally {
      activation.mockRestore();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['earlier claim by another machine', 'command cancelled after a second claim'] as const)(
    'stops without activating when the pairing command shows an %s',
    async (scenario) => {
      const directory = await mkdtemp(join(tmpdir(), 'remote-machine-claimed-elsewhere-'));
      vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
      const legacy = await import('../src/lib/e2ee/workspace-legacy');
      const { pairRemoteMachineLegacy } = await import('../src/lib/e2ee/remote-pairing');
      const activation = vi
        .spyOn(legacy, 'activateCliE2eeWorkspaceLegacy')
        .mockResolvedValue(undefined as never);
      try {
        const { offer, encoded } = await admittedBeforeKey(directory);
        await expect(
          pairRemoteMachineLegacy({
            encodedOffer: encoded,
            machineId: 'machine',
            cloud: {} as CloudE2eePort,
            signal: new AbortController().signal,
            keyring: noKeyring,
            claim: async (body) => {
              const { material } = JSON.parse(body);
              return scenario === 'earlier claim by another machine'
                ? {
                    pairingSessionId: offer.pairingSessionId,
                    status: 'admitted',
                    expiresAt: offer.expiresAt,
                    material: { ...material, machineId: 'other-machine' },
                    location: null,
                  }
                : {
                    pairingSessionId: offer.pairingSessionId,
                    status: 'conflict',
                    expiresAt: offer.expiresAt,
                    material: null,
                    noAdmissionReserved: true,
                    location: null,
                  };
            },
            show: () => {},
            wait: async () => {},
            now: () => 0,
          })
        ).rejects.toThrow('e2ee_pairing_claimed_by_another_machine');
        expect(activation).not.toHaveBeenCalled();
      } finally {
        activation.mockRestore();
        vi.unstubAllEnvs();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it('re-pairs a revoked machine with a fresh identity instead of offering its revoked key', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'remote-machine-revoked-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    try {
      await execute(
        Effect.gen(function* () {
          const { makeDesktopRemotePairing } = yield* Effect.promise(
            () => import('../../electron/src/main/services/e2ee-remote-pairing.mts')
          );
          const { pairRemoteMachineLegacy } = yield* Effect.promise(
            () => import('../src/lib/e2ee/remote-pairing')
          );
          const { CloudE2eeDeviceRevoked } = yield* Effect.promise(
            () => import('../src/lib/cloud-e2ee-errors')
          );
          const custody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'owner'),
            wrapper,
          });
          const prepared = yield* custody.prepareDevice();
          const signed = yield* signGenesisRecord({
            signer: prepared,
            encryptionPublicKey: prepared.enc,
            initialKey: Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(21))),
            userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(31))),
            membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(11))),
          });
          const signer = yield* custody.retainDevice(signed.genesis, prepared);
          let view = Result.getOrThrow(
            verifyLedger({
              anchor: signed.genesis,
              records: [signed.record],
              checkpoint: { length: 1, head: hashRecordBytes(signed.record) },
            })
          );
          const db = new DatabaseSync(join(directory, 'desktop.sqlite'));
          yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
          db.exec('CREATE TABLE records(position INTEGER PRIMARY KEY, record BLOB)');
          db.prepare('INSERT INTO records VALUES(0,?)').run(signed.record);
          const declaration = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(view, signer.publicKey, {
                _tag: 'DeclareCapabilities',
                capabilities: [1, 2],
              })
            ),
            signer
          );
          view = Result.getOrThrow(
            extendLedger(view, [declaration], { length: 2, head: hashRecordBytes(declaration) })
          );
          db.prepare('INSERT INTO records VALUES(1,?)').run(declaration);
          const append = (record: Uint8Array) => {
            view = Result.getOrThrow(
              extendLedger(view, [record], {
                length: view.length + 1,
                head: hashRecordBytes(record),
              })
            );
            db.prepare('INSERT INTO records VALUES(?,?)').run(view.length - 1, record);
          };
          const remote = makeDesktopRemotePairing({
            db,
            workspaceId: 'workspace',
            genesis: signed.genesis,
            genesisRecord: signed.record,
            signer,
            ledgerSigner: signer.ledgerSigner,
            current: () => Effect.succeed(view),
          });
          const args = {
            accountId: 'remote-account',
            deploymentUrl: 'https://cloud.synthetic.test',
            ingressUrl: 'https://edge.synthetic.test',
          };
          const first = yield* remote.offer(args);
          const original = yield* Effect.promise(() =>
            prepareCliE2eeMachineLegacy({ ...first, machineId: 'machine', keyring: noKeyring })
          );
          if ('superseded' in original) throw new Error('unexpected supersession');
          const material = (value: typeof original) => ({
            ...value,
            machineId: 'machine',
            ok: true as const,
            type: 'prepare' as const,
          });
          const request = yield* remote.approve(
            first.pairingSessionId,
            yield* remote.stage(first.pairingSessionId, material(original))
          );
          if (!request) throw new Error('expected admission');
          append(new Uint8Array(Buffer.from(request.recordHex, 'hex')));
          yield* remote.retire(first.pairingSessionId);
          append(
            yield* signLedgerRecord(
              Result.getOrThrow(
                prepareLedgerCommand(view, signer.publicKey, {
                  _tag: 'RevokeDevice',
                  target: Result.getOrThrow(
                    Bytes.signingPublicKey(
                      new Uint8Array(Buffer.from(materialTransport(original), 'hex'))
                    )
                  ),
                })
              ),
              signer
            )
          );
          const unknowing = yield* remote.offer(args);
          const reused = yield* Effect.promise(() =>
            prepareCliE2eeMachineLegacy({ ...unknowing, machineId: 'machine', keyring: noKeyring })
          );
          if ('superseded' in reused) throw new Error('unexpected supersession');
          expect(materialTransport(reused)).toBe(materialTransport(original));
          const refused = yield* Effect.result(
            remote.stage(unknowing.pairingSessionId, material(reused))
          );
          expect(Result.isFailure(refused) && refused.failure).toMatchObject({
            message: 'e2ee_pairing_key_revoked',
          });
          yield* remote.retire(unknowing.pairingSessionId, true);
          const next = yield* remote.offer(args);
          const probes: string[] = [];
          let staged: string | undefined;
          const outcome = yield* Effect.promise(() =>
            pairRemoteMachineLegacy({
              encodedOffer: Buffer.from(JSON.stringify(next)).toString('base64url'),
              machineId: 'machine',
              keyring: noKeyring,
              signal: new AbortController().signal,
              cloud: {
                getContentToken: async (input: { credential: string }) => {
                  probes.push(input.credential);
                  throw new CloudE2eeDeviceRevoked();
                },
              } as unknown as CloudE2eePort,
              claim: async (body) => {
                const sent = JSON.parse(body).material;
                staged = await Effect.runPromise(remote.stage(next.pairingSessionId, sent));
                return {
                  pairingSessionId: next.pairingSessionId,
                  status: 'cancelled',
                  expiresAt: next.expiresAt,
                  material: sent,
                  location: null,
                };
              },
              show: () => {},
            }).catch((error: unknown) => error)
          );
          expect(outcome).toMatchObject({ message: 'e2ee_pairing_cancelled_create_new_command' });
          expect(probes).toHaveLength(1);
          expect(staged).toEqual(expect.any(String));
          const fresh = JSON.parse(
            String(db.prepare('SELECT material FROM remote_local_pairing').get()?.material)
          ) as { deviceId: string; possessionEvidenceHex: string };
          expect(materialTransport(fresh)).not.toBe(materialTransport(original));
          expect(fresh.deviceId).not.toBe(original.deviceId);
        })
      );
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('retains material-bound consent and exact signatures across restart without touching local pairing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'remote-machine-command-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    try {
      await execute(
        Effect.gen(function* () {
          const { makeDesktopRemotePairing } = yield* Effect.promise(
            () => import('../../electron/src/main/services/e2ee-remote-pairing.mts')
          );
          const { decodeRemoteMachineOffer } = yield* Effect.promise(
            () => import('../src/lib/e2ee/remote-pairing')
          );
          const { remoteMachineSummaryV2 } = yield* Effect.promise(
            () => import('@lody/shared/e2ee-remote-pairing')
          );
          const custody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'owner'),
            wrapper,
          });
          const prepared = yield* custody.prepareDevice();
          const membershipId = Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(11)));
          const signed = yield* signGenesisRecord({
            signer: prepared,
            encryptionPublicKey: prepared.enc,
            initialKey: Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(21))),
            userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(31))),
            membershipId,
          });
          const signer = yield* custody.retainDevice(signed.genesis, prepared);
          let view = Result.getOrThrow(
            verifyLedger({
              anchor: signed.genesis,
              records: [signed.record],
              checkpoint: { length: 1, head: hashRecordBytes(signed.record) },
            })
          );
          const db = new DatabaseSync(join(directory, 'desktop.sqlite'));
          yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
          db.exec('CREATE TABLE records(position INTEGER PRIMARY KEY, record BLOB)');
          db.prepare('INSERT INTO records VALUES(0,?)').run(signed.record);
          const declaration = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(view, signer.publicKey, {
                _tag: 'DeclareCapabilities',
                capabilities: [1, 2],
              })
            ),
            signer
          );
          view = Result.getOrThrow(
            extendLedger(view, [declaration], { length: 2, head: hashRecordBytes(declaration) })
          );
          db.prepare('INSERT INTO records VALUES(1,?)').run(declaration);
          const input = {
            db,
            workspaceId: 'workspace',
            genesis: signed.genesis,
            genesisRecord: signed.record,
            signer,
            ledgerSigner: signer.ledgerSigner,
            current: () => Effect.succeed(view),
          };
          const local = makeDesktopLocalPairing(input);
          const localSession = (yield* local.context()).pairingSessionId;
          let remote = makeDesktopRemotePairing(input);
          const args = {
            accountId: 'remote-account',
            deploymentUrl: 'https://cloud.synthetic.test',
            ingressUrl: 'https://edge.synthetic.test',
          };
          const offer = yield* remote.offer(args);
          const encoded = Buffer.from(JSON.stringify(offer)).toString('base64url');
          expect(yield* Effect.promise(() => decodeRemoteMachineOffer(encoded))).toEqual(offer);
          for (const malformed of [
            Buffer.from('{"version":1', 'utf8').toString('base64url'),
            Buffer.from(JSON.stringify({ version: 1 }), 'utf8').toString('base64url'),
            encoded.slice(0, -10),
          ]) {
            yield* Effect.promise(() =>
              expect(decodeRemoteMachineOffer(malformed)).rejects.toThrow(
                'e2ee_pairing_invalid_command'
              )
            );
          }
          for (const patch of [
            { workspaceId: 'other' },
            { approverDeviceId: '01'.repeat(32) },
            { ingressUrl: 'https://foreign.synthetic.test' },
          ]) {
            yield* Effect.promise(() =>
              expect(
                decodeRemoteMachineOffer(
                  Buffer.from(JSON.stringify({ ...offer, ...patch })).toString('base64url')
                )
              ).rejects.toThrow('e2ee_pairing_invalid_command')
            );
          }
          const preparedMachine = yield* Effect.promise(() =>
            prepareCliE2eeMachineLegacy({ ...offer, machineId: 'machine', keyring: noKeyring })
          );
          if ('superseded' in preparedMachine) throw new Error('unexpected supersession');
          const material = {
            ...preparedMachine,
            machineId: 'machine',
            ok: true as const,
            type: 'prepare' as const,
          };
          const summary = yield* remote.stage(offer.pairingSessionId, material);
          expect(summary).toBe(
            yield* Effect.promise(() => remoteMachineSummaryV2(offer, material))
          );
          expect(
            (yield* Effect.result(remote.approve(offer.pairingSessionId, '00'.repeat(32))))._tag
          ).toBe('Failure');
          expect(db.prepare('SELECT record FROM remote_local_pairing').get()?.record).toBeNull();
          const request = yield* remote.approve(offer.pairingSessionId, summary);
          expect(request?.machinePairingSessionId).toBe(offer.pairingSessionId);
          remote = makeDesktopRemotePairing(input);
          expect(yield* remote.offer(args)).toEqual(offer);
          expect(yield* remote.approve(offer.pairingSessionId, summary)).toEqual(request);
          expect((yield* local.context()).pairingSessionId).toBe(localSession);
          if (!request) throw new Error('expected first admission');
          expect((yield* Effect.result(remote.retire(offer.pairingSessionId)))._tag).toBe(
            'Failure'
          );
          yield* remote.retire(offer.pairingSessionId, true);
          const resumedOffer = yield* remote.offer(args);
          const resumed = yield* Effect.promise(() =>
            prepareCliE2eeMachineLegacy({
              ...resumedOffer,
              machineId: 'machine',
              keyring: noKeyring,
            })
          );
          if ('superseded' in resumed) throw new Error('unexpected supersession');
          const resumedSummary = yield* remote.stage(resumedOffer.pairingSessionId, {
            ...resumed,
            machineId: 'machine',
            ok: true,
            type: 'prepare',
          });
          const resumedRequest = yield* remote.approve(
            resumedOffer.pairingSessionId,
            resumedSummary
          );
          if (!resumedRequest) throw new Error('expected resumed admission');
          const record = new Uint8Array(Buffer.from(resumedRequest.recordHex, 'hex'));
          view = Result.getOrThrow(
            extendLedger(view, [record], { length: 3, head: hashRecordBytes(record) })
          );
          db.prepare('INSERT INTO records VALUES(2,?)').run(record);
          expect(yield* remote.confirmed(resumedOffer.pairingSessionId)).toMatchObject({
            machineDeviceId: material.deviceId,
          });
          yield* remote.retire(resumedOffer.pairingSessionId);
          expect(
            db
              .prepare('SELECT record FROM remote_pairing_archive WHERE session=?')
              .get(resumedOffer.pairingSessionId)?.record
          ).toEqual(record);
          const next = yield* remote.offer(args);
          expect(next.pairingSessionId).not.toBe(offer.pairingSessionId);
          const retried = yield* Effect.promise(() =>
            prepareCliE2eeMachineLegacy({ ...next, machineId: 'machine', keyring: noKeyring })
          );
          if ('superseded' in retried) throw new Error('unexpected supersession');
          expect(materialTransport(retried)).toBe(materialTransport(material));
          const nextSummary = yield* remote.stage(next.pairingSessionId, {
            ...retried,
            machineId: 'machine',
            ok: true,
            type: 'prepare',
          });
          expect(nextSummary).not.toBe(summary);
          expect(yield* remote.approve(next.pairingSessionId, nextSummary)).toBeNull();
        })
      );
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('encrypted queued input evidence', () => {
  it('starts a shared member queued input as that member', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('member-turn', h.memberRpc);
        const claimed = yield* h.claim(yield* h.promote());
        expect(claimed).toMatchObject({
          state: 'claimed',
          principal: 'member',
          origin: { requesterDevice: hex(h.member.publicKey.toBytes()) },
        });
      })
    ));

  it('starts an owner device queued input as the owner', () =>
    run(false, (h) =>
      Effect.gen(function* () {
        yield* h.send('owner-turn', h.ownerRpc);
        expect(yield* h.claim(yield* h.promote())).toMatchObject({
          state: 'claimed',
          principal: 'owner',
        });
      })
    ));

  it('runs the signed input, not rewritten items, under the owner signature', () =>
    run(false, (h) =>
      Effect.gen(function* () {
        yield* h.send('owner-items', h.ownerRpc);
        yield* h.promote();
        h.replaceItems('owner-items', 'replaced by another writer');
        h.doc.commit();
        const started = yield* h.startFromHistory('owner-items');
        expect(started.claimed).toMatchObject({ state: 'claimed', principal: 'owner' });
        expect(started.runs).toBe('owner-items');
      })
    ));

  it('runs the signed prompt when a composer row loses its blocks and items are rewritten', () =>
    run(false, (h) =>
      Effect.gen(function* () {
        yield* h.send('owner-blocks', h.ownerRpc);
        yield* h.promote();
        h.rewriteRow('owner-blocks', (config) => {
          delete config.inputBlocks;
        });
        h.replaceItems('owner-blocks', 'replaced by another writer');
        h.doc.commit();
        const started = yield* h.startFromHistory('owner-blocks');
        expect(started.claimed).toMatchObject({ state: 'claimed', principal: 'owner' });
        expect(started.runs).toBe('owner-blocks');
      })
    ));

  it('applies the original signer authorization to a queued input', () =>
    run(false, (h) =>
      Effect.gen(function* () {
        yield* h.send('unshared-turn', h.memberRpc);
        expect(yield* h.claim(yield* h.promote())).toEqual({
          state: 'denied',
          reason: 'e2ee_machine_not_shared',
        });
      })
    ));

  it('rechecks membership for a queued input written before removal', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('removed-turn', h.memberRpc);
        const turn = yield* h.promote();
        yield* h.append({ _tag: 'DeclareCapabilities', capabilities: [1] });
        yield* h.append({ _tag: 'RemoveMember', membershipId: h.membershipId });
        expect(yield* h.claim(turn)).toMatchObject({ state: 'denied' });
      })
    ));

  it('starts a message that reaches a machine which was offline for three days', () =>
    run(false, (h) =>
      Effect.gen(function* () {
        yield* h.send('late-turn', h.ownerRpc);
        h.machineClock.now += threeDays;
        expect(yield* h.claim(yield* h.promote())).toMatchObject({
          state: 'claimed',
          principal: 'owner',
        });
      })
    ));

  it('refuses, with a reason, a message a removed member sent three days earlier', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('removed-late-turn', h.memberRpc);
        const turn = yield* h.promote();
        yield* h.append({ _tag: 'DeclareCapabilities', capabilities: [1] });
        yield* h.append({ _tag: 'RemoveMember', membershipId: h.membershipId });
        h.machineClock.now += threeDays;
        expect(
          yield* h.execution.resolveRequester({
            workspaceId: 'workspace',
            sessionId: queuedSessionId,
            userTurnId: turn.id,
            inputConfig: turn.inputConfig,
          })
        ).toEqual({ state: 'denied' });
        expect(yield* h.claim(turn)).toEqual({
          state: 'denied',
          reason: 'e2ee_sender_not_authorized',
        });
      })
    ));

  it('starts a replayed message ID only once, however late it arrives', () =>
    run(false, (h) =>
      Effect.gen(function* () {
        yield* h.send('replayed-turn', h.ownerRpc);
        const turn = yield* h.promote();
        h.machineClock.now += threeDays;
        expect(yield* h.claim(turn)).toMatchObject({ state: 'claimed' });
        h.machineClock.now += threeDays;
        expect((yield* h.claim(turn)).state).not.toBe('claimed');
      })
    ));

  it('rechecks device state for a queued input written before revocation', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('revoked-turn', h.memberRpc);
        const turn = yield* h.promote();
        yield* h.append({ _tag: 'RevokeDevice', target: h.member.publicKey }, h.member);
        expect(yield* h.claim(turn)).toMatchObject({ state: 'denied' });
      })
    ));

  it('refuses a queued input with no signed intent', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('bare-turn');
        expect(yield* h.claim(yield* h.promote())).toEqual({
          state: 'denied',
          reason: 'e2ee_signature_missing',
        });
      })
    ));

  it('does not start a queued input that differs from its original', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('changed-turn', h.memberRpc);
        const turn = yield* h.promote();
        const changed = { ...(turn.inputConfig as object), prompt: 'different' };
        expect(yield* h.claim({ ...turn, inputConfig: changed })).toEqual({
          state: 'denied',
          reason: 'e2ee_signature_invalid',
        });
      })
    ));

  it('starts a machine-authored queued input from its own signed intent', () =>
    run(false, (h) =>
      Effect.gen(function* () {
        const intent = yield* h.signIntent(
          h.device,
          'automation-turn',
          h.clientConfig('automation-turn')
        );
        yield* h.pushRow('automation-turn', memberAccount, queuedConfig('automation-turn'), intent);
        expect(yield* h.claim(yield* h.promote())).toMatchObject({
          state: 'claimed',
          principal: 'owner',
        });
      })
    ));

  it('does not start a machine-authored queued input after its row changes', () =>
    run(false, (h) =>
      Effect.gen(function* () {
        const intent = yield* h.signIntent(
          h.device,
          'edited-automation',
          h.clientConfig('signed-config')
        );
        yield* h.pushRow(
          'edited-automation',
          memberAccount,
          queuedConfig('edited-automation'),
          intent
        );
        expect(yield* h.claim(yield* h.promote())).toEqual({
          state: 'denied',
          reason: 'e2ee_signature_invalid',
        });
      })
    ));

  it('carries the machine resume target through a signed queued input', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('resume-turn', h.memberRpc);
        const turn = yield* h.promote();
        expect(turn.inputConfig).toMatchObject({ resume: 'machine-acp-session' });
        expect(yield* h.claim(turn)).toMatchObject({ state: 'claimed', principal: 'member' });
      })
    ));

  it('does not start a promoted row whose signed content changed after promotion', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('rewritten-turn', h.ownerRpc);
        const turn = yield* h.promote();
        const live = h.rewriteRow('rewritten-turn', (config) => {
          config.modelId = 'other-model';
        });
        expect(yield* h.claim({ ...turn, inputConfig: live })).toEqual({
          state: 'denied',
          reason: 'e2ee_signature_invalid',
        });
      })
    ));

  it('runs a promoted row as its signer whatever display account it names', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('relabelled-turn', h.memberRpc);
        const turn = yield* h.promote();
        h.historyRow('relabelled-turn').set('userId', 'other-account');
        h.doc.commit();
        expect(yield* h.rawClaim({ ...turn, userId: 'other-account' })).toEqual({
          state: 'denied',
        });
        expect(yield* h.claim({ ...turn, userId: 'other-account' })).toMatchObject({
          state: 'claimed',
          principal: 'member',
        });
      })
    ));

  it('requires this machine own signature for an automation row', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        const config = { ...queuedConfig('automation-row'), _lodyAutomation: automationOrigin };
        const intent = yield* h.prepareOriginal(
          h.memberRpc,
          'automation-row',
          ownerAccount,
          h.clientConfig('automation-row', config)
        );
        yield* h.pushRow('automation-row', ownerAccount, config, intent);
        expect(yield* h.claim(yield* h.promote())).toEqual({ state: 'denied' });
      })
    ));

  it('binds an automation input to its machine-signed content', () =>
    run(false, (h) =>
      Effect.gen(function* () {
        const config = { ...queuedConfig('automation-signed'), _lodyAutomation: automationOrigin };
        const intent = yield* h.signIntent(
          h.device,
          'automation-signed',
          h.clientConfig('automation-signed', config)
        );
        yield* h.pushRow('automation-signed', ownerAccount, config, intent);
        const turn = yield* h.promote();
        expect(turn.inputConfig).toMatchObject({ _lodyAutomation: automationOrigin });
        expect(yield* h.claim(turn)).toMatchObject({ state: 'claimed', principal: 'owner' });
      })
    ));

  it('does not accept a signature for different automation provenance', () =>
    run(false, (h) =>
      Effect.gen(function* () {
        const receipted = {
          ...queuedConfig('automation-other'),
          _lodyAutomation: automationOrigin,
        };
        const row = {
          ...receipted,
          _lodyAutomation: { ...automationOrigin, ruleId: 'other-rule' },
        };
        const intent = yield* h.signIntent(
          h.device,
          'automation-other',
          h.clientConfig('automation-other', receipted)
        );
        yield* h.pushRow('automation-other', ownerAccount, row, intent);
        expect(yield* h.claim(yield* h.promote())).toEqual({
          state: 'denied',
          reason: 'e2ee_signature_invalid',
        });
      })
    ));

  it('treats a client-written queued marker as that client own input', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        const turn = yield* h.writeMemberRow('marked-turn', memberAccount);
        yield* h.prepareOriginal(h.ownerRpc, 'marked-turn', ownerAccount, turn.inputConfig);
        expect(yield* h.claim(turn)).toMatchObject({
          state: 'claimed',
          principal: 'member',
          origin: { requesterDevice: hex(h.member.publicKey.toBytes()) },
        });
      })
    ));

  it.each([
    ['a queued original', true],
    ['a directly written row', false],
  ] as const)('runs %s labelled as the machine account as its member', (_name, queued) =>
    run(true, (h) =>
      Effect.gen(function* () {
        const turn = queued
          ? yield* Effect.gen(function* () {
              yield* h.send('labelled-turn', h.memberRpc, ownerAccount);
              return yield* h.promote();
            })
          : yield* h.writeMemberRow('labelled-turn', ownerAccount);
        expect(yield* h.rawClaim(turn)).toEqual({ state: 'denied' });
        expect(yield* h.claim(turn)).toMatchObject({ state: 'claimed', principal: 'member' });
      })
    )
  );

  it('runs a queued input as its signer, not the requester its row names', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        const intent = yield* h.prepareOriginal(h.ownerRpc, 'mismatched-turn', ownerAccount);
        yield* h.pushRow('mismatched-turn', memberAccount, queuedConfig('mismatched-turn'), intent);
        const turn = yield* h.promote();
        expect(yield* h.rawClaim(turn)).toEqual({ state: 'denied' });
        expect(yield* h.claim(turn)).toMatchObject({ state: 'claimed', principal: 'owner' });
      })
    ));

  it('does not start a member input that names another member', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        const turn = yield* h.writeMemberRow('other-member-turn', 'other-member-account');
        expect(yield* h.rawClaim(turn)).toEqual({ state: 'denied' });
      })
    ));

  it('starts a member input under its verified identity', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        const turn = yield* h.writeMemberRow('verified-member-turn', 'other-member-account');
        const requester = yield* h.execution.resolveRequester({
          workspaceId: 'workspace',
          sessionId: queuedSessionId,
          userTurnId: turn.id,
          inputConfig: turn.inputConfig,
        });
        expect(requester).toEqual({ userId: `e2ee-member:${h.memberCryptoUser}` });
        expect(
          yield* h.claim({
            ...turn,
            userId: (requester as { userId: string }).userId,
          })
        ).toMatchObject({ state: 'claimed', principal: 'member' });
      })
    ));
});

describe('5C-3a machine pairing and local handoff checkpoint join', () => {
  const buildCheckpointFixture = (baseDir: string) =>
    Effect.gen(function* () {
      const { buildSnapshotArchive } = yield* Effect.promise(() => import('@lody/e2ee-core/host'));
      const fx = yield* setup(baseDir, 128);
      let view = fx.current;
      const records = [...fx.records];
      const custody = yield* makeNodeE2eeCustody({
        directory: join(baseDir, 'cp-members'),
        wrapper,
      });
      while (records.length < 129) {
        const idx = records.length;
        const memberDevice = yield* custody.prepareDevice();
        const joinReq = yield* prepareJoinRequest({
          genesis: fx.genesis,
          requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(idx & 0xff))),
          userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill((idx + 17) & 0xff))),
          encryptionPublicKey: memberDevice.enc,
          expiresAt: null,
          signer: memberDevice,
        });
        const rec = yield* signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(view, fx.owner.publicKey, {
              _tag: 'AdmitMember',
              membershipId: Result.getOrThrow(
                Bytes.membershipId(new Uint8Array(16).fill((idx + 33) & 0xff))
              ),
              request: joinReq,
            })
          ),
          fx.owner
        );
        records.push(rec);
        view = Result.getOrThrow(
          extendLedger(view, [rec], {
            length: records.length,
            head: hashRecordBytes(rec),
          })
        );
      }
      const archive = Result.getOrThrow(buildSnapshotArchive(view));
      const checkpointRecord = yield* signLedgerRecord(
        Result.getOrThrow(prepareLedgerCommand(view, fx.owner.publicKey, { _tag: 'Checkpoint' })),
        fx.owner
      );
      records.push(checkpointRecord);
      view = Result.getOrThrow(
        extendLedger(view, [checkpointRecord], {
          length: records.length,
          head: hashRecordBytes(checkpointRecord),
        })
      );
      const ownerState = [...view.inspectState().devices.values()].find(
        (d) => hex(d.deviceId.toBytes()) === hex(fx.owner.deviceId)
      )!;
      return {
        fx,
        owner: fx.owner,
        membershipId: ownerState.membershipId,
        genesis: fx.genesis,
        genesisHex: hex(fx.genesis.toBytes()),
        records,
        view,
        archive,
        checkpointPosition: 129,
        checkpointHash: hex(hashRecordBytes(checkpointRecord).toBytes()),
      };
    });

  const makeSnapshotFetch = (archive: {
    readonly stateDigest: Uint8Array;
    readonly manifestBytes: Uint8Array;
    readonly chunks: readonly Uint8Array[];
  }) => {
    const digestHex = hex(archive.stateDigest);
    const seenPaths: string[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? new URL(input) : new URL(input.toString());
      seenPaths.push(url.pathname);
      const headers = new Headers(init?.headers);
      if (!headers.get('x-lody-e2ee-credential')) {
        return new Response(JSON.stringify({ code: 'e2ee_device_revoked' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.pathname.endsWith(`/snapshots/${digestHex}/manifest`)) {
        return new Response(new Uint8Array(archive.manifestBytes), {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'cache-control': 'no-store, no-transform',
            'content-length': String(archive.manifestBytes.byteLength),
          },
        });
      }
      const match = /\/chunks\/(\d+)$/.exec(url.pathname);
      if (match) {
        const chunk = archive.chunks[Number(match[1])];
        if (chunk) {
          return new Response(new Uint8Array(chunk), {
            status: 200,
            headers: {
              'content-type': 'application/octet-stream',
              'cache-control': 'no-store, no-transform',
              'content-length': String(chunk.byteLength),
            },
          });
        }
      }
      return new Response(null, { status: 404 });
    };
    return { fetchMock, seenPaths };
  };

  it('activates remote pairing and local handoff from a tag 13 checkpoint without fetching genesis, and reopens offline', async () => {
    const fixtureDir = await mkdtemp(join(tmpdir(), 'cli-e2ee-5c3a-fx-'));
    try {
      await execute(
        Effect.gen(function* () {
          const fx = yield* buildCheckpointFixture(fixtureDir);
          for (const mode of ['remote', 'local-handoff'] as const) {
            const directory = yield* Effect.promise(() =>
              mkdtemp(join(tmpdir(), `cli-e2ee-5c3a-${mode}-`))
            );
            vi.stubEnv('LODY_DATA_DIR', directory);
            let promoted:
              | Awaited<ReturnType<typeof activateAndPromoteCliE2eeWorkspaceLegacy>>
              | undefined;
            let reopened: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
            try {
              const sessionId = (mode === 'remote' ? 'a1' : 'b2').repeat(16);
              const prepared = yield* Effect.promise(() =>
                prepareCliE2eeMachineLegacy({
                  machineId: `machine-${mode}`,
                  accountId: 'account',
                  workspaceId: 'workspace',
                  genesisHash: fx.genesisHex,
                  approverDeviceId: hex(fx.owner.deviceId),
                  approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
                  checkpointPosition: fx.checkpointPosition,
                  checkpointHash: fx.checkpointHash,
                  membershipId: hex(fx.membershipId.toBytes()),
                  pairingSessionId: sessionId,
                  keyring: noKeyring,
                })
              );
              expect('superseded' in prepared).toBe(false);
              if ('superseded' in prepared) throw new Error('unexpected superseded');

              const admitRecord = yield* signLedgerRecord(
                Result.getOrThrow(
                  prepareLedgerCommand(
                    fx.view,
                    fx.owner.publicKey,
                    machineAdmissionFromMaterial(prepared, `machine-${mode}`)
                  )
                ),
                fx.owner
              );
              const records = [...fx.records, admitRecord];
              const extendedView = Result.getOrThrow(
                extendLedger(fx.view, [admitRecord], {
                  length: records.length,
                  head: hashRecordBytes(admitRecord),
                })
              );
              const envelope = yield* prepareEpochEnvelope({
                context: {
                  genesis: fx.genesis,
                  epoch: extendedView.inspectState().epoch.number,
                  sender: Result.getOrThrow(Bytes.deviceId(fx.owner.deviceId)),
                  recipient: Result.getOrThrow(
                    Bytes.deviceId(new Uint8Array(Buffer.from(prepared.deviceId, 'hex')))
                  ),
                },
                key: Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(20))),
                signer: fx.owner.ledgerSigner,
                ledger: () => Effect.succeed(extendedView),
              });
              const { fetchMock, seenPaths } = makeSnapshotFetch(fx.archive);
              const historyFromIndexes: Array<number | undefined> = [];
              const cloud = {
                getHistory: async (input: Parameters<CloudE2eePort['getHistory']>[0]) => {
                  historyFromIndexes.push(input.fromIndex);
                  const start = input.fromIndex ?? 0;
                  const end =
                    input.limit === undefined
                      ? records.length
                      : Math.min(records.length, start + input.limit);
                  return {
                    ...page(records, start, end),
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                },
                getContentToken: async () => {
                  throw new Error('unused');
                },
                mailboxCall: async (
                  method: keyof E2eeMailboxRequests,
                  input: E2eeMailboxRequests[keyof E2eeMailboxRequests]
                ) => {
                  if (method === 'fetch') {
                    return {
                      items: [
                        { sender: hex(fx.owner.ledgerSigner.deviceId), frameHex: hex(envelope) },
                      ],
                      next: null,
                    };
                  }
                  if (method === 'status') {
                    return {
                      ...(input as E2eeMailboxRequests['status']).slot,
                      revision: 0,
                      status: 'EnvelopeStored',
                    };
                  }
                  return null;
                },
                completeMachinePairing: async () => undefined,
                snapshotRoutes: {
                  origin: 'https://synthetic.convex.site',
                  fetch: fetchMock,
                },
              } as CloudE2eePort;

              const activationOpts = {
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                pairingSessionId: sessionId,
                approverDeviceId: hex(fx.owner.deviceId),
                expectedDeviceId: prepared.deviceId,
                checkpointPosition: fx.checkpointPosition,
                checkpointHash: fx.checkpointHash,
                cloud,
                keyring: noKeyring,
                onUnavailable: () => undefined,
              };
              if (mode === 'remote') {
                yield* Effect.promise(() => activateCliE2eeWorkspaceLegacy(activationOpts));
              } else {
                promoted = yield* Effect.promise(() =>
                  activateAndPromoteCliE2eeWorkspaceLegacy(activationOpts)
                );
                expect(yield* Effect.promise(() => promoted!.status())).toMatchObject({
                  hasCurrentKey: true,
                  length: extendedView.length,
                });
                yield* Effect.promise(() => promoted!.close());
                promoted = undefined;
              }
              expect(historyFromIndexes).not.toContain(0);
              expect(historyFromIndexes[0]).toBe(129);
              expect(seenPaths.some((p) => p.endsWith('/manifest'))).toBe(true);
              expect(seenPaths.some((p) => p.includes('/chunks/0'))).toBe(true);

              reopened = yield* Effect.promise(() =>
                openCliE2eeWorkspaceLegacy({
                  accountId: 'account',
                  workspaceId: 'workspace',
                  genesisHash: fx.genesisHex,
                  cloud: {
                    ...cloud,
                    getHistory: async () => {
                      throw new Error('offline');
                    },
                  },
                  keyring: noKeyring,
                  onUnavailable: () => undefined,
                })
              );
              expect(yield* Effect.promise(() => reopened!.status())).toMatchObject({
                hasCurrentKey: true,
                length: extendedView.length,
              });
              yield* Effect.promise(() => reopened!.close());
              reopened = undefined;
            } finally {
              yield* Effect.promise(async () => {
                await promoted?.close();
                await reopened?.close();
                vi.unstubAllEnvs();
                await rm(directory, { recursive: true, force: true });
              });
            }
          }
        })
      );
    } finally {
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('never advances join anchor before verifying own admission, rejects checkpoint mismatches, enforces snapshot headers/budget, and keeps first-command anchor across interrupted pairing', async () => {
    const fixtureDir = await mkdtemp(join(tmpdir(), 'cli-e2ee-5c3a-guards-fx-'));
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-5c3a-guards-'));
    vi.stubEnv('LODY_DATA_DIR', directory);
    try {
      const fx = await execute(buildCheckpointFixture(fixtureDir));
      const { makeCliLedgerJoinSource } = await import('../src/lib/e2ee/join-source');
      const { existsSync } = await import('node:fs');
      const session1 = 'c3'.repeat(16);
      const prepared1 = await prepareCliE2eeMachineLegacy({
        machineId: 'machine-guard',
        accountId: 'account',
        workspaceId: 'workspace',
        genesisHash: fx.genesisHex,
        approverDeviceId: hex(fx.owner.deviceId),
        approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
        checkpointPosition: fx.checkpointPosition,
        checkpointHash: fx.checkpointHash,
        membershipId: hex(fx.membershipId.toBytes()),
        pairingSessionId: session1,
        keyring: noKeyring,
      });
      if ('superseded' in prepared1) throw new Error('unexpected superseded');

      const { fetchMock } = makeSnapshotFetch(fx.archive);
      const cloudWithoutAdmission = {
        getHistory: async (input: Parameters<CloudE2eePort['getHistory']>[0]) => {
          const start = input.fromIndex ?? 0;
          const end =
            input.limit === undefined
              ? fx.records.length
              : Math.min(fx.records.length, start + input.limit);
          return {
            ...page(fx.records, start, end),
            workspaceId: 'workspace',
            genesisHash: fx.genesisHex,
          };
        },
        getContentToken: async () => {
          throw new Error('unused');
        },
        mailboxCall: async () => ({ items: [], next: null }),
        snapshotRoutes: {
          origin: 'https://synthetic.convex.site',
          fetch: fetchMock,
        },
      } as CloudE2eePort;

      await expect(
        activateCliE2eeWorkspaceLegacy({
          accountId: 'account',
          workspaceId: 'workspace',
          genesisHash: fx.genesisHex,
          pairingSessionId: session1,
          approverDeviceId: hex(fx.owner.deviceId),
          expectedDeviceId: prepared1.deviceId,
          checkpointPosition: fx.checkpointPosition,
          checkpointHash: '00'.repeat(32),
          cloud: cloudWithoutAdmission,
          keyring: noKeyring,
          onUnavailable: () => undefined,
        })
      ).rejects.toThrow('e2ee_binding_conflict');

      await expect(
        activateCliE2eeWorkspaceLegacy({
          accountId: 'account',
          workspaceId: 'workspace',
          genesisHash: fx.genesisHex,
          pairingSessionId: session1,
          approverDeviceId: hex(fx.owner.deviceId),
          expectedDeviceId: prepared1.deviceId,
          checkpointPosition: fx.checkpointPosition,
          checkpointHash: fx.checkpointHash,
          cloud: cloudWithoutAdmission,
          keyring: noKeyring,
          onUnavailable: () => undefined,
        })
      ).rejects.toThrow();

      const identityDir = join(
        getLodyDataDir(),
        'e2ee',
        createHash('sha256').update('account').digest('hex'),
        'workspace'
      );
      const runtimeDir = join(identityDir, 'runtime', materialTransport(prepared1));
      expect(existsSync(join(runtimeDir, 'history.sqlite'))).toBe(false);
      expect(existsSync(join(runtimeDir, 'ledger-pin.sqlite'))).toBe(false);
      expect(existsSync(join(identityDir, 'activation.json'))).toBe(false);

      const secondApprover = await execute(
        Effect.gen(function* () {
          const secondCustody = yield* makeNodeE2eeCustody({
            directory: join(fixtureDir, 'second-approver'),
            wrapper,
          });
          const dev = yield* secondCustody.createDevice(fx.genesis);
          return {
            deviceId: hex(dev.deviceId),
            signingPublicKey: hex(dev.ledgerSigner.keyBundle.signingPublicKey),
          };
        })
      );
      const session2 = 'd4'.repeat(16);
      const prepared2 = await prepareCliE2eeMachineLegacy({
        machineId: 'machine-guard',
        accountId: 'account',
        workspaceId: 'workspace',
        genesisHash: fx.genesisHex,
        approverDeviceId: secondApprover.deviceId,
        approverSigningPublicKey: secondApprover.signingPublicKey,
        checkpointPosition: 0,
        checkpointHash: fx.genesisHex,
        membershipId: hex(fx.membershipId.toBytes()),
        pairingSessionId: session2,
        keyring: noKeyring,
      });
      if ('superseded' in prepared2) throw new Error('unexpected superseded');
      const retainedAnchor = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const journal = yield* openMachinePairingJournal(identityDir);
            return (yield* journal.retained(session2)).anchor;
          })
        )
      );
      expect(retainedAnchor).toEqual({
        checkpointPosition: fx.checkpointPosition,
        checkpointHash: fx.checkpointHash,
      });

      const stateDigest = Result.getOrThrow(Bytes.stateDigest(fx.archive.stateDigest));
      const encodedSource = makeCliLedgerJoinSource({
        workspaceId: 'workspace',
        genesisHex: fx.genesisHex,
        credential: 'cred-1',
        cloud: {
          getHistory: cloudWithoutAdmission.getHistory,
          snapshotRoutes: {
            origin: 'https://synthetic.convex.site',
            fetch: async () =>
              new Response(new Uint8Array(fx.archive.manifestBytes), {
                status: 200,
                headers: {
                  'content-encoding': 'gzip',
                  'content-length': String(fx.archive.manifestBytes.byteLength),
                },
              }),
          },
        },
      });
      const encodedResult = await Effect.runPromise(
        Effect.result(encodedSource.readSnapshot(stateDigest, 130 * 4096))
      );
      expect(Result.isFailure(encodedResult)).toBe(true);
      if (Result.isFailure(encodedResult)) {
        expect((encodedResult.failure.cause as { code?: string })?.code).toBe('encoded');
      }

      const missingLenSource = makeCliLedgerJoinSource({
        workspaceId: 'workspace',
        genesisHex: fx.genesisHex,
        credential: 'cred-1',
        cloud: {
          getHistory: cloudWithoutAdmission.getHistory,
          snapshotRoutes: {
            origin: 'https://synthetic.convex.site',
            fetch: async () =>
              new Response(new Uint8Array(fx.archive.manifestBytes), { status: 200 }),
          },
        },
      });
      const missingLenResult = await Effect.runPromise(
        Effect.result(missingLenSource.readSnapshot(stateDigest, 130 * 4096))
      );
      expect(Result.isFailure(missingLenResult)).toBe(true);
      if (Result.isFailure(missingLenResult)) {
        expect((missingLenResult.failure.cause as { code?: string })?.code).toBe('missing-length');
      }

      const revokedSource = makeCliLedgerJoinSource({
        workspaceId: 'workspace',
        genesisHex: fx.genesisHex,
        credential: 'cred-1',
        cloud: {
          getHistory: cloudWithoutAdmission.getHistory,
          snapshotRoutes: {
            origin: 'https://synthetic.convex.site',
            fetch: async () =>
              new Response(JSON.stringify({ code: 'e2ee_device_revoked' }), {
                status: 403,
                headers: { 'content-type': 'application/json' },
              }),
          },
        },
      });
      const revokedResult = await Effect.runPromise(
        Effect.result(revokedSource.readSnapshot(stateDigest, 130 * 4096))
      );
      expect(Result.isFailure(revokedResult)).toBe(true);
      if (Result.isFailure(revokedResult)) {
        expect(revokedResult.failure.cause).toMatchObject({
          code: 'refused',
          detail: 'e2ee_device_revoked',
        });
      }

      const oversizeSource = makeCliLedgerJoinSource({
        workspaceId: 'workspace',
        genesisHex: fx.genesisHex,
        credential: 'cred-1',
        cloud: {
          getHistory: cloudWithoutAdmission.getHistory,
          snapshotRoutes: {
            origin: 'https://synthetic.convex.site',
            fetch: fetchMock,
          },
        },
      });
      const oversizeResult = await Effect.runPromise(
        Effect.result(
          oversizeSource.readSnapshot(stateDigest, fx.archive.snapshotBytes.byteLength - 1)
        )
      );
      expect(Result.isFailure(oversizeResult)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('persists upgrade-required across prefix rollback, pre-confirms genesis before pinning, recovers interrupted checkpoint commits, enforces strict suffix paging, reuses snapshot budget across retries, scales feed budget above 64 MiB, and validates approverSigningPublicKey echo', async () => {
    const fixtureDir = await mkdtemp(join(tmpdir(), 'cli-e2ee-5c3a-review-fx-'));
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-5c3a-review-'));
    vi.stubEnv('LODY_DATA_DIR', directory);
    try {
      const { existsSync } = await import('node:fs');
      const { cliFeedBudget } = await import('../src/lib/e2ee/runtime');
      const { validateCliE2eePairingIntentLegacy } =
        await import('../src/lib/e2ee/workspace-legacy');
      const oversizedOrigin = {
        kind: 'checkpoint' as const,
        checkpoint: {
          offset: 'p1:workspace:130:tail:0',
          join: {
            genesis: Result.getOrThrow(Bytes.genesisHash(new Uint8Array(32).fill(1))),
            position: 129,
            checkpointHash: Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(2))),
            checkpointRecord: new Uint8Array([1]),
            snapshot: new Uint8Array(1),
            budget: 80 * 1024 * 1024,
          },
        },
      };
      const sized = cliFeedBudget(oversizedOrigin);
      expect(sized.budget.maxBytes).toBe(80 * 1024 * 1024 + 64 * 1024 * 1024);
      expect(
        sized.origin.kind === 'checkpoint' ? sized.origin.checkpoint.suffixBudget?.maxBytes : 0
      ).toBe(64 * 1024 * 1024);

      await execute(
        Effect.gen(function* () {
          const fx = yield* buildCheckpointFixture(fixtureDir);
          const { fetchMock } = makeSnapshotFetch(fx.archive);

          const genDir = yield* Effect.promise(() =>
            mkdtemp(join(tmpdir(), 'cli-e2ee-5c3a-genesis-pin-'))
          );
          try {
            vi.stubEnv('LODY_DATA_DIR', genDir);
            const genSession = 'e1'.repeat(16);
            const genPrepared = yield* Effect.promise(() =>
              prepareCliE2eeMachineLegacy({
                machineId: 'machine-gen',
                accountId: 'account',
                workspaceId: 'workspace-gen',
                genesisHash: fx.genesisHex,
                approverDeviceId: hex(fx.owner.deviceId),
                approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
                checkpointPosition: 0,
                checkpointHash: fx.genesisHex,
                membershipId: hex(fx.membershipId.toBytes()),
                pairingSessionId: genSession,
                keyring: noKeyring,
              })
            );
            if ('superseded' in genPrepared) throw new Error('unexpected superseded');
            const wrongKey = hex(new Uint8Array(97).fill(9));
            yield* Effect.promise(() =>
              expect(
                validateCliE2eePairingIntentLegacy({
                  accountId: 'account',
                  workspaceId: 'workspace-gen',
                  genesisHash: fx.genesisHex,
                  machineId: 'machine-gen',
                  pairingSessionId: genSession,
                  approverDeviceId: hex(fx.owner.deviceId),
                  approverSigningPublicKey: wrongKey,
                  deviceId: genPrepared.deviceId,
                  checkpointPosition: 0,
                  checkpointHash: fx.genesisHex,
                })
              ).rejects.toThrow('e2ee_binding_conflict')
            );
            const genCloud = {
              getHistory: async (input: Parameters<CloudE2eePort['getHistory']>[0]) => {
                const start = input.fromIndex ?? 0;
                const end = Math.min(fx.records.length, start + (input.limit ?? fx.records.length));
                return {
                  ...page(fx.records.slice(0, 3), start, Math.min(3, end)),
                  workspaceId: 'workspace-gen',
                  genesisHash: fx.genesisHex,
                };
              },
              getContentToken: async () => {
                throw new Error('unused');
              },
              mailboxCall: async () => ({ items: [], next: null }),
            } as CloudE2eePort;
            yield* Effect.promise(() =>
              expect(
                activateCliE2eeWorkspaceLegacy({
                  accountId: 'account',
                  workspaceId: 'workspace-gen',
                  genesisHash: fx.genesisHex,
                  pairingSessionId: genSession,
                  approverDeviceId: hex(fx.owner.deviceId),
                  approverSigningPublicKey: wrongKey,
                  expectedDeviceId: genPrepared.deviceId,
                  checkpointPosition: 0,
                  checkpointHash: fx.genesisHex,
                  cloud: genCloud,
                  keyring: noKeyring,
                  onUnavailable: () => undefined,
                })
              ).rejects.toThrow('e2ee_binding_conflict')
            );
            yield* Effect.promise(() =>
              expect(
                activateCliE2eeWorkspaceLegacy({
                  accountId: 'account',
                  workspaceId: 'workspace-gen',
                  genesisHash: fx.genesisHex,
                  pairingSessionId: genSession,
                  approverDeviceId: hex(fx.owner.deviceId),
                  approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
                  expectedDeviceId: genPrepared.deviceId,
                  checkpointPosition: 0,
                  checkpointHash: fx.genesisHex,
                  cloud: genCloud,
                  keyring: noKeyring,
                  onUnavailable: () => undefined,
                })
              ).rejects.toThrow()
            );
            const genIdentity = join(
              getLodyDataDir(),
              'e2ee',
              createHash('sha256').update('account').digest('hex'),
              'workspace-gen'
            );
            const genRuntime = join(genIdentity, 'runtime', materialTransport(genPrepared));
            expect(existsSync(join(genRuntime, 'ledger-pin.sqlite'))).toBe(false);
            expect(existsSync(join(genRuntime, 'history.sqlite'))).toBe(false);
            expect(existsSync(join(genIdentity, 'activation.json'))).toBe(false);
          } finally {
            yield* Effect.promise(() => rm(genDir, { recursive: true, force: true }));
          }

          vi.stubEnv('LODY_DATA_DIR', directory);
          const session = 'f2'.repeat(16);
          const prepared = yield* Effect.promise(() =>
            prepareCliE2eeMachineLegacy({
              machineId: 'machine-upgrade',
              accountId: 'account',
              workspaceId: 'workspace',
              genesisHash: fx.genesisHex,
              approverDeviceId: hex(fx.owner.deviceId),
              approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
              checkpointPosition: fx.checkpointPosition,
              checkpointHash: fx.checkpointHash,
              membershipId: hex(fx.membershipId.toBytes()),
              pairingSessionId: session,
              keyring: noKeyring,
            })
          );
          if ('superseded' in prepared) throw new Error('unexpected superseded');
          const admitRecord = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(
                fx.view,
                fx.owner.publicKey,
                machineAdmissionFromMaterial(prepared, 'machine-upgrade')
              )
            ),
            fx.owner
          );
          const admittedRecords = [...fx.records, admitRecord];
          const admittedView = Result.getOrThrow(
            extendLedger(fx.view, [admitRecord], {
              length: admittedRecords.length,
              head: hashRecordBytes(admitRecord),
            })
          );
          const capBody = [hashRecordBytes(admitRecord).toBytes(), fx.owner.deviceId, [9, [3]]];
          const capSig = yield* fx.owner.ledgerSigner.signControl(
            new TextEncoder().encode('lody-e2ee/sig/v2\0'),
            Result.getOrThrow(encodeCbor(capBody))
          );
          const unsupportedCap = Result.getOrThrow(encodeCbor([capBody, capSig]));
          const upgradedRecords = [...admittedRecords, unsupportedCap];
          const envelope = yield* prepareEpochEnvelope({
            context: {
              genesis: fx.genesis,
              epoch: admittedView.inspectState().epoch.number,
              sender: Result.getOrThrow(Bytes.deviceId(fx.owner.deviceId)),
              recipient: Result.getOrThrow(
                Bytes.deviceId(new Uint8Array(Buffer.from(prepared.deviceId, 'hex')))
              ),
            },
            key: Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(20))),
            signer: fx.owner.ledgerSigner,
            ledger: () => Effect.succeed(admittedView),
          });
          let chunkFetches = 0;
          const countingFetch: typeof fetch = async (input, init) => {
            const url =
              typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.includes('/chunks/')) chunkFetches++;
            return fetchMock(input, init);
          };
          const makeCloud = (
            historyFn: CloudE2eePort['getHistory'],
            fetchImpl: typeof fetch = countingFetch
          ) =>
            ({
              getHistory: historyFn,
              getContentToken: async () => {
                throw new Error('unused');
              },
              mailboxCall: async (
                method: keyof E2eeMailboxRequests,
                input: E2eeMailboxRequests[keyof E2eeMailboxRequests]
              ) => {
                if (method === 'fetch') {
                  return {
                    items: [
                      { sender: hex(fx.owner.ledgerSigner.deviceId), frameHex: hex(envelope) },
                    ],
                    next: null,
                  };
                }
                if (method === 'status') {
                  return {
                    ...(input as E2eeMailboxRequests['status']).slot,
                    revision: 0,
                    status: 'EnvelopeStored',
                  };
                }
                return null;
              },
              completeMachinePairing: async () => undefined,
              snapshotRoutes: {
                origin: 'https://synthetic.convex.site',
                fetch: fetchImpl,
              },
            }) as CloudE2eePort;

          let emptyCalls = 0;
          yield* Effect.promise(() =>
            expect(
              activateCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                pairingSessionId: session,
                approverDeviceId: hex(fx.owner.deviceId),
                approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
                expectedDeviceId: prepared.deviceId,
                checkpointPosition: fx.checkpointPosition,
                checkpointHash: fx.checkpointHash,
                cloud: makeCloud(async (input) => {
                  const start = input.fromIndex ?? 0;
                  if (start === 129) {
                    return {
                      ...page(admittedRecords, 129, 130),
                      workspaceId: 'workspace',
                      genesisHash: fx.genesisHex,
                    };
                  }
                  emptyCalls++;
                  return {
                    ...page(admittedRecords, start, start),
                    nextCursor: 'loop-cursor',
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            ).rejects.toThrow('e2ee_binding_conflict')
          );
          expect(emptyCalls).toBe(1);
          const fetchesAfterFirst = chunkFetches;
          expect(fetchesAfterFirst).toBeGreaterThan(0);

          yield* Effect.promise(() =>
            expect(
              activateCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                pairingSessionId: session,
                approverDeviceId: hex(fx.owner.deviceId),
                approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
                expectedDeviceId: prepared.deviceId,
                checkpointPosition: fx.checkpointPosition,
                checkpointHash: fx.checkpointHash,
                cloud: makeCloud(async (input) => {
                  const start = input.fromIndex ?? 0;
                  if (start === 129) {
                    return {
                      ...page(admittedRecords, 129, 130),
                      workspaceId: 'workspace',
                      genesisHash: fx.genesisHex,
                    };
                  }
                  return {
                    ...page(admittedRecords, start, start),
                    nextCursor: null,
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            ).rejects.toThrow('e2ee_binding_conflict')
          );
          expect(chunkFetches).toBe(fetchesAfterFirst);

          let upgradeNotices = 0;
          yield* Effect.promise(() =>
            expect(
              activateCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                pairingSessionId: session,
                approverDeviceId: hex(fx.owner.deviceId),
                approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
                expectedDeviceId: prepared.deviceId,
                checkpointPosition: fx.checkpointPosition,
                checkpointHash: fx.checkpointHash,
                cloud: makeCloud(async (input) => {
                  const start = input.fromIndex ?? 0;
                  const end = Math.min(
                    upgradedRecords.length,
                    start + (input.limit ?? upgradedRecords.length)
                  );
                  return {
                    ...page(upgradedRecords, start, end),
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }),
                keyring: noKeyring,
                onUnavailable: () => undefined,
                onUpgradeRequired: () => {
                  upgradeNotices++;
                },
              })
            ).rejects.toThrow('e2ee_upgrade_required')
          );
          expect(upgradeNotices).toBe(1);
          const identityDir = join(
            getLodyDataDir(),
            'e2ee',
            createHash('sha256').update('account').digest('hex'),
            'workspace'
          );
          expect(existsSync(join(identityDir, 'upgrade-halts.sqlite'))).toBe(true);
          expect(existsSync(join(identityDir, 'activation.json'))).toBe(false);

          yield* Effect.promise(() =>
            expect(
              activateCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                pairingSessionId: session,
                approverDeviceId: hex(fx.owner.deviceId),
                approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
                expectedDeviceId: prepared.deviceId,
                checkpointPosition: fx.checkpointPosition,
                checkpointHash: fx.checkpointHash,
                cloud: makeCloud(async (input) => {
                  const start = input.fromIndex ?? 0;
                  const end = Math.min(
                    admittedRecords.length,
                    start + (input.limit ?? admittedRecords.length)
                  );
                  return {
                    ...page(admittedRecords, start, end),
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            ).rejects.toThrow('e2ee_upgrade_required')
          );
          expect(existsSync(join(identityDir, 'activation.json'))).toBe(false);

          for (const suffix of ['', '-wal', '-shm']) {
            yield* Effect.promise(() =>
              rm(join(identityDir, `upgrade-halts.sqlite${suffix}`), { force: true })
            );
          }
          const fullCloud = makeCloud(async (input) => {
            const start = input.fromIndex ?? 0;
            const end = Math.min(
              admittedRecords.length,
              start + (input.limit ?? admittedRecords.length)
            );
            return {
              ...page(admittedRecords, start, end),
              workspaceId: 'workspace',
              genesisHash: fx.genesisHex,
            };
          });
          yield* Effect.promise(() =>
            activateCliE2eeWorkspaceLegacy({
              accountId: 'account',
              workspaceId: 'workspace',
              genesisHash: fx.genesisHex,
              pairingSessionId: session,
              approverDeviceId: hex(fx.owner.deviceId),
              approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
              expectedDeviceId: prepared.deviceId,
              checkpointPosition: fx.checkpointPosition,
              checkpointHash: fx.checkpointHash,
              cloud: fullCloud,
              keyring: noKeyring,
              onUnavailable: () => undefined,
            })
          );
          const runtimeDir = join(identityDir, 'runtime', materialTransport(prepared));
          const histDb = new DatabaseSync(join(runtimeDir, 'history.sqlite'));
          histDb.prepare('UPDATE cache SET origin=NULL WHERE id=1').run();
          histDb.close();
          yield* Effect.promise(() => rm(join(identityDir, 'activation.json')));
          yield* Effect.promise(() =>
            activateCliE2eeWorkspaceLegacy({
              accountId: 'account',
              workspaceId: 'workspace',
              genesisHash: fx.genesisHex,
              pairingSessionId: session,
              approverDeviceId: hex(fx.owner.deviceId),
              approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
              expectedDeviceId: prepared.deviceId,
              checkpointPosition: fx.checkpointPosition,
              checkpointHash: fx.checkpointHash,
              cloud: fullCloud,
              keyring: noKeyring,
              onUnavailable: () => undefined,
            })
          );
          expect(existsSync(join(identityDir, 'activation.json'))).toBe(true);
        })
      );
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('keeps multiple upgrade-required stops including newer manifest, checks admission on formal pin, binds pairing confirmation to tip, preserves read-start stamp, persists snapshot budget across restart, and stores retained origin in BLOB chunks', async () => {
    const fixtureDir = await mkdtemp(join(tmpdir(), 'cli-e2ee-5c3a-r2-fx-'));
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-5c3a-r2-'));
    vi.stubEnv('LODY_DATA_DIR', directory);
    try {
      const { existsSync, readdirSync } = await import('node:fs');
      const { exportVerifiedState } = await import('@lody/e2ee-core/protocol');
      const { loadRetainedOrigin, saveRetainedOrigin } = await import('../src/lib/e2ee/runtime');
      const { clearPersistedSnapshotDownloads, makeCliLedgerJoinSource } =
        await import('../src/lib/e2ee/join-source');

      await execute(
        Effect.gen(function* () {
          const fx = yield* buildCheckpointFixture(fixtureDir);
          const { fetchMock } = makeSnapshotFetch(fx.archive);

          const blobDb = new DatabaseSync(join(directory, 'origin-blob-test.sqlite'));
          try {
            blobDb.exec(
              "CREATE TABLE cache(id INTEGER PRIMARY KEY CHECK(id=1),name TEXT NOT NULL,origin TEXT); CREATE TABLE origin_chunks(chunk_index INTEGER PRIMARY KEY,data BLOB NOT NULL); INSERT INTO cache(id,name) VALUES(1,'ledger-feed.sqlite');"
            );
            const exported = Result.getOrThrow(exportVerifiedState(fx.view));
            const retained = {
              kind: 'retained' as const,
              state: exported,
              offset: 'p1:workspace:130:tail:0',
            };
            saveRetainedOrigin(blobDb, retained, 256);
            const cacheRow = blobDb.prepare('SELECT origin FROM cache WHERE id=1').get() as {
              origin: string;
            };
            const meta = JSON.parse(cacheRow.origin) as { v: number; chunkCount: number };
            expect(meta.v).toBe(2);
            expect(meta.chunkCount).toBeGreaterThan(1);
            expect(cacheRow.origin.length).toBeLessThan(512);
            const reloaded = loadRetainedOrigin(blobDb, cacheRow.origin);
            expect(hex(reloaded.state.bytes)).toBe(hex(exported.bytes));
          } finally {
            blobDb.close();
          }

          const stateDigest = Result.getOrThrow(Bytes.stateDigest(fx.archive.stateDigest));
          const restartDir = join(directory, 'restart-budget');
          let restartChunkCalls = 0;
          const failFirstChunkFetch: typeof fetch = async (input, init) => {
            const url =
              typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.includes('/chunks/')) {
              restartChunkCalls++;
              return new Response(new Uint8Array(fx.archive.chunks[0]!.byteLength + 1), {
                status: 200,
                headers: { 'content-length': String(fx.archive.chunks[0]!.byteLength + 1) },
              });
            }
            return fetchMock(input, init);
          };
          const source1 = makeCliLedgerJoinSource({
            workspaceId: 'workspace',
            genesisHex: fx.genesisHex,
            credential: 'cred-1',
            persistence: { directory: restartDir, pairingSessionId: 'aa'.repeat(16) },
            cloud: {
              getHistory: async () => {
                throw new Error('unused');
              },
              snapshotRoutes: {
                origin: 'https://synthetic.convex.site',
                fetch: failFirstChunkFetch,
              },
            },
          });
          const r1 = yield* Effect.result(
            source1.readSnapshot(stateDigest, fx.archive.snapshotBytes.byteLength)
          );
          expect(Result.isFailure(r1)).toBe(true);
          const callsAfterProcess1 = restartChunkCalls;
          expect(callsAfterProcess1).toBe(1);

          const source2 = makeCliLedgerJoinSource({
            workspaceId: 'workspace',
            genesisHex: fx.genesisHex,
            credential: 'cred-1',
            persistence: { directory: restartDir, pairingSessionId: 'aa'.repeat(16) },
            cloud: {
              getHistory: async () => {
                throw new Error('unused');
              },
              snapshotRoutes: {
                origin: 'https://synthetic.convex.site',
                fetch: failFirstChunkFetch,
              },
            },
          });
          const r2 = yield* Effect.result(
            source2.readSnapshot(stateDigest, fx.archive.snapshotBytes.byteLength)
          );
          expect(Result.isFailure(r2)).toBe(true);
          expect(restartChunkCalls).toBe(callsAfterProcess1);
          clearPersistedSnapshotDownloads(restartDir, 'aa'.repeat(16));

          const session = 'f3'.repeat(16);
          const prepared = yield* Effect.promise(() =>
            prepareCliE2eeMachineLegacy({
              machineId: 'machine-r2',
              accountId: 'account',
              workspaceId: 'workspace',
              genesisHash: fx.genesisHex,
              approverDeviceId: hex(fx.owner.deviceId),
              approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
              checkpointPosition: fx.checkpointPosition,
              checkpointHash: fx.checkpointHash,
              membershipId: hex(fx.membershipId.toBytes()),
              pairingSessionId: session,
              keyring: noKeyring,
            })
          );
          if ('superseded' in prepared) throw new Error('unexpected superseded');
          const admitRecord = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(
                fx.view,
                fx.owner.publicKey,
                machineAdmissionFromMaterial(prepared, 'machine-r2')
              )
            ),
            fx.owner
          );
          const admittedRecords = [...fx.records, admitRecord];
          const admittedView = Result.getOrThrow(
            extendLedger(fx.view, [admitRecord], {
              length: admittedRecords.length,
              head: hashRecordBytes(admitRecord),
            })
          );
          const capBody = [hashRecordBytes(admitRecord).toBytes(), fx.owner.deviceId, [9, [3]]];
          const capSig = yield* fx.owner.ledgerSigner.signControl(
            new TextEncoder().encode('lody-e2ee/sig/v2\0'),
            Result.getOrThrow(encodeCbor(capBody))
          );
          const unsupportedCap = Result.getOrThrow(encodeCbor([capBody, capSig]));
          const upgradedRecords = [...admittedRecords, unsupportedCap];

          const newerManifestBytes = Result.getOrThrow(
            encodeCbor([99, fx.archive.stateDigest, 1, 1, []])
          );
          const newerManifestFetch: typeof fetch = async (input, init) => {
            const url =
              typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith('/manifest')) {
              return new Response(new Uint8Array(newerManifestBytes), {
                status: 200,
                headers: { 'content-length': String(newerManifestBytes.byteLength) },
              });
            }
            return fetchMock(input, init);
          };
          const envelope = yield* prepareEpochEnvelope({
            context: {
              genesis: fx.genesis,
              epoch: admittedView.inspectState().epoch.number,
              sender: Result.getOrThrow(Bytes.deviceId(fx.owner.deviceId)),
              recipient: Result.getOrThrow(
                Bytes.deviceId(new Uint8Array(Buffer.from(prepared.deviceId, 'hex')))
              ),
            },
            key: Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(20))),
            signer: fx.owner.ledgerSigner,
            ledger: () => Effect.succeed(admittedView),
          });
          const makeCloud = (historyFn: CloudE2eePort['getHistory'], fetchImpl: typeof fetch) =>
            ({
              getHistory: historyFn,
              getContentToken: async () => {
                throw new Error('unused');
              },
              mailboxCall: async (
                method: keyof E2eeMailboxRequests,
                input: E2eeMailboxRequests[keyof E2eeMailboxRequests]
              ) => {
                if (method === 'fetch') {
                  return {
                    items: [
                      { sender: hex(fx.owner.ledgerSigner.deviceId), frameHex: hex(envelope) },
                    ],
                    next: null,
                  };
                }
                if (method === 'status') {
                  return {
                    ...(input as E2eeMailboxRequests['status']).slot,
                    revision: 0,
                    status: 'EnvelopeStored',
                  };
                }
                return null;
              },
              completeMachinePairing: async () => undefined,
              snapshotRoutes: { origin: 'https://synthetic.convex.site', fetch: fetchImpl },
            }) as CloudE2eePort;

          yield* Effect.promise(() =>
            expect(
              activateCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                pairingSessionId: session,
                approverDeviceId: hex(fx.owner.deviceId),
                approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
                expectedDeviceId: prepared.deviceId,
                checkpointPosition: fx.checkpointPosition,
                checkpointHash: fx.checkpointHash,
                cloud: makeCloud(async (input) => {
                  const start = input.fromIndex ?? 0;
                  const end = Math.min(
                    admittedRecords.length,
                    start + (input.limit ?? admittedRecords.length)
                  );
                  return {
                    ...page(admittedRecords, start, end),
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }, newerManifestFetch),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            ).rejects.toThrow('e2ee_upgrade_required')
          );

          yield* Effect.promise(() =>
            expect(
              activateCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                pairingSessionId: session,
                approverDeviceId: hex(fx.owner.deviceId),
                approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
                expectedDeviceId: prepared.deviceId,
                checkpointPosition: fx.checkpointPosition,
                checkpointHash: fx.checkpointHash,
                cloud: makeCloud(async (input) => {
                  const start = input.fromIndex ?? 0;
                  const end = Math.min(
                    upgradedRecords.length,
                    start + (input.limit ?? upgradedRecords.length)
                  );
                  return {
                    ...page(upgradedRecords, start, end),
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }, fetchMock),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            ).rejects.toThrow('e2ee_upgrade_required')
          );

          const identityDir = join(
            getLodyDataDir(),
            'e2ee',
            createHash('sha256').update('account').digest('hex'),
            'workspace'
          );
          const { readUpgradeRequiredStops } = yield* Effect.promise(
            () => import('../src/lib/e2ee/workspace-legacy')
          );
          const stops = readUpgradeRequiredStops(identityDir, fx.genesisHex);
          expect(stops).toHaveLength(2);
          expect(stops.map((s) => s.position)).toEqual([129, 131]);
          expect(stops[0]!.requiredVersion).toBe(99);

          yield* Effect.promise(() =>
            expect(
              activateCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                pairingSessionId: session,
                approverDeviceId: hex(fx.owner.deviceId),
                approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
                expectedDeviceId: prepared.deviceId,
                checkpointPosition: fx.checkpointPosition,
                checkpointHash: fx.checkpointHash,
                cloud: makeCloud(async (input) => {
                  const start = input.fromIndex ?? 0;
                  const end = Math.min(
                    admittedRecords.length,
                    start + (input.limit ?? admittedRecords.length)
                  );
                  return {
                    ...page(admittedRecords, start, end),
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }, fetchMock),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            ).rejects.toThrow('e2ee_upgrade_required')
          );

          for (const suffix of ['', '-wal', '-shm']) {
            yield* Effect.promise(() =>
              rm(join(identityDir, `upgrade-halts.sqlite${suffix}`), { force: true })
            );
          }
          let confirmedStamp: { wall: number; monotonic: bigint } | undefined;
          let historyResolvedMonotonic = 0n;
          const promoted = yield* Effect.promise(() =>
            activateAndPromoteCliE2eeWorkspaceLegacy({
              accountId: 'account',
              workspaceId: 'workspace',
              genesisHash: fx.genesisHex,
              pairingSessionId: session,
              approverDeviceId: hex(fx.owner.deviceId),
              approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
              expectedDeviceId: prepared.deviceId,
              checkpointPosition: fx.checkpointPosition,
              checkpointHash: fx.checkpointHash,
              cloud: makeCloud(async (input) => {
                const start = input.fromIndex ?? 0;
                const end = Math.min(
                  admittedRecords.length,
                  start + (input.limit ?? admittedRecords.length)
                );
                historyResolvedMonotonic = process.hrtime.bigint();
                return {
                  ...page(admittedRecords, start, end),
                  workspaceId: 'workspace',
                  genesisHash: fx.genesisHex,
                };
              }, fetchMock),
              keyring: noKeyring,
              onUnavailable: () => undefined,
              onAuthorityConfirmed: (stamp) => {
                confirmedStamp = stamp;
              },
            })
          );
          try {
            expect(confirmedStamp).toBeDefined();
            expect(confirmedStamp!.monotonic <= historyResolvedMonotonic).toBe(true);
            expect(
              readdirSync(identityDir).some((name) => name.startsWith('pairing-suffix-'))
            ).toBe(false);
          } finally {
            yield* Effect.promise(() => promoted.close());
          }

          const haltsDb = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
          haltsDb.exec(
            'CREATE TABLE IF NOT EXISTS upgrade_halts(genesis_hash TEXT NOT NULL, position INTEGER NOT NULL, head_hash TEXT NOT NULL, required_version INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(genesis_hash, position, head_hash, required_version))'
          );
          haltsDb
            .prepare(
              'INSERT INTO upgrade_halts(genesis_hash, position, head_hash, required_version) VALUES(?,?,?,?)'
            )
            .run(fx.genesisHex, fx.checkpointPosition, fx.checkpointHash, 7);
          haltsDb.close();
          let peerCancelNotices = 0;
          const reopenedAfterHalt = yield* Effect.promise(() =>
            openCliE2eeWorkspaceLegacy({
              accountId: 'account',
              workspaceId: 'workspace',
              genesisHash: fx.genesisHex,
              cloud: makeCloud(async (input) => {
                const start = input.fromIndex ?? 0;
                const end = Math.min(
                  admittedRecords.length,
                  start + (input.limit ?? admittedRecords.length)
                );
                return {
                  ...page(admittedRecords, start, end),
                  workspaceId: 'workspace',
                  genesisHash: fx.genesisHex,
                };
              }, fetchMock),
              keyring: noKeyring,
              onUnavailable: () => undefined,
              onUpgradeRequired: () => {
                peerCancelNotices++;
              },
            })
          );
          try {
            expect(readUpgradeRequiredStops(identityDir, fx.genesisHex)).toHaveLength(0);
            expect((yield* Effect.promise(() => reopenedAfterHalt.status())).upgradeRequired).toBe(
              null
            );
            const activeGrant = yield* reopenedAfterHalt.authorizeExecution(
              'workspace',
              hex(fx.owner.publicKey.toBytes())
            );
            expect(activeGrant._tag).toBe('Authorized');
            if (activeGrant._tag === 'Authorized') {
              expect(activeGrant.isCurrent()).toBe(true);
            }
            const resolvedContent = reopenedAfterHalt.content.resolve({
              kind: 'doc',
              docId: 'peer-halt',
            });
            expect(resolvedContent.mode).toBe('protected');
            if (resolvedContent.mode !== 'protected') {
              throw new Error('Expected protected content mode');
            }
            const validDocInput = {
              context: {
                protocol: 'loro-streams-crdt-payload-protection',
                version: 2,
                kind: 'update_batch',
              } as const,
              plaintext: new TextEncoder().encode('peer-halt-doc-edit'),
              additionalData: () => new Uint8Array([7]),
            };
            const sealedBeforeHalt = yield* Effect.promise(() =>
              resolvedContent.config.provider.seal(validDocInput)
            );
            expect(sealedBeforeHalt).toHaveProperty('sealed');
            const peerHaltsDb = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
            peerHaltsDb
              .prepare(
                'INSERT INTO upgrade_halts(genesis_hash, position, head_hash, required_version, required_capabilities) VALUES(?,?,?,?,?)'
              )
              .run(fx.genesisHex, fx.checkpointPosition, fx.checkpointHash, 99, '');
            peerHaltsDb.close();
            if (activeGrant._tag === 'Authorized') {
              expect(activeGrant.isCurrent()).toBe(false);
            }
            expect(peerCancelNotices).toBe(1);
            expect((yield* Effect.promise(() => reopenedAfterHalt.status())).upgradeRequired).toBe(
              fx.checkpointPosition
            );
            const deniedByPeerHalt = yield* reopenedAfterHalt.authorizeExecution(
              'workspace',
              hex(fx.owner.publicKey.toBytes())
            );
            expect(deniedByPeerHalt).toMatchObject({
              _tag: 'Denied',
              reason: 'e2ee_upgrade_required',
            });
            yield* Effect.promise(() =>
              expect(resolvedContent.config.provider.seal(validDocInput)).rejects.toThrow()
            );
            yield* Effect.promise(() =>
              expect(
                reopenedAfterHalt.requestFeature({
                  type: 'list-sessions',
                  timeoutMs: 1_000,
                } as never)
              ).rejects.toThrow()
            );
            const clearFirstHaltDb = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
            clearFirstHaltDb
              .prepare('DELETE FROM upgrade_halts WHERE genesis_hash=?')
              .run(fx.genesisHex);
            clearFirstHaltDb.close();
            const activeGrant2 = yield* reopenedAfterHalt.authorizeExecution(
              'workspace',
              hex(fx.owner.publicKey.toBytes())
            );
            expect(activeGrant2._tag).toBe('Authorized');
            if (activeGrant2._tag === 'Authorized') {
              expect(activeGrant2.isCurrent()).toBe(true);
            }
            const peerHaltsDb2 = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
            peerHaltsDb2
              .prepare(
                'INSERT INTO upgrade_halts(genesis_hash, position, head_hash, required_version, required_capabilities) VALUES(?,?,?,?,?)'
              )
              .run(fx.genesisHex, fx.checkpointPosition, fx.checkpointHash, 99, '');
            peerHaltsDb2.close();
            if (activeGrant2._tag === 'Authorized') {
              expect(activeGrant2.isCurrent()).toBe(false);
            }
            expect(peerCancelNotices).toBe(2);
            const clearSecondHaltDb = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
            clearSecondHaltDb
              .prepare('DELETE FROM upgrade_halts WHERE genesis_hash=?')
              .run(fx.genesisHex);
            clearSecondHaltDb.close();
            const activeGrant3 = yield* reopenedAfterHalt.authorizeExecution(
              'workspace',
              hex(fx.owner.publicKey.toBytes())
            );
            expect(activeGrant3._tag).toBe('Authorized');
            if (activeGrant3._tag === 'Authorized') {
              expect(activeGrant3.isCurrent()).toBe(true);
            }
            const pinOnlyDir = join(identityDir, 'runtime', materialTransport(prepared));
            const pinOnlyHaltDb = new DatabaseSync(join(pinOnlyDir, 'ledger-pin.sqlite'));
            pinOnlyHaltDb.exec(
              'CREATE TABLE IF NOT EXISTS upgrade_halts(position INTEGER NOT NULL,head BLOB NOT NULL CHECK(length(head)=32),PRIMARY KEY(position,head))'
            );
            pinOnlyHaltDb
              .prepare('INSERT OR IGNORE INTO upgrade_halts(position,head) VALUES(?,?)')
              .run(fx.checkpointPosition, Buffer.from(fx.checkpointHash, 'hex'));
            pinOnlyHaltDb.close();
            if (activeGrant3._tag === 'Authorized') {
              expect(activeGrant3.isCurrent()).toBe(false);
            }
            expect(peerCancelNotices).toBe(3);
            const cleanPinOnlyDb = new DatabaseSync(join(pinOnlyDir, 'ledger-pin.sqlite'));
            cleanPinOnlyDb.prepare('DELETE FROM upgrade_halts').run();
            cleanPinOnlyDb.close();
          } finally {
            yield* Effect.promise(() => reopenedAfterHalt.close());
          }
          for (const suffix of ['', '-wal', '-shm']) {
            yield* Effect.promise(() =>
              rm(join(identityDir, `upgrade-halts.sqlite${suffix}`), { force: true })
            );
          }

          let simulatedExternalHalt: number | null = null;
          const admittedState = admittedView.inspectState();
          const ownerDeviceInfo = admittedState.devices.get(hex(fx.owner.deviceId))!;
          const ownerMembershipHex = hex(ownerDeviceInfo.membershipId.toBytes());
          const memberEntry = [...admittedState.devices.values()].find(
            (d) =>
              hex(d.membershipId.toBytes()) !== ownerMembershipHex &&
              admittedState.members.has(hex(d.membershipId.toBytes())) &&
              d.kind !== 'recovery'
          )!;
          const memberDeviceKeyHex = transportKeyHex(memberEntry);
          const memberReadGate = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: 'cred-1',
            cloud: makeCloud(async (input) => {
              const start = input.fromIndex ?? 0;
              return {
                ...page(admittedRecords, start, admittedRecords.length),
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
              };
            }, fetchMock),
            sessionSharing: () => Effect.succeed({ allowed: true, isCurrent: () => true }),
            runtime: {
              status: () =>
                Effect.succeed({
                  writeEpoch: 0,
                  length: admittedView.length,
                  headHash: hex(admittedView.head.toBytes()),
                  position: `p1:workspace:${admittedView.length}:0`,
                  epoch: 0,
                  rotationRequired: false,
                  hasCurrentKey: true,
                  devicePublicKey: materialTransport(prepared),
                  deviceId: prepared.deviceId,
                  membershipId: ownerMembershipHex,
                  protection: 'local',
                  upgradeRequired: simulatedExternalHalt,
                }),
              ingest: () =>
                Effect.succeed({
                  writeEpoch: 0,
                  length: admittedView.length,
                  headHash: hex(admittedView.head.toBytes()),
                  position: `p1:workspace:${admittedView.length}:0`,
                  epoch: 0,
                  rotationRequired: false,
                  hasCurrentKey: true,
                  devicePublicKey: materialTransport(prepared),
                  deviceId: prepared.deviceId,
                  membershipId: ownerMembershipHex,
                  protection: 'local',
                  upgradeRequired: simulatedExternalHalt,
                }),
              executionLedger: () => Effect.succeed(admittedView),
              executionGeneration: () => 1,
              upgradeRequired: () => Effect.succeed(simulatedExternalHalt),
              hasExternalUpgradeHalt: () => simulatedExternalHalt !== null,
            },
          });
          const readGrant = yield* memberReadGate.authorizeSessionRead(
            'workspace',
            memberDeviceKeyHex,
            'shared-session'
          );
          expect(readGrant._tag === 'Authorized' ? 'Authorized' : readGrant.reason).toBe(
            'Authorized'
          );
          if (readGrant._tag === 'Authorized') {
            expect(readGrant.isCurrent?.()).toBe(true);
            simulatedExternalHalt = fx.checkpointPosition;
            expect(readGrant.isCurrent?.()).toBe(false);
          }
          let deliveredAcks = 0;
          let claimCalls = 0;
          let offerCalls = 0;
          let rpcGrantCurrent = true;
          let dropDuringRetain = true;
          let storedResponse: Uint8Array | null = null;
          let claimedOnce = false;
          const rpcReceiver = makeEncryptedRpcReceiver({
            workspaceId: 'workspace',
            genesis: fx.genesisHex,
            machineId: prepared.deviceId,
            native: {
              openDispatch: () =>
                Effect.succeed({
                  requestId: 'req-halt',
                  requesterDevice: hex(fx.owner.publicKey.toBytes()),
                  expiresAt: Date.now() + 60_000,
                  frame: new Uint8Array([1]),
                  args: { userTurnId: 'turn-1' },
                }),
              retainIncoming: () =>
                Effect.sync(() => {
                  if (dropDuringRetain) {
                    dropDuringRetain = false;
                    rpcGrantCurrent = false;
                  }
                }),
              sealAck: () => Effect.succeed(new Uint8Array([2])),
              responseStream: () => 'resp',
            } as never,
            journal: () =>
              ({
                receive: () => undefined,
                readResponse: () => storedResponse,
                claim: () => {
                  claimCalls++;
                  if (claimedOnce) return { state: 'existing' };
                  claimedOnce = true;
                  return { state: 'claimed', permit: {} };
                },
                retainResponse: (_permit: unknown, entry: { frame: Uint8Array }) => {
                  storedResponse = entry.frame;
                  return entry.frame;
                },
              }) as never,
            authorize: () =>
              Effect.succeed({
                _tag: 'Authorized' as const,
                isCurrent: () => rpcGrantCurrent,
              }),
            isOpen: () => true,
            offer: async () => {
              offerCalls++;
              rpcGrantCurrent = false;
              return { accepted: true } as never;
            },
          });
          yield* rpcReceiver(
            { id: 'req-halt', frame: '01' },
            {
              deliver: async () => {
                deliveredAcks++;
              },
            }
          );
          expect(claimCalls).toBe(0);
          expect(offerCalls).toBe(0);
          expect(deliveredAcks).toBe(0);
          rpcGrantCurrent = true;
          yield* rpcReceiver(
            { id: 'req-halt', frame: '01' },
            {
              deliver: async () => {
                deliveredAcks++;
              },
            }
          );
          expect(claimCalls).toBe(1);
          expect(offerCalls).toBe(1);
          expect(deliveredAcks).toBe(0);
          rpcGrantCurrent = true;
          yield* rpcReceiver(
            { id: 'req-halt', frame: '01' },
            {
              deliver: async () => {
                deliveredAcks++;
              },
            }
          );
          expect(offerCalls).toBe(1);
          expect(deliveredAcks).toBe(1);

          const { attachNativeEncryptedWorkspace } = yield* Effect.promise(
            () => import('@lody/shared/node/native-encrypted-workspace')
          );
          const { isNativeNamespaceReceiveHalted, onNativeNamespaceReceiveHalt } =
            yield* Effect.promise(() => import('@lody/shared/node/native-repo'));
          let receiveHaltCallbacks = 0;
          let holdSealingCalls = 0;
          let removeRemoteCalls = 0;
          let lastSnapshotEnabled: boolean | undefined;
          let configureRemoteCalls = 0;
          let registeredGetToken:
            | ((args: {
                rejectedToken?: string;
              }) => Promise<{ token: string; expiresInMs: number }>)
            | undefined;
          const inFlightSync = Promise.withResolvers<{ mayWrite: boolean }>();
          let syncAttempt = 0;
          const fakeNativeClient = {
            setSnapshotPolicy: async (_ws: string, policy: { enabled: boolean }) => {
              lastSnapshotEnabled = policy.enabled;
            },
            setLiveTransport: async () => undefined,
            configureRemote: async () => {
              configureRemoteCalls++;
            },
            removeRemote: async () => {
              removeRemoteCalls++;
            },
            createRoom: async () => undefined,
            beginFlockChangesSubscription: () => ({
              ready: Promise.resolve(),
              handle: { release: async () => ({ status: 'acknowledged' }) },
            }),
            subscribeRemoteStatus: async () => ({ unsubscribe: async () => undefined }),
            onConnectionStateChange: () => () => undefined,
            keyringHoldSealing: async () => {
              holdSealingCalls++;
            },
            setAuthToken: async () => undefined,
            registerAuthProvider: async (config: {
              getToken: (args: {
                rejectedToken?: string;
              }) => Promise<{ token: string; expiresInMs: number }>;
            }) => {
              registeredGetToken = config.getToken;
            },
            getRemoteStatus: async () => [],
            flockBatch: async () => undefined,
            subscribeAuthErrors: async () => ({ unsubscribe: async () => undefined }),
          };
          const attachedNative = yield* Effect.promise(() =>
            attachNativeEncryptedWorkspace({
              client: fakeNativeClient as never,
              workspaceId: 'workspace',
              genesisHash: fx.genesisHex,
              writer: 'writer-1',
              contentToken: async () => ({
                token: 'tok-1',
                bucketId: 'bucket-1',
                gatewayBaseUrl: 'https://synthetic.convex.site',
                expiresIn: 600,
              }),
              syncKeyring: () => {
                syncAttempt++;
                return syncAttempt === 2
                  ? inFlightSync.promise
                  : Promise.resolve({ mayWrite: true });
              },
              pendingWipe: {
                read: async () => false,
                write: async () => undefined,
                clear: async () => undefined,
              },
              identities: {
                record: async () => undefined,
                list: async () => ['writer-1'],
                decideRevocation: async () => false,
                clear: async () => undefined,
              },
            })
          );
          expect(lastSnapshotEnabled).toBe(true);
          expect(configureRemoteCalls).toBe(1);
          const unsubReceiveHalt = onNativeNamespaceReceiveHalt(
            fakeNativeClient as never,
            'workspace',
            () => {
              receiveHaltCallbacks++;
            }
          );
          const refreshFlight = attachedNative.refresh();
          yield* Effect.promise(() => attachedNative.haltSealing());
          unsubReceiveHalt();
          expect(holdSealingCalls).toBeGreaterThanOrEqual(1);
          expect(removeRemoteCalls).toBe(0);
          expect(lastSnapshotEnabled).toBe(true);
          expect(receiveHaltCallbacks).toBeGreaterThanOrEqual(1);
          expect(isNativeNamespaceReceiveHalted(fakeNativeClient as never, 'workspace')).toBe(true);
          expect(isNativeNamespaceReceiveHalted(fakeNativeClient as never, 'other-workspace')).toBe(
            false
          );
          yield* Effect.promise(() =>
            expect(registeredGetToken!({})).rejects.toThrow('native_content_token_unavailable')
          );
          inFlightSync.resolve({ mayWrite: true });
          yield* Effect.promise(() => refreshFlight);
          expect(isNativeNamespaceReceiveHalted(fakeNativeClient as never, 'workspace')).toBe(true);
          yield* Effect.promise(() => attachedNative.refresh());
          expect(isNativeNamespaceReceiveHalted(fakeNativeClient as never, 'workspace')).toBe(
            false
          );
          const recoveredToken = yield* Effect.promise(() => registeredGetToken!({}));
          expect(recoveredToken.token).toBe('tok-1');
          attachedNative.close();

          const {
            observeFlockRegisters,
            observeLoroDoc,
            observeLoroPaths,
            pullNativeRooms,
            setNativeNamespaceReceiveHalted,
            setNativeNamespaceRemote,
            syncNativeColdRooms,
          } = yield* Effect.promise(() => import('@lody/shared/node/native-repo'));
          let obsSubscribes = 0;
          let obsReleases = 0;
          let obsSyncRoomsCalls = 0;
          let failFirstObsRelease = true;
          const docCallbacks: Array<(u: unknown) => void> = [];
          const flockCallbacks: Array<(u: unknown) => void> = [];
          const pathCallbacks: Array<(u: unknown) => void> = [];
          const obsClient = {
            connectionState: 'connected',
            whenConnected: async () => undefined,
            onConnectionStateChange: () => () => undefined,
            syncRooms: async () => {
              obsSyncRoomsCalls++;
              return { blockedRooms: 0 };
            },
            beginLoroUpdatesSubscription: (
              _ns: string,
              _r: unknown,
              onUpdate: (u: unknown) => void
            ) => {
              obsSubscribes++;
              docCallbacks.push(onUpdate);
              queueMicrotask(() => onUpdate({ kind: 'snapshot', roomTxId: obsSubscribes }));
              return {
                ready: Promise.resolve(),
                handle: {
                  release: async () => {
                    obsReleases++;
                    if (failFirstObsRelease) {
                      failFirstObsRelease = false;
                      throw new Error('release_busy');
                    }
                    return { status: 'acknowledged' };
                  },
                  whenVisible: async () => undefined,
                },
              };
            },
            exportLoroRaw: async () => ({ bytes: new Uint8Array([1, 2]), roomTxId: obsSubscribes }),
            beginFlockChangesSubscription: (
              _ns: string,
              _r: unknown,
              _p: unknown,
              onUpdate: (u: unknown) => void
            ) => {
              obsSubscribes++;
              flockCallbacks.push(onUpdate);
              queueMicrotask(() => onUpdate({ kind: 'snapshot', roomTxId: obsSubscribes }));
              return {
                ready: Promise.resolve(),
                handle: {
                  release: async () => {
                    obsReleases++;
                    return { status: 'acknowledged' };
                  },
                  whenVisible: async () => undefined,
                },
              };
            },
            exportFlockRaw: async () => ({
              bytes: new Uint8Array([3, 4]),
              roomTxId: obsSubscribes,
            }),
            beginLoroPathsSubscription: (
              _ns: string,
              _r: unknown,
              onUpdate: (u: unknown) => void
            ) => {
              obsSubscribes++;
              pathCallbacks.push(onUpdate);
              queueMicrotask(() => onUpdate({ kind: 'snapshot', roomTxId: obsSubscribes }));
              return {
                ready: Promise.resolve(),
                handle: {
                  release: async () => {
                    obsReleases++;
                    return { status: 'acknowledged' };
                  },
                  whenVisible: async () => undefined,
                },
              };
            },
          };
          const docEvents: string[] = [];
          const flockEvents: string[] = [];
          const pathEvents: string[] = [];
          const resumedAll = Promise.withResolvers<void>();
          const checkResumed = () => {
            if (docEvents.length >= 2 && flockEvents.length >= 2 && pathEvents.length >= 2) {
              resumedAll.resolve();
            }
          };
          const obsDoc = observeLoroDoc(
            obsClient as never,
            'workspace',
            { kind: 'loro_doc', id: 'd1' },
            (e) => {
              docEvents.push(e.kind);
              checkResumed();
            }
          );
          const obsFlock = observeFlockRegisters(
            obsClient as never,
            'workspace',
            { kind: 'flock', id: 'f1' },
            (e) => {
              flockEvents.push(e.kind);
              checkResumed();
            }
          );
          const obsPaths = observeLoroPaths(
            obsClient as never,
            'workspace',
            { kind: 'loro_doc', id: 'p1' },
            (e) => {
              pathEvents.push(e.kind);
              checkResumed();
            }
          );
          yield* Effect.promise(() => Promise.all([obsDoc.ready, obsFlock.ready, obsPaths.ready]));
          expect(obsSubscribes).toBe(3);
          expect(docEvents).toEqual(['snapshot']);
          expect(flockEvents).toEqual(['snapshot']);
          expect(pathEvents).toEqual(['reset']);
          setNativeNamespaceRemote(obsClient as never, 'workspace', 'r1');
          yield* Effect.promise(() =>
            expect(
              setNativeNamespaceReceiveHalted(obsClient as never, 'workspace', true)
            ).rejects.toThrow('release_busy')
          );
          yield* Effect.promise(() =>
            syncNativeColdRooms(obsClient as never, 'workspace', [{ kind: 'loro_doc', id: 'd1' }])
          );
          const pullWhileHalted = yield* Effect.promise(() =>
            pullNativeRooms(obsClient as never, 'workspace', [{ kind: 'loro_doc', id: 'd1' }])
          );
          expect(pullWhileHalted).toBe(false);
          expect(obsSyncRoomsCalls).toBe(0);
          yield* Effect.promise(() =>
            setNativeNamespaceReceiveHalted(obsClient as never, 'workspace', true)
          );
          expect(obsReleases).toBe(4);
          setNativeNamespaceRemote(obsClient as never, 'workspace', undefined);
          docCallbacks[0]!({ kind: 'changes', updates: [new Uint8Array([9])], txId: 99 });
          flockCallbacks[0]!({ kind: 'changes', registers: [{ key: ['a'] }], txId: 99 });
          pathCallbacks[0]!({ kind: 'changes', changes: [{ path: ['a'] }], txId: 99 });
          expect(docEvents).toEqual(['snapshot']);
          expect(flockEvents).toEqual(['snapshot']);
          expect(pathEvents).toEqual(['reset']);
          yield* Effect.promise(() =>
            setNativeNamespaceReceiveHalted(obsClient as never, 'workspace', false)
          );
          yield* Effect.promise(() => resumedAll.promise);
          expect(obsSubscribes).toBe(6);
          expect(docEvents).toEqual(['snapshot', 'snapshot']);
          expect(flockEvents).toEqual(['snapshot', 'snapshot']);
          expect(pathEvents).toEqual(['reset', 'reset']);
          yield* Effect.promise(() =>
            Promise.all([obsDoc.release(), obsFlock.release(), obsPaths.release()])
          );

          const { createNativeRemoteHistoryPort } = yield* Effect.promise(
            () => import('@lody/shared/node/native-docs')
          );
          const coldPullGate = Promise.withResolvers<void>();
          let coldReadDocCalls = 0;
          const coldReadClient = {
            connectionState: 'connected',
            createRoom: async () => undefined,
            setRoomSchema: async () => undefined,
            syncRooms: async () => {
              await coldPullGate.promise;
              return { blockedRooms: 0 };
            },
            readDoc: async () => {
              coldReadDocCalls++;
              return { value: { secret: 'after-halt' }, roomTxId: 2 };
            },
          };
          setNativeNamespaceRemote(coldReadClient as never, 'workspace-cold', 'r1');
          const coldPort = createNativeRemoteHistoryPort(
            coldReadClient as never,
            'workspace-cold',
            'session-cold'
          );
          const coldReadFlight = coldPort.readPathAt(['history']);
          yield* Effect.promise(() =>
            setNativeNamespaceReceiveHalted(coldReadClient as never, 'workspace-cold', true)
          );
          coldPullGate.resolve();
          yield* Effect.promise(() =>
            expect(coldReadFlight).rejects.toThrow('e2ee_upgrade_required')
          );
          expect(coldReadDocCalls).toBe(0);
          setNativeNamespaceRemote(coldReadClient as never, 'workspace-cold', undefined);

          let interestReleaseAttempts = 0;
          let failInterestReleaseOnce = true;
          const subStatusGate = Promise.withResolvers<void>();
          let liveRoomSubCount = 0;
          let earlyHandle: Awaited<ReturnType<typeof attachNativeEncryptedWorkspace>> | undefined;
          let holdGateForGen: ReturnType<typeof Promise.withResolvers<void>> | null = null;
          const r14Client = {
            connectionState: 'connected',
            setSnapshotPolicy: async () => undefined,
            setLiveTransport: async () => undefined,
            configureRemote: async () => undefined,
            removeRemote: async () => undefined,
            createRoom: async () => undefined,
            beginFlockChangesSubscription: () => {
              liveRoomSubCount++;
              return {
                ready: Promise.resolve(),
                handle: {
                  release: async () => {
                    interestReleaseAttempts++;
                    if (failInterestReleaseOnce) {
                      failInterestReleaseOnce = false;
                      throw new Error('interest_release_busy');
                    }
                    return { status: 'acknowledged' };
                  },
                },
              };
            },
            subscribeRemoteStatus: async () => {
              await subStatusGate.promise;
              return { unsubscribe: async () => undefined };
            },
            onConnectionStateChange: () => () => undefined,
            keyringHoldSealing: async () => {
              if (holdGateForGen) await holdGateForGen.promise;
            },
            setAuthToken: async () => undefined,
            registerAuthProvider: async () => undefined,
            getRemoteStatus: async () => [],
            flockBatch: async () => undefined,
            subscribeAuthErrors: async () => ({ unsubscribe: async () => undefined }),
          };
          const r14AttachOpts = {
            client: r14Client as never,
            workspaceId: 'workspace-r14',
            genesisHash: fx.genesisHex,
            writer: 'writer-r14',
            contentToken: async () => ({
              token: 'tok-r14',
              bucketId: 'bucket-r14',
              gatewayBaseUrl: 'https://synthetic.convex.site',
              expiresIn: 600,
            }),
            syncKeyring: async () => ({ mayWrite: true }),
            pendingWipe: {
              read: async () => false,
              write: async () => undefined,
              clear: async () => undefined,
            },
            identities: {
              record: async () => undefined,
              list: async () => ['writer-r14'],
              decideRevocation: async () => false,
              clear: async () => undefined,
            },
            onOpenPending: () => undefined,
          };
          const earlyHandleReady =
            Promise.withResolvers<Awaited<ReturnType<typeof attachNativeEncryptedWorkspace>>>();
          const r14AttachFlight = attachNativeEncryptedWorkspace({
            ...r14AttachOpts,
            onHandleCreated: (h) => {
              earlyHandle = h;
              earlyHandleReady.resolve(h);
            },
          });
          yield* Effect.promise(() => earlyHandleReady.promise);
          expect(earlyHandle).toBeDefined();
          subStatusGate.resolve();
          const r14Handle = yield* Effect.promise(() => r14AttachFlight);
          yield* Effect.promise(() =>
            expect(r14Handle.haltSealing()).rejects.toThrow('interest_release_busy')
          );
          yield* Effect.promise(() => r14Handle.haltSealing());
          expect(liveRoomSubCount).toBeGreaterThan(0);
          expect(interestReleaseAttempts).toBe(liveRoomSubCount + 1);

          holdGateForGen = Promise.withResolvers<void>();
          const staleHaltFlight = r14Handle.haltSealing();
          const recoveredAttachFlight = attachNativeEncryptedWorkspace({
            ...r14AttachOpts,
            onOpenPending: undefined,
          });
          holdGateForGen.resolve();
          holdGateForGen = null;
          yield* Effect.promise(() => staleHaltFlight);
          const recoveredR14Handle = yield* Effect.promise(() => recoveredAttachFlight);
          expect(isNativeNamespaceReceiveHalted(r14Client as never, 'workspace-r14')).toBe(false);
          r14Handle.close();
          recoveredR14Handle.close();

          let r17CreateCalls = 0;
          const r17Room2Gate = Promise.withResolvers<void>();
          const r17Room1Subbed = Promise.withResolvers<void>();
          let r17Room1Released = 0;
          let r17ConnListener:
            | ((state: 'connected' | 'reconnecting' | 'closed') => void)
            | undefined;
          const r17SubCounts = new Map<string, number>();
          const r17OnUpdates = new Map<string, (u: { kind: string }) => void>();
          let r17ReleaseMode: 'ack' | 'fail' | 'disconnected' = 'ack';
          const r17Client = {
            connectionState: 'connected' as 'connected' | 'reconnecting' | 'closed',
            setSnapshotPolicy: async () => undefined,
            setLiveTransport: async () => undefined,
            configureRemote: async () => undefined,
            removeRemote: async () => undefined,
            createRoom: async (_ws: string, room: { kind: string; id: string }) => {
              if (room.id === 'lody-migrations') return;
              r17CreateCalls++;
              if (r17CreateCalls === 2) await r17Room2Gate.promise;
            },
            beginFlockChangesSubscription: (
              _ws: string,
              room: { kind: string; id: string },
              _prefix: unknown,
              onUpdate: (u: { kind: string }) => void
            ) => {
              const key = `${room.kind}:${room.id}`;
              r17SubCounts.set(key, (r17SubCounts.get(key) ?? 0) + 1);
              r17OnUpdates.set(key, onUpdate);
              if (r17SubCounts.size === 1) r17Room1Subbed.resolve();
              return {
                ready: Promise.resolve(),
                handle: {
                  release: async () => {
                    if (key === [...r17SubCounts.keys()][0]) r17Room1Released++;
                    if (r17ReleaseMode === 'fail') throw new Error('release_fail_online');
                    if (r17ReleaseMode === 'disconnected') return { status: 'disconnected' };
                    return { status: 'acknowledged' };
                  },
                },
              };
            },
            subscribeRemoteStatus: async () => ({ unsubscribe: async () => undefined }),
            onConnectionStateChange: (
              cb: (state: 'connected' | 'reconnecting' | 'closed') => void
            ) => {
              r17ConnListener = cb;
              return () => undefined;
            },
            keyringHoldSealing: async () => undefined,
            setAuthToken: async () => undefined,
            registerAuthProvider: async () => undefined,
            getRemoteStatus: async () => [],
            flockBatch: async () => undefined,
            subscribeAuthErrors: async () => ({ unsubscribe: async () => undefined }),
          };
          const r17Handle = yield* Effect.promise(() =>
            attachNativeEncryptedWorkspace({
              ...r14AttachOpts,
              client: r17Client as never,
              workspaceId: 'workspace-r17',
              writer: 'writer-r17',
              onOpenPending: undefined,
            })
          );
          yield* Effect.promise(() => r17Room1Subbed.promise);
          yield* Effect.promise(() => r17Handle.haltSealing());
          expect(r17Room1Released).toBe(1);
          expect(r17SubCounts.size).toBe(1);
          r17Room2Gate.resolve();
          yield* Effect.promise(() => r17Handle.refresh());
          const countsAfterRefresh = new Map(r17SubCounts);
          expect(countsAfterRefresh.size).toBeGreaterThan(1);
          yield* Effect.promise(() => r17Handle.refresh());
          expect(r17SubCounts).toEqual(countsAfterRefresh);
          const firstRoomKey = [...r17OnUpdates.keys()][0]!;
          r17OnUpdates.get(firstRoomKey)!({ kind: 'gap' });
          yield* Effect.promise(() => Promise.resolve());
          yield* Effect.promise(() => r17Handle.refresh());
          expect(r17SubCounts.get(firstRoomKey)).toBe(
            (countsAfterRefresh.get(firstRoomKey) ?? 0) + 1
          );
          for (const [k, v] of countsAfterRefresh) {
            if (k !== firstRoomKey) expect(r17SubCounts.get(k)).toBe(v);
          }
          r17ReleaseMode = 'fail';
          yield* Effect.promise(() =>
            expect(r17Handle.haltSealing()).rejects.toThrow('release_fail_online')
          );
          r17Client.connectionState = 'reconnecting';
          r17ConnListener?.('reconnecting');
          r17Client.connectionState = 'connected';
          yield* Effect.promise(() =>
            expect(r17Handle.haltSealing()).rejects.toThrow('release_fail_online')
          );
          r17ReleaseMode = 'disconnected';
          yield* Effect.promise(() => r17Handle.haltSealing());
          r17Handle.close();

          let tokenGate: ReturnType<
            typeof Promise.withResolvers<{
              token: string;
              bucketId: string;
              gatewayBaseUrl: string;
              expiresIn: number;
            }>
          > | null = null;
          const haltOrder: string[] = [];
          let staleConfigureRemoteCalls = 0;
          let failNextHoldSealing = false;
          let externalAttachHalted = false;
          const raceClient = {
            setSnapshotPolicy: async () => undefined,
            setLiveTransport: async () => undefined,
            configureRemote: async () => {
              staleConfigureRemoteCalls++;
            },
            removeRemote: async () => undefined,
            createRoom: async () => undefined,
            beginFlockChangesSubscription: () => ({
              ready: Promise.resolve(),
              handle: {
                release: async () => {
                  haltOrder.push('releaseInterest');
                  return { status: 'acknowledged' };
                },
              },
            }),
            subscribeRemoteStatus: async () => ({ unsubscribe: async () => undefined }),
            onConnectionStateChange: () => () => undefined,
            keyringHoldSealing: async () => {
              if (failNextHoldSealing) {
                failNextHoldSealing = false;
                throw new Error('hold_sealing_failed');
              }
              haltOrder.push('holdSealing');
            },
            setAuthToken: async () => undefined,
            registerAuthProvider: async () => undefined,
            getRemoteStatus: async () => [],
            flockBatch: async () => undefined,
            subscribeAuthErrors: async () => ({ unsubscribe: async () => undefined }),
          };
          tokenGate = Promise.withResolvers();
          const initialAttachFlight = attachNativeEncryptedWorkspace({
            client: raceClient as never,
            workspaceId: 'workspace-race',
            genesisHash: fx.genesisHex,
            writer: 'writer-race',
            isHalted: () => externalAttachHalted,
            contentToken: () => {
              if (tokenGate) return tokenGate.promise;
              return Promise.resolve({
                token: 'tok-race',
                bucketId: 'bucket-race',
                gatewayBaseUrl: 'https://synthetic.convex.site',
                expiresIn: 600,
              });
            },
            syncKeyring: async () => ({ mayWrite: true }),
            pendingWipe: {
              read: async () => false,
              write: async () => undefined,
              clear: async () => undefined,
            },
            identities: {
              record: async () => undefined,
              list: async () => ['writer-race'],
              decideRevocation: async () => false,
              clear: async () => undefined,
            },
          });
          externalAttachHalted = true;
          tokenGate.resolve({
            token: 'tok-initial-halted',
            bucketId: 'bucket-race',
            gatewayBaseUrl: 'https://synthetic.convex.site',
            expiresIn: 600,
          });
          const raceNative = yield* Effect.promise(() => initialAttachFlight);
          expect(staleConfigureRemoteCalls).toBe(0);
          expect(haltOrder[0]).toBe('holdSealing');
          failNextHoldSealing = true;
          yield* Effect.promise(() =>
            expect(raceNative.haltSealing()).rejects.toThrow('hold_sealing_failed')
          );
          externalAttachHalted = false;
          tokenGate = null;
          yield* Effect.promise(() => raceNative.refresh());
          expect(staleConfigureRemoteCalls).toBe(1);
          raceNative.close();

          let crossConnOffers = 0;
          let crossConnDelivered = 0;
          let crossConnSealOk = false;
          let crossConnPendingAck: string | null = null;
          let crossConnSavedResponse: Uint8Array | null = null;
          let crossConnClaimed = false;
          const sharedCrossConnJournal = {
            receive: () => undefined,
            readResponse: () => crossConnSavedResponse,
            claim: () => {
              if (crossConnClaimed) return { state: 'existing' };
              crossConnClaimed = true;
              return { state: 'claimed', permit: {} };
            },
            retainPendingAck: (_permit: unknown, ackJson: string) => {
              crossConnPendingAck = ackJson;
            },
            readPendingAck: () => crossConnPendingAck,
            retainResponseForPendingAck: (_req: unknown, frame: Uint8Array) => {
              crossConnSavedResponse = frame;
              crossConnPendingAck = null;
              return frame;
            },
            retainResponse: (_permit: unknown, entry: { frame: Uint8Array }) => {
              crossConnSavedResponse = entry.frame;
              crossConnPendingAck = null;
              return entry.frame;
            },
          };
          const makeCrossConnReceiver = () =>
            makeEncryptedRpcReceiver({
              workspaceId: 'workspace',
              genesis: fx.genesisHex,
              machineId: prepared.deviceId,
              native: {
                openDispatch: () =>
                  Effect.succeed({
                    requestId: 'req-cross-conn',
                    requesterDevice: hex(fx.owner.publicKey.toBytes()),
                    expiresAt: Date.now() + 60_000,
                    frame: new Uint8Array([1]),
                    args: { userTurnId: 'turn-cross' },
                  }),
                retainIncoming: () => Effect.void,
                sealAck: () =>
                  crossConnSealOk
                    ? Effect.succeed(new Uint8Array([9]))
                    : Effect.fail(new Error('e2ee_upgrade_required')),
                responseStream: () => 'resp',
              } as never,
              journal: () => sharedCrossConnJournal as never,
              authorize: () =>
                Effect.succeed({ _tag: 'Authorized' as const, isCurrent: () => true }),
              isOpen: () => true,
              offer: async () => {
                crossConnOffers++;
                return { accepted: true } as never;
              },
            });
          yield* makeCrossConnReceiver()(
            { id: 'req-cross-conn', frame: '01' },
            {
              deliver: async () => {
                crossConnDelivered++;
              },
            }
          );
          expect(crossConnOffers).toBe(1);
          expect(crossConnDelivered).toBe(0);
          crossConnSealOk = true;
          yield* makeCrossConnReceiver()(
            { id: 'req-cross-conn', frame: '01' },
            {
              deliver: async () => {
                crossConnDelivered++;
              },
            }
          );
          expect(crossConnOffers).toBe(1);
          expect(crossConnDelivered).toBe(1);

          let transientPersistFailures = 1;
          let transientSealOk = false;
          let transientOffers = 0;
          let transientDelivered = 0;
          let transientSaved: Uint8Array | null = null;
          let transientMemAck: string | null = null;
          let transientClaimed = false;
          const sharedTransientJournal = {
            receive: () => undefined,
            readResponse: () => transientSaved,
            readPendingAck: () => transientMemAck,
            hasPendingAckCapacity: () => true,
            claim: () => {
              if (transientClaimed) return { state: 'existing' };
              transientClaimed = true;
              return { state: 'claimed', permit: {} };
            },
            retainPendingAck: (_permit: unknown, ackJson: string) => {
              transientMemAck = ackJson;
              if (transientPersistFailures > 0) {
                transientPersistFailures--;
                throw new Error('sqlite_busy');
              }
            },
            retainResponseForPendingAck: (_req: unknown, frame: Uint8Array) => {
              transientSaved = frame;
              transientMemAck = null;
              return frame;
            },
            retainResponse: (_permit: unknown, entry: { frame: Uint8Array }) => {
              transientSaved = entry.frame;
              transientMemAck = null;
              return entry.frame;
            },
          };
          const makeTransientReceiver = () =>
            makeEncryptedRpcReceiver({
              workspaceId: 'workspace',
              genesis: fx.genesisHex,
              machineId: prepared.deviceId,
              native: {
                openDispatch: () =>
                  Effect.succeed({
                    requestId: 'req-transient-persist',
                    requesterDevice: hex(fx.owner.publicKey.toBytes()),
                    expiresAt: Date.now() + 60_000,
                    frame: new Uint8Array([1]),
                    args: { userTurnId: 'turn-transient' },
                  }),
                retainIncoming: () => Effect.void,
                sealAck: () =>
                  transientSealOk
                    ? Effect.succeed(new Uint8Array([7]))
                    : Effect.fail(new Error('e2ee_upgrade_required')),
                responseStream: () => 'resp',
              } as never,
              journal: () => sharedTransientJournal as never,
              authorize: () =>
                Effect.succeed({ _tag: 'Authorized' as const, isCurrent: () => true }),
              isOpen: () => true,
              offer: async () => {
                transientOffers++;
                return { accepted: true } as never;
              },
            });
          yield* makeTransientReceiver()(
            { id: 'req-transient-persist', frame: '01' },
            {
              deliver: async () => {
                transientDelivered++;
              },
            }
          );
          expect(transientOffers).toBe(1);
          expect(transientDelivered).toBe(0);
          transientSealOk = true;
          yield* makeTransientReceiver()(
            { id: 'req-transient-persist', frame: '01' },
            {
              deliver: async () => {
                transientDelivered++;
              },
            }
          );
          expect(transientOffers).toBe(1);
          expect(transientDelivered).toBe(1);

          const extraValidRecord = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(admittedView, fx.owner.publicKey, {
                _tag: 'DeclareCapabilities',
                capabilities: [1, 2],
              })
            ),
            fx.owner
          );
          const extraValidView = Result.getOrThrow(
            extendLedger(admittedView, [extraValidRecord], {
              length: admittedView.length + 1,
              head: hashRecordBytes(extraValidRecord),
            })
          );
          const extraValidRecord2 = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(extraValidView, fx.owner.publicKey, {
                _tag: 'DeclareCapabilities',
                capabilities: [1, 2],
              })
            ),
            fx.owner
          );
          const newCapBody = [hashRecordBytes(admitRecord).toBytes(), fx.owner.deviceId, [9, [3]]];
          const newCapSig = yield* fx.owner.ledgerSigner.signControl(
            new TextEncoder().encode('lody-e2ee/sig/v2\0'),
            Result.getOrThrow(encodeCbor(newCapBody))
          );
          const unsupportedCapRecord = Result.getOrThrow(encodeCbor([newCapBody, newCapSig]));
          const forkedExtraRecord = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(admittedView, fx.owner.publicKey, {
                _tag: 'DeclareCapabilities',
                capabilities: [1],
              })
            ),
            fx.owner
          );
          const recordsWithTwoExtra = [...admittedRecords, extraValidRecord, extraValidRecord2];
          const recordsWithUnsupportedCap = [...admittedRecords, unsupportedCapRecord];
          const recordsWithFork = [...admittedRecords, forkedExtraRecord];
          const extraHash2 = hashRecordBytes(extraValidRecord2);
          const extraHash2Hex = hex(extraHash2.toBytes());
          const unsupportedCapHashHex = hex(hashRecordBytes(unsupportedCapRecord).toBytes());
          const catchupHaltsDb = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
          catchupHaltsDb.exec(
            "CREATE TABLE IF NOT EXISTS upgrade_halts(genesis_hash TEXT NOT NULL, position INTEGER NOT NULL, head_hash TEXT NOT NULL, required_version INTEGER NOT NULL DEFAULT 0, required_capabilities TEXT NOT NULL DEFAULT '', PRIMARY KEY(genesis_hash, position, head_hash, required_version, required_capabilities))"
          );
          catchupHaltsDb
            .prepare(
              'INSERT INTO upgrade_halts(genesis_hash, position, head_hash, required_version, required_capabilities) VALUES(?,?,?,?,?)'
            )
            .run(fx.genesisHex, 132, extraHash2Hex, 0, '');
          catchupHaltsDb.close();
          const runtimeDirForBoth = join(identityDir, 'runtime', materialTransport(prepared));
          const pinHaltsDb = new DatabaseSync(join(runtimeDirForBoth, 'ledger-pin.sqlite'));
          pinHaltsDb.exec(
            'CREATE TABLE IF NOT EXISTS upgrade_halts(position INTEGER NOT NULL,head BLOB NOT NULL CHECK(length(head)=32),PRIMARY KEY(position,head))'
          );
          pinHaltsDb
            .prepare('INSERT OR IGNORE INTO upgrade_halts(position,head) VALUES(?,?)')
            .run(132, extraHash2.toBytes());
          pinHaltsDb.close();
          yield* Effect.promise(() =>
            expect(
              openCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                cloud: makeCloud(async (input) => {
                  const start = input.fromIndex ?? 0;
                  const end = Math.min(
                    recordsWithUnsupportedCap.length,
                    start + (input.limit ?? recordsWithUnsupportedCap.length)
                  );
                  return {
                    ...page(recordsWithUnsupportedCap, start, end),
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }, fetchMock),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            ).rejects.toThrow('e2ee_upgrade_required')
          );
          expect(readUpgradeRequiredStops(identityDir, fx.genesisHex)).toContainEqual(
            expect.objectContaining({ position: 131, headHash: unsupportedCapHashHex })
          );
          const cleanNewStopDb = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
          cleanNewStopDb
            .prepare('DELETE FROM upgrade_halts WHERE genesis_hash=? AND position=131')
            .run(fx.genesisHex);
          cleanNewStopDb.close();
          yield* Effect.promise(() =>
            expect(
              openCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                cloud: makeCloud(async (input) => {
                  const start = input.fromIndex ?? 0;
                  const end = Math.min(
                    recordsWithFork.length,
                    start + (input.limit ?? recordsWithFork.length)
                  );
                  return {
                    ...page(recordsWithFork, start, end),
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }, fetchMock),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            ).rejects.toThrow('e2ee_upgrade_required')
          );
          const pinCheckDb = new DatabaseSync(join(runtimeDirForBoth, 'ledger-pin.sqlite'));
          const pinBeforeRecovery = pinCheckDb
            .prepare('SELECT count FROM ledger_pin WHERE id=1')
            .get() as { count: number };
          pinCheckDb.close();
          expect(pinBeforeRecovery.count).toBe(131);
          const historyCheckDb = new DatabaseSync(join(runtimeDirForBoth, 'history.sqlite'));
          const historyMaxBeforeRecovery = historyCheckDb
            .prepare('SELECT MAX(position) AS maxPos FROM records')
            .get() as { maxPos: number };
          historyCheckDb.close();
          expect(historyMaxBeforeRecovery.maxPos).toBe(130);
          let injectedRecordConflict = false;
          yield* Effect.promise(() =>
            expect(
              openCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                cloud: makeCloud(async (input) => {
                  const start = input.cursor === 'page-2' ? 132 : (input.fromIndex ?? 0);
                  const end = Math.min(recordsWithTwoExtra.length, start + 1);
                  if (!injectedRecordConflict && start === 131) {
                    injectedRecordConflict = true;
                    const conflictDb = new DatabaseSync(join(runtimeDirForBoth, 'history.sqlite'));
                    conflictDb
                      .prepare('INSERT INTO records(position,record,locator) VALUES(?,?,?)')
                      .run(131, forkedExtraRecord, 'p1:workspace:132:conflict');
                    conflictDb.close();
                  }
                  return {
                    ...page(recordsWithTwoExtra, start, end),
                    nextCursor: end < recordsWithTwoExtra.length ? 'page-2' : null,
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }, fetchMock),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            ).rejects.toThrow()
          );
          const pinAfterConflictDb = new DatabaseSync(join(runtimeDirForBoth, 'ledger-pin.sqlite'));
          const pinAfterConflict = pinAfterConflictDb
            .prepare('SELECT count FROM ledger_pin WHERE id=1')
            .get() as { count: number };
          pinAfterConflictDb.close();
          expect(pinAfterConflict.count).toBe(131);
          const cleanConflictDb = new DatabaseSync(join(runtimeDirForBoth, 'history.sqlite'));
          cleanConflictDb.prepare('DELETE FROM records WHERE position=131').run();
          cleanConflictDb.close();
          let injectedConcurrentStop = false;
          yield* Effect.promise(() =>
            expect(
              openCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                cloud: makeCloud(async (input) => {
                  const start = input.cursor === 'page-2' ? 132 : (input.fromIndex ?? 0);
                  const end = Math.min(recordsWithTwoExtra.length, start + 1);
                  if (!injectedConcurrentStop && start === 131) {
                    injectedConcurrentStop = true;
                    const concurrentDb = new DatabaseSync(
                      join(identityDir, 'upgrade-halts.sqlite')
                    );
                    concurrentDb
                      .prepare(
                        'INSERT OR IGNORE INTO upgrade_halts(genesis_hash, position, head_hash, required_version, required_capabilities) VALUES(?,?,?,?,?)'
                      )
                      .run(fx.genesisHex, 132, 'ee'.repeat(32), 0, '');
                    concurrentDb.close();
                  }
                  return {
                    ...page(recordsWithTwoExtra, start, end),
                    nextCursor: end < recordsWithTwoExtra.length ? 'page-2' : null,
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }, fetchMock),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            ).rejects.toThrow('e2ee_upgrade_required')
          );
          const pinAfterConcurrentDb = new DatabaseSync(
            join(runtimeDirForBoth, 'ledger-pin.sqlite')
          );
          const pinAfterConcurrent = pinAfterConcurrentDb
            .prepare('SELECT count FROM ledger_pin WHERE id=1')
            .get() as { count: number };
          pinAfterConcurrentDb.close();
          expect(pinAfterConcurrent.count).toBe(131);
          const removeConcurrentStopDb = new DatabaseSync(
            join(identityDir, 'upgrade-halts.sqlite')
          );
          removeConcurrentStopDb
            .prepare('DELETE FROM upgrade_halts WHERE genesis_hash=? AND head_hash=?')
            .run(fx.genesisHex, 'ee'.repeat(32));
          removeConcurrentStopDb.close();
          const caughtUpHost = yield* Effect.promise(() =>
            openCliE2eeWorkspaceLegacy({
              accountId: 'account',
              workspaceId: 'workspace',
              genesisHash: fx.genesisHex,
              cloud: makeCloud(async (input) => {
                const start = input.cursor === 'page-2' ? 132 : (input.fromIndex ?? 0);
                const end = Math.min(recordsWithTwoExtra.length, start + 1);
                return {
                  ...page(recordsWithTwoExtra, start, end),
                  nextCursor: end < recordsWithTwoExtra.length ? 'page-2' : null,
                  workspaceId: 'workspace',
                  genesisHash: fx.genesisHex,
                };
              }, fetchMock),
              keyring: noKeyring,
              onUnavailable: () => undefined,
            })
          );
          try {
            expect(readUpgradeRequiredStops(identityDir, fx.genesisHex)).toHaveLength(0);
            expect((yield* Effect.promise(() => caughtUpHost.status())).length).toBe(133);
            const pinAfterDb = new DatabaseSync(join(runtimeDirForBoth, 'ledger-pin.sqlite'));
            const remainingPinHalts = pinAfterDb
              .prepare('SELECT COUNT(*) AS n FROM upgrade_halts')
              .get() as { n: number };
            pinAfterDb.close();
            expect(remainingPinHalts.n).toBe(0);
          } finally {
            yield* Effect.promise(() => caughtUpHost.close());
          }

          const abortDir = join(directory, 'pre-reserve-budget');
          let abortChunkCalls = 0;
          const zeroByteFailFetch: typeof fetch = async (input, init) => {
            const url =
              typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.includes('/chunks/')) {
              abortChunkCalls++;
              throw new Error('transient-zero-byte-network-error');
            }
            return fetchMock(input, init);
          };
          const abortSrc1 = makeCliLedgerJoinSource({
            workspaceId: 'workspace',
            genesisHex: fx.genesisHex,
            credential: 'cred-1',
            persistence: { directory: abortDir, pairingSessionId: 'bb'.repeat(16) },
            cloud: {
              getHistory: async () => {
                throw new Error('unused');
              },
              snapshotRoutes: { origin: 'https://synthetic.convex.site', fetch: zeroByteFailFetch },
            },
          });
          const a1 = yield* Effect.result(
            abortSrc1.readSnapshot(stateDigest, fx.archive.snapshotBytes.byteLength)
          );
          expect(Result.isFailure(a1)).toBe(true);
          expect(abortChunkCalls).toBe(1);
          const abortSrc2 = makeCliLedgerJoinSource({
            workspaceId: 'workspace',
            genesisHex: fx.genesisHex,
            credential: 'cred-1',
            persistence: { directory: abortDir, pairingSessionId: 'bb'.repeat(16) },
            cloud: {
              getHistory: async () => {
                throw new Error('unused');
              },
              snapshotRoutes: { origin: 'https://synthetic.convex.site', fetch: fetchMock },
            },
          });
          const a2 = yield* Effect.result(
            abortSrc2.readSnapshot(stateDigest, fx.archive.snapshotBytes.byteLength)
          );
          expect(Result.isSuccess(a2)).toBe(true);

          const crashDb = new DatabaseSync(join(abortDir, 'snapshot-downloads.sqlite'));
          crashDb.prepare('DELETE FROM chunks WHERE session_id=?').run('bb'.repeat(16));
          crashDb
            .prepare('UPDATE downloads SET consumed=0, reserved=? WHERE session_id=?')
            .run(fx.archive.snapshotBytes.byteLength, 'bb'.repeat(16));
          crashDb.close();
          const abortSrc3 = makeCliLedgerJoinSource({
            workspaceId: 'workspace',
            genesisHex: fx.genesisHex,
            credential: 'cred-1',
            persistence: { directory: abortDir, pairingSessionId: 'bb'.repeat(16) },
            cloud: {
              getHistory: async () => {
                throw new Error('unused');
              },
              snapshotRoutes: { origin: 'https://synthetic.convex.site', fetch: zeroByteFailFetch },
            },
          });
          const a3 = yield* Effect.result(
            abortSrc3.readSnapshot(stateDigest, fx.archive.snapshotBytes.byteLength * 10)
          );
          expect(Result.isFailure(a3)).toBe(true);
          expect(abortChunkCalls).toBe(1);
          const exhaustedRow = new DatabaseSync(join(abortDir, 'snapshot-downloads.sqlite'))
            .prepare('SELECT exhausted FROM downloads WHERE session_id=?')
            .get('bb'.repeat(16)) as { exhausted: number };
          expect(exhaustedRow.exhausted).toBe(0);
          const releaseDb = new DatabaseSync(join(abortDir, 'snapshot-downloads.sqlite'));
          releaseDb
            .prepare('UPDATE downloads SET reserved=0 WHERE session_id=?')
            .run('bb'.repeat(16));
          releaseDb.close();
          const a4 = yield* Effect.result(
            abortSrc2.readSnapshot(stateDigest, fx.archive.snapshotBytes.byteLength * 10)
          );
          expect(Result.isSuccess(a4)).toBe(true);
          clearPersistedSnapshotDownloads(abortDir, 'bb'.repeat(16));

          let chunk0Fetches = 0;
          const chunk0Started = Promise.withResolvers<void>();
          const chunk0Gate = Promise.withResolvers<void>();
          const gatedFetch: typeof fetch = async (input, init) => {
            const url =
              typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.includes('/chunks/0')) {
              chunk0Fetches++;
              chunk0Started.resolve();
              await chunk0Gate.promise;
            }
            return fetchMock(input, init);
          };
          const dedupSession = 'cc'.repeat(16);
          const dedupSrc1 = makeCliLedgerJoinSource({
            workspaceId: 'workspace',
            genesisHex: fx.genesisHex,
            credential: 'cred-1',
            persistence: { directory: abortDir, pairingSessionId: dedupSession },
            cloud: {
              getHistory: async () => {
                throw new Error('unused');
              },
              snapshotRoutes: { origin: 'https://synthetic.convex.site', fetch: gatedFetch },
            },
          });
          const dedupSrc2 = makeCliLedgerJoinSource({
            workspaceId: 'workspace',
            genesisHex: fx.genesisHex,
            credential: 'cred-1',
            persistence: { directory: abortDir, pairingSessionId: dedupSession },
            cloud: {
              getHistory: async () => {
                throw new Error('unused');
              },
              snapshotRoutes: { origin: 'https://synthetic.convex.site', fetch: gatedFetch },
            },
          });
          const inFlightP1 = Effect.runPromise(
            Effect.result(
              dedupSrc1.readSnapshot(stateDigest, fx.archive.snapshotBytes.byteLength * 10)
            )
          );
          yield* Effect.promise(() => chunk0Started.promise);
          const contendedP2 = yield* Effect.result(
            dedupSrc2.readSnapshot(stateDigest, fx.archive.snapshotBytes.byteLength * 10)
          );
          expect(Result.isFailure(contendedP2)).toBe(true);
          expect(chunk0Fetches).toBe(1);
          const dedupExhaustedRow = new DatabaseSync(join(abortDir, 'snapshot-downloads.sqlite'))
            .prepare('SELECT exhausted FROM downloads WHERE session_id=?')
            .get(dedupSession) as { exhausted: number };
          expect(dedupExhaustedRow.exhausted).toBe(0);
          chunk0Gate.resolve();
          expect(Result.isSuccess(yield* Effect.promise(() => inFlightP1))).toBe(true);
          const cachedP2 = yield* Effect.result(
            dedupSrc2.readSnapshot(stateDigest, fx.archive.snapshotBytes.byteLength * 10)
          );
          expect(Result.isSuccess(cachedP2)).toBe(true);
          expect(chunk0Fetches).toBe(1);
          clearPersistedSnapshotDownloads(abortDir, dedupSession);
          expect(existsSync(join(abortDir, 'snapshot-downloads.sqlite'))).toBe(true);

          const runtimeDir = join(identityDir, 'runtime', materialTransport(prepared));
          const crashHistoryDb = new DatabaseSync(join(runtimeDir, 'history.sqlite'));
          const crashedRows = crashHistoryDb
            .prepare(
              'SELECT position,record,locator FROM records WHERE position >= 131 ORDER BY position ASC'
            )
            .all() as Array<{ position: number; record: Uint8Array; locator: string | null }>;
          const crashedCache = crashHistoryDb
            .prepare('SELECT name FROM cache WHERE id=1')
            .get() as { name: string };
          if (crashedRows.length > 0) {
            crashHistoryDb.exec('BEGIN IMMEDIATE');
            crashHistoryDb.prepare('DELETE FROM records WHERE position >= 131').run();
            for (const row of crashedRows) {
              crashHistoryDb
                .prepare(
                  'INSERT OR REPLACE INTO pending_recovery(position,record,locator) VALUES(?,?,?)'
                )
                .run(row.position, row.record, row.locator);
            }
            crashHistoryDb
              .prepare(
                'INSERT OR REPLACE INTO pending_recovery_meta(id,batch_id,cache_name,start_position,record_count,target_length,target_head) VALUES(1,?,?,?,?,?,?)'
              )
              .run(
                'crash-batch-1',
                crashedCache.name,
                131,
                crashedRows.length,
                133,
                extraHash2.toBytes()
              );
            crashHistoryDb.exec('COMMIT');
            crashHistoryDb.close();
            const recoveredWs = yield* Effect.promise(() =>
              openCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                cloud: makeCloud(
                  async () => ({
                    ...page(
                      recordsWithTwoExtra,
                      recordsWithTwoExtra.length,
                      recordsWithTwoExtra.length
                    ),
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  }),
                  fetchMock
                ),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            );
            let closeRetryHoldCalls = 0;
            let failFirstHoldOnCloseTest = true;
            const retryNativeClient = {
              keyringConfigure: async () => undefined,
              keyringAdmitDevices: async () => undefined,
              keyringInstallEpoch: async () => undefined,
              keyringSetSealEpoch: async () => undefined,
              keyringSetDeviceSigner: async () => undefined,
              keyringHoldSealing: async () => {
                closeRetryHoldCalls++;
                if (failFirstHoldOnCloseTest) {
                  throw new Error('transient_hold_failure');
                }
              },
              keyringReleaseSealing: async () => undefined,
              setSnapshotPolicy: async () => undefined,
              setLiveTransport: async () => undefined,
              configureRemote: async () => undefined,
              removeRemote: async () => undefined,
              createRoom: async () => undefined,
              beginFlockChangesSubscription: () => ({
                ready: Promise.resolve(),
                handle: { release: async () => ({ status: 'acknowledged' }) },
              }),
              subscribeRemoteStatus: async () => ({ unsubscribe: async () => undefined }),
              onConnectionStateChange: () => () => undefined,
              setAuthToken: async () => undefined,
              registerAuthProvider: async () => undefined,
              getRemoteStatus: async () => [],
              flockBatch: async () => undefined,
              subscribeAuthErrors: async () => ({ unsubscribe: async () => undefined }),
            };
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            try {
              const attachDuringHalt = recoveredWs.attachNativeEngine(
                retryNativeClient as never,
                directory
              );
              const lateStopDb = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
              lateStopDb
                .prepare(
                  'INSERT OR IGNORE INTO upgrade_halts(genesis_hash, position, head_hash, required_version, required_capabilities) VALUES(?,?,?,?,?)'
                )
                .run(fx.genesisHex, 200, 'dd'.repeat(32), 0, '');
              lateStopDb.close();
              yield* Effect.promise(() =>
                expect(attachDuringHalt).rejects.toThrow('e2ee_upgrade_required')
              );
              const callsBeforeClose = closeRetryHoldCalls;
              yield* Effect.promise(() => recoveredWs.close());
              failFirstHoldOnCloseTest = false;
              yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_100));
              expect(closeRetryHoldCalls).toBeGreaterThan(callsBeforeClose);

              const cleanLateStopForCancel = new DatabaseSync(
                join(identityDir, 'upgrade-halts.sqlite')
              );
              cleanLateStopForCancel
                .prepare('DELETE FROM upgrade_halts WHERE genesis_hash=? AND position=200')
                .run(fx.genesisHex);
              cleanLateStopForCancel.close();
              const overlapWs = yield* Effect.promise(() =>
                openCliE2eeWorkspaceLegacy({
                  accountId: 'account',
                  workspaceId: 'workspace',
                  genesisHash: fx.genesisHex,
                  cloud: makeCloud(
                    async () => ({
                      ...page(
                        recordsWithTwoExtra,
                        recordsWithTwoExtra.length,
                        recordsWithTwoExtra.length
                      ),
                      workspaceId: 'workspace',
                      genesisHash: fx.genesisHex,
                    }),
                    fetchMock
                  ),
                  keyring: noKeyring,
                  onUnavailable: () => undefined,
                })
              );
              failFirstHoldOnCloseTest = true;
              const overlapSubGate = Promise.withResolvers<void>();
              const overlapClient = {
                ...retryNativeClient,
                subscribeRemoteStatus: async () => {
                  await overlapSubGate.promise;
                  return { unsubscribe: async () => undefined };
                },
              };
              const overlapAttach = overlapWs.attachNativeEngine(overlapClient as never, directory);
              const overlapStopDb = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
              overlapStopDb
                .prepare(
                  'INSERT OR IGNORE INTO upgrade_halts(genesis_hash, position, head_hash, required_version, required_capabilities) VALUES(?,?,?,?,?)'
                )
                .run(fx.genesisHex, 200, 'dd'.repeat(32), 0, '');
              overlapStopDb.close();
              const overlapClose = overlapWs.close();
              overlapSubGate.resolve();
              yield* Effect.promise(() => expect(overlapAttach).rejects.toThrow('e2ee_closed'));
              yield* Effect.promise(() => overlapClose);
              const callsAfterOverlapClose = closeRetryHoldCalls;
              const cleanOverlapStop = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
              cleanOverlapStop
                .prepare('DELETE FROM upgrade_halts WHERE genesis_hash=? AND position=200')
                .run(fx.genesisHex);
              cleanOverlapStop.close();
              failFirstHoldOnCloseTest = false;
              const recoveredWs2 = yield* Effect.promise(() =>
                openCliE2eeWorkspaceLegacy({
                  accountId: 'account',
                  workspaceId: 'workspace',
                  genesisHash: fx.genesisHex,
                  cloud: makeCloud(
                    async () => ({
                      ...page(
                        recordsWithTwoExtra,
                        recordsWithTwoExtra.length,
                        recordsWithTwoExtra.length
                      ),
                      workspaceId: 'workspace',
                      genesisHash: fx.genesisHex,
                    }),
                    fetchMock
                  ),
                  keyring: noKeyring,
                  onUnavailable: () => undefined,
                })
              );
              yield* Effect.promise(() =>
                recoveredWs2.attachNativeEngine(overlapClient as never, directory)
              );
              const callsAfterReattach = closeRetryHoldCalls;
              yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_100));
              expect(closeRetryHoldCalls).toBe(callsAfterReattach);
              expect(callsAfterOverlapClose).toBeGreaterThan(callsBeforeClose);
              const closeStopDb = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
              closeStopDb
                .prepare(
                  'INSERT OR IGNORE INTO upgrade_halts(genesis_hash, position, head_hash, required_version, required_capabilities) VALUES(?,?,?,?,?)'
                )
                .run(fx.genesisHex, 200, 'dd'.repeat(32), 0, '');
              closeStopDb.close();
              yield* Effect.promise(() => recoveredWs2.close());
              expect(closeRetryHoldCalls).toBeGreaterThan(callsAfterReattach);
            } finally {
              vi.useRealTimers();
              const cleanLateStopDb = new DatabaseSync(join(identityDir, 'upgrade-halts.sqlite'));
              cleanLateStopDb
                .prepare('DELETE FROM upgrade_halts WHERE genesis_hash=? AND position=200')
                .run(fx.genesisHex);
              cleanLateStopDb.close();
            }
            const verifyCrashHistoryDb = new DatabaseSync(join(runtimeDir, 'history.sqlite'));
            const recoveredMax = verifyCrashHistoryDb
              .prepare('SELECT MAX(position) AS maxPos FROM records')
              .get() as { maxPos: number };
            const pendingMetaAfter = verifyCrashHistoryDb
              .prepare('SELECT COUNT(*) AS cnt FROM pending_recovery_meta')
              .get() as { cnt: number };
            verifyCrashHistoryDb.close();
            expect(recoveredMax.maxPos).toBe(132);
            expect(pendingMetaAfter.cnt).toBe(0);
          } else {
            crashHistoryDb.close();
          }
          const pinDb = new DatabaseSync(join(runtimeDir, 'ledger-pin.sqlite'));
          pinDb
            .prepare('UPDATE ledger_pin SET count=?,head=? WHERE id=1')
            .run(130, hashRecordBytes(fx.records[129]!).toBytes());
          pinDb.close();
          yield* Effect.promise(() => rm(join(identityDir, 'activation.json')));
          yield* Effect.promise(() =>
            expect(
              activateCliE2eeWorkspaceLegacy({
                accountId: 'account',
                workspaceId: 'workspace',
                genesisHash: fx.genesisHex,
                pairingSessionId: session,
                approverDeviceId: hex(fx.owner.deviceId),
                approverSigningPublicKey: fx.fx.approverPins.approverSigningPublicKey,
                expectedDeviceId: prepared.deviceId,
                checkpointPosition: fx.checkpointPosition,
                checkpointHash: fx.checkpointHash,
                cloud: makeCloud(async (input) => {
                  const start = input.fromIndex ?? 0;
                  const end = Math.min(
                    fx.records.length,
                    start + (input.limit ?? fx.records.length)
                  );
                  return {
                    ...page(fx.records, start, end),
                    workspaceId: 'workspace',
                    genesisHash: fx.genesisHex,
                  };
                }, fetchMock),
                keyring: noKeyring,
                onUnavailable: () => undefined,
              })
            ).rejects.toThrow()
          );
          expect(existsSync(join(identityDir, 'activation.json'))).toBe(false);
        })
      );
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });
});
