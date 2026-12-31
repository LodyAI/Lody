import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Result, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import { Bytes } from '@lody/e2ee-core';
import { setXWingHpkeWasmEnabled } from '@lody/e2ee-core/internal';
import {
  sqliteLedgerFeedStore,
  sqliteLedgerPinStore,
  sqliteLocalStores,
  sqliteSubmissionJournal,
} from '@lody/e2ee-core/adapters/node-sqlite';
import {
  authenticateInstallationReport,
  hashRecordBytes,
  prepareEpochEnvelope,
  prepareLedgerCommand,
  evidenceKeyBundle,
  possessionDigestOf,
  signLedgerRecord,
  verifyLedger,
  deviceIdHex,
} from '@lody/e2ee-core/protocol';
import {
  CLIENT_IDENTITY_PURPOSES,
  ClientApprovalEvidenceStore,
  ClientCustodyWriter,
  ClientIdentityOriginals,
  ClientInstallationStore,
  ClientKeyCustody,
  ClientPairingOriginalStore,
  EpochPublicationSource,
  EpochStagingStore,
  KeyMailbox,
  LedgerFeedSource,
  LedgerLog,
  LedgerLogError,
  LocalStoreError,
  WorkspaceScope,
  type ClientCustodyBinding,
  type ClientInstallation,
  type ClientKeyPurpose,
  type ClientPairingKey,
  type ClientPairingOriginal,
  type ClientWrappedKey,
} from '@lody/e2ee-core/services';
import { CLIENT_APPROVAL_EVIDENCE_LIMITS } from '../../e2ee-core/src/adapters/indexeddb/client-approval-evidence';
import { disposeEpochKey } from '../../e2ee-core/src/internal/foundation/epoch-key';
import { envelopeFixture } from '../../e2ee-core/test/keys/fixture';
import { PersonalHostError } from '../src/errors';
import { makePersonalDeviceHost } from '../src/host';
import { personalLedgerControl } from '../src/ledger';
import { RETAINED_EVIDENCE_CHUNK_BYTES, RETAINED_STATE_MAX_BYTES } from '../src/host';
import {
  makeOwnedPersonalDeviceHost,
  PersonalCloseIncomplete,
  type PersonalHostPorts,
  type PersonalCloseOwner,
} from '../src/owned-host';
import { decodePersonalRequest, type PersonalPairingOffer } from '../src/pairing';
import { PersonalHostPlatform, PersonalHostRemote, type PersonalExchange } from '../src/platform';
import { makePersonalWorkspaceRuntime } from '../src/runtime';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const unhex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));

it('failed port acquisition preserves the original failure and releases its actual resources', async () => {
  const failure = new Error('synthetic startup failure');
  const resource = { open: false };
  const ports: Layer.Layer<PersonalHostPorts, Error> = Layer.effectContext(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          resource.open = true;
        }),
        () =>
          Effect.sync(() => {
            resource.open = false;
          })
      );
      return yield* Effect.fail(failure);
    })
  );
  const result = await Effect.runPromiseExit(Effect.scoped(makeOwnedPersonalDeviceHost(ports)));
  expect(Exit.isFailure(result)).toBe(true);
  if (Exit.isFailure(result)) expect(Cause.squash(result.cause)).toBe(failure);
  expect(resource.open).toBe(false);
});

it('startup and parent-scope failure retain an unfinished resource owner past the close budget', async () => {
  const failure = new Error('synthetic startup failure');
  const resource = { open: false };
  let retained: PersonalCloseOwner | undefined;
  await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>(),
        release = yield* Deferred.make<void>();
      const ports: Layer.Layer<PersonalHostPorts, Error> = Layer.effectContext(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              resource.open = true;
            }),
            () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                resource.open = false;
              })
          );
          return yield* Effect.fail(failure);
        })
      );
      yield* Effect.gen(function* () {
        const parent = yield* Scope.make();
        const acquiring = yield* Effect.forkChild(
          Effect.exit(makeOwnedPersonalDeviceHost(ports).pipe(Scope.provide(parent)))
        );
        yield* Deferred.await(entered);
        const closing = yield* Effect.forkChild(Effect.exit(Scope.close(parent, Exit.void)));
        yield* TestClock.adjust(5000);
        const outcome = yield* Fiber.join(closing);
        expect(Exit.isFailure(outcome)).toBe(true);
        if (Exit.isSuccess(outcome)) throw new Error('parent close should report incomplete');
        const incomplete = outcome.cause.reasons.flatMap((reason) => {
          const error = Cause.isFailReason(reason)
            ? reason.error
            : Cause.isDieReason(reason)
              ? reason.defect
              : undefined;
          return error instanceof PersonalCloseIncomplete ? [error] : [];
        });
        expect(incomplete.length).toBeGreaterThan(0);
        retained = incomplete[0]!.owner;
        expect(yield* retained.settled()).toBe(false);
        expect(resource.open).toBe(true);
        yield* Fiber.interrupt(acquiring);
        yield* Deferred.succeed(release, undefined);
        yield* retained.awaitSettled();
        expect(resource.open).toBe(false);
        expect(yield* retained.settled()).toBe(true);
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* Deferred.succeed(release, undefined);
            if (retained) yield* retained.awaitSettled().pipe(Effect.orDie);
          })
        )
      );
    }).pipe(Effect.provide(TestClock.layer({ warningDelay: '1 hour' })))
  );
});

describe('makePersonalWorkspaceRuntime contentStreamsToken', () => {
  // Explicit assumption: contentStreamsToken accepts https: and loopback http: (127.0.0.1,
  // localhost, [::1]) gatewayBaseUrl values for local-stack development while rejecting
  // non-loopback plain http: URLs.
  it('accepts https: and loopback http: gatewayBaseUrl values while rejecting non-loopback http: and invalid schemes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'e2ee-runtime-gateway-'));
    const f = envelopeFixture();
    const accountId = 'account-1';
    const workspaceId = 'workspace-A';
    const genesisHash = hex(f.context.genesis.toBytes());
    const records: Uint8Array[] = f.records();
    const view = () =>
      Result.getOrThrow(
        verifyLedger({
          anchor: f.context.genesis,
          records,
          checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
        })
      );
    const offer: PersonalPairingOffer = {
      version: 1,
      workspaceId,
      genesisHash,
      genesisRecordHex: hex(f.genesisRecord),
      endorser: hex(f.owner.raw),
      membershipId: '0a'.repeat(16),
      pairingSessionId: '11'.repeat(16),
    };

    let currentInstallation: ClientInstallation | null = null;
    const retiredInstallations: ClientInstallation[] = [];
    const pairingOriginals = new Map<
      string,
      { key: ClientPairingKey; value: ClientPairingOriginal }
    >();
    const evidencePages = new Map<string, readonly Uint8Array[]>();
    let kek: CryptoKey | null = null;
    const identityOriginals = new Map<ClientWrappedKey['purpose'], Uint8Array>();
    let retainedOffer: PersonalPairingOffer | null = null;
    let invitationHex: string | undefined;
    let gatewayBaseUrl = 'https://streams.example.test';
    let tokenExpiresIn = 900;
    let tokenExpiresAt = () => Date.now() + 900_000;

    const pairingKeyId = (k: ClientPairingKey) =>
      JSON.stringify([
        k.accountId,
        k.workspaceId,
        hex(k.genesis.toBytes()),
        hex(k.device.toBytes()),
        k.installationId,
        k.pairingSessionId,
        k.purpose,
      ]);

    const scopeSpec = { accountId, workspaceId, genesis: f.context.genesis };
    const wsLayer = Layer.succeed(WorkspaceScope, { genesis: f.context.genesis });
    const controlStores = Layer.mergeAll(
      sqliteLedgerFeedStore({ path: join(dir, 'ledger-feed.sqlite'), mode: 'create-or-open' }),
      sqliteLedgerPinStore({ path: join(dir, 'ledger-pin.sqlite'), mode: 'create-or-open' }),
      sqliteSubmissionJournal({ path: join(dir, 'submissions.sqlite') })
    ).pipe(Layer.provide(wsLayer));
    const sqliteStores = sqliteLocalStores({ directory: dir, mode: 'create-or-open' });

    const installationLayer = Layer.succeed(ClientInstallationStore, {
      scope: scopeSpec,
      read: () => Effect.sync(() => currentInstallation),
      readRetired: (binding) =>
        Effect.sync(
          () =>
            retiredInstallations.find(
              (item) =>
                item.binding.installationId === binding.installationId &&
                item.binding.device.equals(binding.device)
            ) ?? null
        ),
      compareAndSet: (expected, next) =>
        Effect.sync(() => {
          if ((currentInstallation?.revision ?? null) !== expected) throw new Error('cas conflict');
          currentInstallation = {
            ...next,
            wrapped: next.wrapped.map((row) => ({
              purpose: row.purpose,
              blob: new Uint8Array(row.blob),
            })),
          };
        }),
      replace: (expected, next) =>
        Effect.fromResult(
          ClientInstallationStore.prepareReplacement(currentInstallation, expected, next)
        ).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              retiredInstallations.push(result.retired);
              currentInstallation = result.current;
            })
          ),
          Effect.asVoid
        ),
    });

    const writerLayer = Layer.succeed(ClientCustodyWriter, {
      scope: scopeSpec,
      run: (work) => work,
    });

    const pairingStoreLayer = Layer.succeed(ClientPairingOriginalStore, {
      load: (key) => Effect.sync(() => pairingOriginals.get(pairingKeyId(key))?.value ?? null),
      compareAndSet: (key, expectedRevision, next) =>
        Effect.sync(() => {
          const id = pairingKeyId(key);
          const existing = pairingOriginals.get(id)?.value ?? null;
          if ((existing?.revision ?? null) !== expectedRevision) throw new Error('cas conflict');
          pairingOriginals.set(id, {
            key: { ...key },
            value: {
              revision: next.revision,
              original: new Uint8Array(next.original),
              receipt: next.receipt ? new Uint8Array(next.receipt) : null,
            },
          });
        }),
      list: (binding) =>
        Effect.sync(() => ({
          entries: [...pairingOriginals.values()].filter(
            ({ key }) =>
              key.installationId === binding.installationId && key.device.equals(binding.device)
          ),
          next: null,
        })),
    });

    const custodyLayer = (binding: ClientCustodyBinding) =>
      Layer.mergeAll(
        Layer.succeed(ClientKeyCustody, {
          binding,
          status: () => Effect.sync(() => (kek ? ('available' as const) : ('missing' as const))),
          create: () =>
            Effect.promise(async () => {
              kek ??= await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
                'encrypt',
                'decrypt',
              ]);
            }),
          wrap: (purpose: ClientKeyPurpose, body: Uint8Array) =>
            Effect.promise(async () => {
              if (!kek) throw new Error('missing kek');
              const iv = crypto.getRandomValues(new Uint8Array(12));
              const aad = new TextEncoder().encode(`${binding.installationId}:${purpose}`);
              const ct = new Uint8Array(
                await crypto.subtle.encrypt(
                  { name: 'AES-GCM', iv: new Uint8Array(iv), additionalData: new Uint8Array(aad) },
                  kek,
                  new Uint8Array(body)
                )
              );
              const blob = new Uint8Array(1 + iv.length + ct.length);
              blob[0] = 1;
              blob.set(iv, 1);
              blob.set(ct, 13);
              if (
                (CLIENT_IDENTITY_PURPOSES as readonly string[]).includes(purpose) &&
                !identityOriginals.has(purpose as ClientWrappedKey['purpose'])
              ) {
                identityOriginals.set(purpose as ClientWrappedKey['purpose'], new Uint8Array(blob));
              }
              return blob;
            }),
          unwrap: (purpose: ClientKeyPurpose, blob: Uint8Array) =>
            Effect.promise(async () => {
              if (!kek) throw new Error('missing kek');
              const iv = blob.subarray(1, 13);
              const ct = blob.subarray(13);
              const aad = new TextEncoder().encode(`${binding.installationId}:${purpose}`);
              return new Uint8Array(
                await crypto.subtle.decrypt(
                  { name: 'AES-GCM', iv: new Uint8Array(iv), additionalData: new Uint8Array(aad) },
                  kek,
                  new Uint8Array(ct)
                )
              );
            }),
          delete: () =>
            Effect.sync(() => {
              kek = null;
            }),
        }),
        Layer.succeed(ClientIdentityOriginals, {
          binding,
          read: () =>
            Effect.sync(() =>
              [...identityOriginals.entries()].map(([purpose, blob]) => ({
                purpose,
                blob: new Uint8Array(blob),
              }))
            ),
        })
      );

    const feedSourceLayer = Layer.succeed(LedgerFeedSource, {
      readAfter: (offset: string) =>
        Effect.sync(() => {
          const start = offset === '-1' ? 0 : Number(offset.split('/')[1] ?? '0');
          return {
            requestOffset: offset,
            nextOffset: start === records.length ? offset : `opaque/${records.length}`,
            records: records.slice(start),
            upToDate: true,
          };
        }),
    });

    const logLayer = Layer.succeed(LedgerLog, {
      readFrom: (_anchor, base) =>
        Effect.succeed({
          records: records.slice(base.length).map((record) => new Uint8Array(record)),
          checkpoint: { head: view().head, length: records.length },
        }),
      read: () =>
        Effect.succeed({
          records: records.map((record) => new Uint8Array(record)),
          checkpoint: { head: view().head, length: records.length },
        }),
      appendCas: () => Effect.fail(new LedgerLogError({})),
    });

    const platformLayer = Layer.succeed(PersonalHostPlatform, {
      scope: scopeSpec,
      protection: 'web-crypto',
      custody: custodyLayer,
      control: (_binding, _credential, approval) =>
        personalLedgerControl({ approval }).pipe(
          Layer.provide(Layer.mergeAll(wsLayer, feedSourceLayer, logLayer, controlStores))
        ),
      keys: (binding) =>
        Layer.mergeAll(
          sqliteStores,
          Layer.succeed(KeyMailbox, {
            status: (slot) =>
              Effect.succeed({
                ...slot,
                revision: 0,
                status: 'InstallationReported' as const,
              }),
            fetch: (epoch) =>
              Effect.gen(function* () {
                const current = view();
                if (
                  epoch !== 0 ||
                  !current.inspectState().devices.has(deviceIdHex(binding.deviceId))
                )
                  return { items: [], next: null };
                const frame = yield* prepareEpochEnvelope({
                  context: {
                    genesis: binding.genesis,
                    epoch: Result.getOrThrow(Bytes.epochNumber(0)),
                    sender: f.owner.deviceId,
                    recipient: binding.deviceId,
                  },
                  key: f.secret,
                  signer: f.owner.ledgerSigner,
                  ledger: () => Effect.succeed(current),
                });
                return {
                  items: [{ sender: hex(f.owner.deviceId.toBytes()), frame }],
                  next: null,
                };
              }).pipe(Effect.orDie),
            report: (report) =>
              Effect.fromResult(
                authenticateInstallationReport({
                  view: view(),
                  genesis: binding.genesis,
                  authenticatedRecipient: binding.deviceId,
                  report,
                })
              ).pipe(Effect.asVoid, Effect.orDie),
            repair: () => Effect.void,
            put: () => Effect.void,
            read: () => Effect.succeed(null),
          }),
          Layer.succeed(EpochStagingStore, {
            stageGroup: () => Effect.void,
            readGroup: () => Effect.succeed(null),
            deleteGroup: () => Effect.void,
          }),
          Layer.succeed(EpochPublicationSource, {
            current: () => Effect.succeed(records[0]!),
          })
        ),
      evidence: () =>
        Layer.succeed(ClientApprovalEvidenceStore, {
          load: (sessionId) => Effect.sync(() => evidencePages.get(sessionId) ?? null),
          retain: (sessionId, pages) =>
            Effect.sync(() => {
              const copy = pages.map((page) => new Uint8Array(page));
              evidencePages.set(sessionId, copy);
              return copy;
            }),
        }),
      contentToken: () =>
        Effect.sync(() => ({
          token: 'synthetic-short-lived-content',
          attachmentToken: 'synthetic-attachment-only',
          bucketId: 'protected-fixture',
          gatewayBaseUrl,
          expiresIn: tokenExpiresIn,
          expiresAt: tokenExpiresAt(),
        })),
    });

    let admitted = false;
    const remoteLayer = Layer.succeed(PersonalHostRemote, {
      accountId,
      exchange: (exchange: PersonalExchange) =>
        Effect.gen(function* () {
          if (exchange.action === 'begin' && !admitted) {
            const parsed = decodePersonalRequest(exchange.requestHex);
            const proposal = Result.getOrThrow(
              prepareLedgerCommand(view(), f.owner.deviceId, {
                _tag: 'AdmitDevice',
                kind: 'personal',
                keyBundle: Result.getOrThrow(evidenceKeyBundle(unhex(parsed.possessionEvidence))),
                possessionDigest: possessionDigestOf(unhex(parsed.possessionEvidence)),
              })
            );
            records.push(yield* signLedgerRecord(proposal, f.owner.ledgerSigner));
            admitted = true;
          }
          return {
            version: 1,
            accountId: exchange.accountId,
            workspaceId: exchange.workspaceId,
            genesisHash: exchange.genesisHash,
            pairingSessionId: exchange.pairingSessionId,
            requestHex: exchange.requestHex,
            status: admitted ? ('approved' as const) : ('pending' as const),
          };
        }),
      joinSource: () => ({
        readRecords: (fromIndex: number, limit: number) =>
          Effect.sync(() => {
            const slice = records.slice(fromIndex, fromIndex + limit);
            return {
              records: slice.map((r) => new Uint8Array(r)),
              tip: {
                length: records.length,
                head: hashRecordBytes(records.at(-1)!),
              },
              nextOffset: `opaque/${fromIndex + slice.length}`,
            };
          }),
        readSnapshot: () => Effect.fail(new LedgerLogError({})),
      }),
    });

    const ports: Layer.Layer<PersonalHostPorts, never> = Layer.mergeAll(
      platformLayer,
      remoteLayer,
      installationLayer,
      writerLayer,
      pairingStoreLayer
    );

    const scope = Effect.runSync(Scope.make());
    try {
      const runtime = await Effect.runPromise(
        makePersonalWorkspaceRuntime({
          accountId,
          workspaceId,
          genesisHash,
          ports,
          retainedOffer: () => Effect.sync(() => retainedOffer),
          account: () => Effect.succeed({ userId: accountId, source: 'network' as const }),
          ledgerRecords: () =>
            Effect.sync(() => records.map((record, position) => ({ position, record }))),
          run: (program) => Effect.runPromise(program),
          openKeyRound: { sleep: () => Effect.never },
          keyDeliveryRetry: { sleep: () => Effect.never },
        }).pipe(Scope.provide(scope))
      );

      retainedOffer = offer;
      await runtime.preparePersonalJoin!(offer);
      const claimed = await runtime.claimPersonalJoin!(workspaceId, offer.pairingSessionId);
      expect(claimed).toEqual({ ready: true, status: 'approved' });
      await runtime.open(workspaceId);
      const refreshed = await runtime.refresh(workspaceId, { keyMode: 'full' });
      expect(refreshed.hasCurrentKey).toBe(true);

      const acceptedUrls = [
        'https://streams.example.test',
        'https://streams.example.test:8443/prefix',
        'http://127.0.0.1:8788',
        'http://127.0.0.1',
        'http://localhost:8788',
        'http://localhost',
        'http://[::1]:8788',
        'http://[::1]',
      ];
      for (const candidate of acceptedUrls) {
        gatewayBaseUrl = candidate;
        const grant = await runtime.contentStreamsToken(workspaceId);
        expect(grant.gatewayBaseUrl).toBe(candidate);
      }

      const rejectedUrls = [
        'http://example.com',
        'http://192.168.1.10:8788',
        'http://10.0.0.1',
        'http://127.0.0.1.attacker.example',
        'http://localhost.attacker.example',
        'http://sub.localhost:8788',
        'http://127.0.0.2:8788',
        'http://0.0.0.0:8788',
        'ws://127.0.0.1:8788',
        'ftp://localhost/streams',
        'javascript:alert(1)',
        'not-a-url',
        '',
      ];
      for (const candidate of rejectedUrls) {
        gatewayBaseUrl = candidate;
        await expect(runtime.contentStreamsToken(workspaceId)).rejects.toMatchObject({
          _tag: 'PersonalHostError',
          code: 'invalid-input',
        } satisfies Partial<PersonalHostError>);
      }

      gatewayBaseUrl = 'https://streams.example.test';
      tokenExpiresIn = 480;
      tokenExpiresAt = () => Date.now() - 60_000;
      const skewedGrant = await runtime.contentStreamsToken(workspaceId);
      expect(skewedGrant.expiresIn).toBe(480);

      for (const invalid of [
        { expiresIn: 0, expiresAt: () => Date.now() + 60_000 },
        { expiresIn: 901, expiresAt: () => Date.now() + 60_000 },
        { expiresIn: 480, expiresAt: () => 0 },
        { expiresIn: 480, expiresAt: () => Number.NaN },
      ]) {
        tokenExpiresIn = invalid.expiresIn;
        tokenExpiresAt = invalid.expiresAt;
        await expect(runtime.contentStreamsToken(workspaceId)).rejects.toMatchObject({
          _tag: 'PersonalHostError',
          code: 'invalid-input',
        } satisfies Partial<PersonalHostError>);
      }

      await runtime.close(workspaceId);

      // Without WebAssembly (e.g. iOS Lockdown Mode), opening fails closed immediately.
      setXWingHpkeWasmEnabled(false);
      try {
        await expect(runtime.open(workspaceId)).rejects.toMatchObject({
          _tag: 'PersonalHostError',
          code: 'wasm-unavailable',
        } satisfies Partial<PersonalHostError>);
      } finally {
        setXWingHpkeWasmEnabled(true);
      }
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      disposeEpochKey(f.secret);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers checkpoint approval when interrupted between evidence retain and approval marker write', async () => {
    const f = await envelopeFixture();
    const scope = Effect.runSync(Scope.make());
    try {
      const workspaceId = 'ws-recover-approval';
      const records: Uint8Array[] = [f.genesisRecord];
      const view = () =>
        Result.getOrThrow(
          verifyLedger({
            anchor: f.context.genesis,
            records,
            checkpoint: { length: records.length, head: hashRecordBytes(records.at(-1)!) },
          })
        );
      const caps = Result.getOrThrow(
        prepareLedgerCommand(view(), f.owner.deviceId, {
          _tag: 'DeclareCapabilities',
          capabilities: [1, 2],
        })
      );
      records.push(await Effect.runPromise(signLedgerRecord(caps, f.owner.ledgerSigner)));
      const membershipId = [...view().inspectState().members.keys()][0]!;
      let installation: ClientInstallation | null = null;
      let kek: CryptoKey | null = null;
      const identityOriginals = new Map<ClientWrappedKey['purpose'], Uint8Array>();
      const pairingOriginals = new Map<
        string,
        { key: ClientPairingKey; value: ClientPairingOriginal }
      >();
      const retainedEvidence = new Map<string, Uint8Array[]>();
      const pairingKeyId = (key: ClientPairingKey) =>
        `${key.installationId}:${hex(key.device.toBytes())}:${key.purpose}:${key.pairingSessionId}`;
      let failApprovalCasOnce = true;

      const scopeSpec = { accountId: 'acc', workspaceId, genesis: f.context.genesis };
      const ports = Layer.mergeAll(
        Layer.succeed(ClientInstallationStore, {
          scope: scopeSpec,
          read: () => Effect.sync(() => installation),
          readRetired: () => Effect.succeed(null),
          compareAndSet: (expected, next) =>
            Effect.gen(function* () {
              if ((installation?.revision ?? null) !== expected)
                return yield* Effect.fail(
                  new LocalStoreError({ store: 'ClientInstallationStore', reason: 'conflict' })
                );
              installation = next;
            }),
          replace: (_expected, next) =>
            Effect.sync(() => {
              installation = next;
            }),
        }),
        Layer.succeed(ClientCustodyWriter, { scope: scopeSpec, run: (work) => work }),
        Layer.succeed(ClientPairingOriginalStore, {
          load: (key) => Effect.sync(() => pairingOriginals.get(pairingKeyId(key))?.value ?? null),
          compareAndSet: (key, expectedRevision, next) =>
            Effect.gen(function* () {
              if (key.purpose === 'approval' && failApprovalCasOnce) {
                failApprovalCasOnce = false;
                return yield* Effect.fail(
                  new LocalStoreError({ store: 'ClientPairingOriginalStore', reason: 'storage' })
                );
              }
              const id = pairingKeyId(key);
              const existing = pairingOriginals.get(id)?.value ?? null;
              if ((existing?.revision ?? null) !== expectedRevision)
                return yield* Effect.fail(
                  new LocalStoreError({ store: 'ClientPairingOriginalStore', reason: 'conflict' })
                );
              pairingOriginals.set(id, {
                key: { ...key },
                value: {
                  revision: next.revision,
                  original: new Uint8Array(next.original),
                  receipt: next.receipt ? new Uint8Array(next.receipt) : null,
                },
              });
            }),
          list: (binding) =>
            Effect.sync(() => ({
              entries: [...pairingOriginals.values()].filter(
                ({ key }) =>
                  key.installationId === binding.installationId && key.device.equals(binding.device)
              ),
              next: null,
            })),
        }),
        Layer.succeed(PersonalHostPlatform, {
          scope: { accountId: 'acc', workspaceId, genesis: f.context.genesis },
          protection: 'web-crypto',
          custody: (binding) =>
            Layer.mergeAll(
              Layer.succeed(ClientKeyCustody, {
                binding,
                status: () =>
                  Effect.sync(() => (kek ? ('available' as const) : ('missing' as const))),
                create: () =>
                  Effect.promise(async () => {
                    kek ??= await crypto.subtle.generateKey(
                      { name: 'AES-GCM', length: 256 },
                      false,
                      ['encrypt', 'decrypt']
                    );
                  }),
                wrap: (purpose, body) =>
                  Effect.promise(async () => {
                    if (!kek) throw new Error('missing kek');
                    const iv = crypto.getRandomValues(new Uint8Array(12));
                    const aad = new TextEncoder().encode(`${binding.installationId}:${purpose}`);
                    const ct = new Uint8Array(
                      await crypto.subtle.encrypt(
                        {
                          name: 'AES-GCM',
                          iv: new Uint8Array(iv),
                          additionalData: new Uint8Array(aad),
                        },
                        kek,
                        new Uint8Array(body)
                      )
                    );
                    const blob = new Uint8Array(1 + 12 + ct.byteLength);
                    blob[0] = 1;
                    blob.set(iv, 1);
                    blob.set(ct, 13);
                    if (
                      (CLIENT_IDENTITY_PURPOSES as readonly string[]).includes(purpose) &&
                      !identityOriginals.has(purpose as ClientWrappedKey['purpose'])
                    ) {
                      identityOriginals.set(
                        purpose as ClientWrappedKey['purpose'],
                        new Uint8Array(blob)
                      );
                    }
                    return blob;
                  }),
                unwrap: (purpose, blob) =>
                  Effect.promise(async () => {
                    if (!kek) throw new Error('missing kek');
                    const iv = blob.subarray(1, 13);
                    const ct = blob.subarray(13);
                    const aad = new TextEncoder().encode(`${binding.installationId}:${purpose}`);
                    return new Uint8Array(
                      await crypto.subtle.decrypt(
                        {
                          name: 'AES-GCM',
                          iv: new Uint8Array(iv),
                          additionalData: new Uint8Array(aad),
                        },
                        kek,
                        new Uint8Array(ct)
                      )
                    );
                  }),
                delete: () =>
                  Effect.sync(() => {
                    kek = null;
                  }),
              }),
              Layer.succeed(ClientIdentityOriginals, {
                binding,
                read: () =>
                  Effect.sync(() =>
                    [...identityOriginals.entries()].map(([purpose, blob]) => ({
                      purpose,
                      blob: new Uint8Array(blob),
                    }))
                  ),
              })
            ),
          evidence: () =>
            Layer.succeed(ClientApprovalEvidenceStore, {
              retain: (sessionId, chunks) =>
                Effect.gen(function* () {
                  if (retainedEvidence.has(sessionId))
                    return yield* Effect.fail(
                      new LocalStoreError({
                        store: 'ClientApprovalEvidenceStore',
                        reason: 'conflict',
                      })
                    );
                  const copies = chunks.map((c) => new Uint8Array(c));
                  retainedEvidence.set(sessionId, copies);
                  return copies;
                }),
              load: (sessionId) =>
                Effect.sync(
                  () => retainedEvidence.get(sessionId)?.map((c) => new Uint8Array(c)) ?? null
                ),
            }),
          control: () => Layer.empty as never,
          keys: () => Layer.empty as never,
        }),
        Layer.succeed(PersonalHostRemote, {
          accountId: 'acc',
          exchange: () => Effect.fail(new Error('unused')),
        })
      );

      const host = await Effect.runPromise(
        makePersonalDeviceHost().pipe(Effect.provide(ports), Scope.provide(scope))
      );
      const prepared = await Effect.runPromise(
        host.prepareAccount({
          genesisRecordHex: hex(f.genesisRecord),
          membershipId,
        })
      );
      const decodedReq = decodePersonalRequest(prepared.requestHex);
      const evidenceBytes = unhex(decodedReq.possessionEvidence);
      const admit = Result.getOrThrow(
        prepareLedgerCommand(view(), f.owner.deviceId, {
          _tag: 'AdmitDevice',
          kind: 'personal',
          keyBundle: Result.getOrThrow(evidenceKeyBundle(evidenceBytes)),
          possessionDigest: possessionDigestOf(evidenceBytes),
        })
      );
      const admittedRecord = await Effect.runPromise(signLedgerRecord(admit, f.owner.ledgerSigner));
      records.push(admittedRecord);
      const joined = {
        view: view(),
        origin: {
          kind: 'genesis' as const,
          record: f.genesisRecord,
          suffix: { records: records.slice(1), offset: `opaque/${records.length}` },
        },
      };

      const first = await Effect.runPromise(
        Effect.result(
          host.acceptAccountCheckpoint({
            genesisRecordHex: hex(f.genesisRecord),
            membershipId,
            joined,
          })
        )
      );
      expect(Result.isFailure(first)).toBe(true);
      expect(retainedEvidence.size).toBe(1);

      await Effect.runPromise(
        host.acceptAccountCheckpoint({
          genesisRecordHex: hex(f.genesisRecord),
          membershipId,
          joined,
        })
      );
      expect([...pairingOriginals.values()].some(({ key }) => key.purpose === 'approval')).toBe(
        true
      );
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      disposeEpochKey(f.secret);
    }
  });
});

describe('5D P1-2 & P1-6: restoreRecovery verified head constraint and retained install', () => {
  it('installs directly from R verified retained state without calling input.pages(), and rejects cached approvals behind R final verified head', async () => {
    const {
      accountUserId,
      generateRecoveryPackage,
      importRecoveryIdentity,
      prepareDeviceAdmission,
      wipeRecoveryPackage,
    } = await import('@lody/e2ee-core/protocol');
    const { createRecoveryVault } = await import('../../e2ee-core/src/internal/recovery/vault');
    const { makePersonalDeviceHost } = await import('../src/host');
    const dir = await mkdtemp(join(tmpdir(), 'lody-e2ee-p1-2-6-'));
    const scope = await Effect.runPromise(Scope.make());
    const accountId = 'k17p1260000000000000000000000000';
    const f = envelopeFixture(0, 100, Result.getOrThrow(accountUserId(accountId)).toBytes());
    const workspaceId = 'ws-p1-2-6';
    const genesisHash = hex(f.context.genesis.toBytes());
    const membershipId = '0a'.repeat(16);
    const records: Uint8Array[] = f.records();
    const view = () =>
      Result.getOrThrow(
        verifyLedger({
          anchor: f.context.genesis,
          records,
          checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
        })
      );
    const memLocal = new Map<string, Uint8Array>();
    const local = {
      read: (key: string) => Effect.sync(() => memLocal.get(key)?.slice() ?? null),
      compareAndSwap: (key: string, expected: Uint8Array | null, next: Uint8Array) =>
        Effect.sync(() => {
          const cur = memLocal.get(key) ?? null;
          const same =
            cur === null
              ? expected === null
              : expected !== null &&
                cur.length === expected.length &&
                cur.every((b, i) => b === expected[i]);
          if (!same) return 'Conflict' as const;
          memLocal.set(key, next.slice());
          return 'Committed' as const;
        }),
      list: (prefix: string) =>
        Effect.sync(() =>
          [...memLocal.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .map(([key, value]) => ({ key, value: value.slice() }))
        ),
      delete: (key: string) =>
        Effect.sync(() => {
          memLocal.delete(key);
        }),
    };
    const entries = new Map<string, any>();
    let vaultIndex: any = null;
    const vaultStore = {
      putImmutable: (_vault: any, entry: any) =>
        Effect.sync(() => {
          entries.set(entry.entryId, entry);
        }),
      readEntry: (_vault: any, id: string) => Effect.sync(() => entries.get(id) ?? null),
      readIndex: () => Effect.sync(() => vaultIndex),
      compareAndSwapIndex: (_vault: any, _expected: any, next: any) =>
        Effect.sync(() => {
          vaultIndex = next;
          return 'Committed' as const;
        }),
      deleteUnreferenced: () => Effect.void,
    };

    try {
      const { vault, reference, rEnvelope } = await Effect.runPromise(
        Effect.gen(function* () {
          const { vault, recoveryFile } = yield* createRecoveryVault({
            locator: 'p1-2-6',
            store: vaultStore,
            local,
          });
          recoveryFile.fill(0);
          const bundle = yield* generateRecoveryPackage({
            genesis: genesisHash,
            membershipId,
            generation: 0,
            trust: {
              source: 'synthetic',
              genesisRecord: f.genesisRecord,
              head: hex(view().head.toBytes()),
              length: view().length,
            },
          });
          const rId = yield* importRecoveryIdentity(bundle);
          const reference = yield* vault.upload(bundle);
          wipeRecoveryPackage(bundle);
          yield* vault.reserve(reference);
          const admission = yield* prepareDeviceAdmission({
            genesis: f.context.genesis,
            membershipId: Result.getOrThrow(Bytes.membershipId(Buffer.from(membershipId, 'hex'))),
            signer: rId.ledgerSigner,
            kind: 'recovery',
          });
          records.push(
            yield* signLedgerRecord(
              Result.getOrThrow(prepareLedgerCommand(view(), f.owner.deviceId, admission.command)),
              f.owner.ledgerSigner
            )
          );
          const rEnvelope = yield* prepareEpochEnvelope({
            context: { ...f.context, recipient: Result.getOrThrow(Bytes.deviceId(rId.deviceId)) },
            key: f.secret,
            signer: f.owner.ledgerSigner,
            ledger: () => Effect.sync(view),
          });
          return { vault, reference, rEnvelope };
        }).pipe(Scope.provide(scope))
      );

      let currentInstallation: ClientInstallation | null = null;
      const pairingOriginals = new Map<
        string,
        {
          key: ClientPairingKey;
          value: { revision: number; original: Uint8Array; receipt: Uint8Array | null };
        }
      >();
      const evidencePages = new Map<string, readonly Uint8Array[]>();
      let failApprovalCasOnce = false;
      const evidencePagesEqual = (a: readonly Uint8Array[], b: readonly Uint8Array[]) =>
        a.length === b.length &&
        a.every(
          (page, idx) =>
            page.length === b[idx]!.length && page.every((byte, j) => byte === b[idx]![j])
        );
      const pairingKeyId = (k: ClientPairingKey) =>
        JSON.stringify([
          k.accountId,
          k.workspaceId,
          hex(k.genesis.toBytes()),
          hex(k.device.toBytes()),
          k.installationId,
          k.pairingSessionId,
          k.purpose,
        ]);
      const scopeSpec = { accountId, workspaceId, genesis: f.context.genesis };
      const wsLayer = Layer.succeed(WorkspaceScope, { genesis: f.context.genesis });
      const controlStores = Layer.mergeAll(
        sqliteLedgerFeedStore({ path: join(dir, 'ledger-feed.sqlite'), mode: 'create-or-open' }),
        sqliteLedgerPinStore({ path: join(dir, 'ledger-pin.sqlite'), mode: 'create-or-open' }),
        sqliteSubmissionJournal({ path: join(dir, 'submissions.sqlite') })
      ).pipe(Layer.provide(wsLayer));
      const sqliteStores = sqliteLocalStores({ directory: dir, mode: 'create-or-open' });

      const identityOriginalsByInstall = new Map<string, Map<ClientKeyPurpose, Uint8Array>>();
      const readyInstalls = new Set<string>();
      let custodyUnavailable = false;
      const blockedUnwrapDeviceIds = new Set<string>();
      const platformLayer = Layer.succeed(PersonalHostPlatform, {
        scope: scopeSpec,
        protection: 'web-crypto',
        drainOld: () => Effect.void,
        custody: (binding) => {
          let originals = identityOriginalsByInstall.get(binding.installationId);
          if (!originals) {
            originals = new Map();
            identityOriginalsByInstall.set(binding.installationId, originals);
          }
          const map = originals;
          return Layer.merge(
            Layer.succeed(ClientKeyCustody, {
              binding,
              status: () =>
                Effect.suspend(() =>
                  custodyUnavailable
                    ? Effect.fail(new Error('PROTECTION_UNAVAILABLE') as never)
                    : Effect.succeed(
                        readyInstalls.has(binding.installationId)
                          ? ('available' as const)
                          : ('missing' as const)
                      )
                ),
              create: () =>
                Effect.sync(() => {
                  readyInstalls.add(binding.installationId);
                }),
              wrap: (purpose: ClientKeyPurpose, plaintext: Uint8Array) =>
                Effect.sync(() => {
                  const copy = new Uint8Array(plaintext);
                  if (
                    (CLIENT_IDENTITY_PURPOSES as readonly string[]).includes(purpose) &&
                    !map.has(purpose)
                  ) {
                    map.set(purpose, new Uint8Array(copy));
                  }
                  return copy;
                }),
              unwrap: (_purpose: ClientKeyPurpose, blob: Uint8Array) =>
                Effect.suspend(() =>
                  custodyUnavailable || blockedUnwrapDeviceIds.has(hex(binding.deviceId.toBytes()))
                    ? Effect.fail(new Error('PROTECTION_UNAVAILABLE') as never)
                    : Effect.succeed(new Uint8Array(blob))
                ),
              delete: () =>
                Effect.sync(() => {
                  readyInstalls.delete(binding.installationId);
                }),
            }),
            Layer.succeed(ClientIdentityOriginals, {
              binding,
              read: () =>
                Effect.sync(() =>
                  [...map.entries()].map(([purpose, blob]) => ({
                    purpose: purpose as (typeof CLIENT_IDENTITY_PURPOSES)[number],
                    blob: new Uint8Array(blob),
                  }))
                ),
            })
          );
        },
        control: (_binding, _credential, approval) =>
          personalLedgerControl({ approval }).pipe(
            Layer.provide(
              Layer.mergeAll(
                controlStores,
                wsLayer,
                Layer.succeed(LedgerFeedSource, {
                  readAfter: (offset) =>
                    Effect.sync(() => {
                      const parts = offset.split(':');
                      const start = offset === '-1' ? 0 : Number(parts[2] ?? '0');
                      const slice = records.slice(start);
                      const nextLength = start + slice.length;
                      return {
                        requestOffset: offset,
                        nextOffset: `p1:${workspaceId}:${nextLength}:tail:0`,
                        records: slice,
                        upToDate: true,
                        startIndex: start,
                        checkpoint: { head: view().head, length: records.length },
                      };
                    }),
                }),
                Layer.succeed(LedgerLog, {
                  read: () => Effect.fail(new LedgerLogError({})),
                  appendCas: () => Effect.fail(new LedgerLogError({})),
                })
              )
            )
          ),
        keys: () =>
          Layer.mergeAll(
            sqliteStores,
            Layer.succeed(KeyMailbox, {
              status: (slot) =>
                Effect.succeed({
                  ...slot,
                  revision: 0,
                  status: 'InstallationReported' as const,
                }),
              fetch: () => Effect.succeed({ items: [], next: null }),
              report: () => Effect.void,
              repair: () => Effect.void,
              put: () => Effect.void,
              read: () => Effect.succeed(null),
            }),
            Layer.succeed(EpochStagingStore, {
              stageGroup: () => Effect.void,
              readGroup: () => Effect.succeed(null),
              deleteGroup: () => Effect.void,
            }),
            Layer.succeed(EpochPublicationSource, {
              current: () => Effect.succeed(records[0]!),
            })
          ),
        evidence: () =>
          Layer.succeed(ClientApprovalEvidenceStore, {
            load: (sessionId) => Effect.sync(() => evidencePages.get(sessionId) ?? null),
            retain: (sessionId, pages) =>
              Effect.suspend(() => {
                if (pages.length === 0 || pages.length > CLIENT_APPROVAL_EVIDENCE_LIMITS.maxPages) {
                  return Effect.fail(
                    new LocalStoreError({
                      store: 'ClientApprovalEvidenceStore',
                      reason: 'corrupt',
                    })
                  );
                }
                const total = pages.reduce((sum, p) => sum + p.byteLength, 0);
                if (
                  pages.some((p) => p.byteLength > CLIENT_APPROVAL_EVIDENCE_LIMITS.maxPageBytes) ||
                  total > CLIENT_APPROVAL_EVIDENCE_LIMITS.maxTotalBytes
                ) {
                  return Effect.fail(
                    new LocalStoreError({
                      store: 'ClientApprovalEvidenceStore',
                      reason: 'capacity',
                    })
                  );
                }
                const existing = evidencePages.get(sessionId);
                if (existing) {
                  if (!evidencePagesEqual(existing, pages)) {
                    return Effect.fail(
                      new LocalStoreError({
                        store: 'ClientApprovalEvidenceStore',
                        reason: 'conflict',
                      })
                    );
                  }
                  return Effect.succeed(existing);
                }
                const copy = pages.map((p) => new Uint8Array(p));
                evidencePages.set(sessionId, copy);
                return Effect.succeed(copy);
              }),
          }),
      });

      const hostLayer = Layer.mergeAll(
        platformLayer,
        Layer.succeed(PersonalHostRemote, {
          accountId,
          exchange: () => Effect.fail(new Error('unused')),
        }),
        Layer.succeed(ClientInstallationStore, {
          scope: scopeSpec,
          read: () => Effect.sync(() => currentInstallation),
          readRetired: () => Effect.succeed(null),
          compareAndSet: (expected, next) =>
            Effect.sync(() => {
              if ((currentInstallation?.revision ?? null) !== expected) throw new Error('cas');
              currentInstallation = {
                ...next,
                wrapped: next.wrapped.map((row) => ({
                  purpose: row.purpose,
                  blob: new Uint8Array(row.blob),
                })),
              };
            }),
          replace: () => Effect.void,
        }),
        Layer.succeed(ClientCustodyWriter, { scope: scopeSpec, run: (work) => work }),
        Layer.succeed(ClientPairingOriginalStore, {
          load: (key) => Effect.sync(() => pairingOriginals.get(pairingKeyId(key))?.value ?? null),
          compareAndSet: (key, expectedRevision, next) =>
            Effect.suspend(() => {
              if (key.purpose === 'approval' && failApprovalCasOnce) {
                failApprovalCasOnce = false;
                return Effect.fail(
                  new LocalStoreError({
                    store: 'ClientPairingOriginalStore',
                    reason: 'storage',
                  })
                );
              }
              const id = pairingKeyId(key);
              const existing = pairingOriginals.get(id)?.value ?? null;
              if ((existing?.revision ?? null) !== expectedRevision) throw new Error('cas');
              pairingOriginals.set(id, {
                key,
                value: {
                  revision: next.revision,
                  original: new Uint8Array(next.original),
                  receipt: next.receipt ? new Uint8Array(next.receipt) : null,
                },
              });
              return Effect.void;
            }),
          list: (binding) =>
            Effect.sync(() => ({
              entries: [...pairingOriginals.values()].filter(
                (item) =>
                  item.key.installationId === binding.installationId &&
                  item.key.device.equals(binding.device)
              ),
              next: null,
            })),
        })
      );

      const host = await Effect.runPromise(
        makePersonalDeviceHost().pipe(Effect.provide(hostLayer), Scope.provide(scope))
      );

      let pagesCalled = 0;
      let admittedRecordHash: Uint8Array | undefined;
      failApprovalCasOnce = true;
      const halfWritten = await Effect.runPromise(
        Effect.result(
          host.restoreRecovery({
            vault,
            local,
            reference,
            pages: () =>
              Effect.sync(() => {
                pagesCalled++;
                throw new Error('input.pages() must not be called when input.ledger is provided');
              }),
            ledger: () =>
              Effect.sync(() => ({
                view: view(),
                offset: `p1:${workspaceId}:${records.length}:tail:0`,
              })),
            fetchCurrentEnvelope: () =>
              Effect.succeed({ sender: f.owner.deviceId, frame: rEnvelope }),
            submitOriginalAsRecovery: (record) =>
              Effect.sync(() => {
                admittedRecordHash = hashRecordBytes(record).toBytes();
                records.push(new Uint8Array(record));
                return { outcome: 'Committed' as const, record: new Uint8Array(record) };
              }),
          })
        )
      );
      expect(Result.isFailure(halfWritten)).toBe(true);
      expect(evidencePages.size).toBe(1);
      expect([...pairingOriginals.values()].some((entry) => entry.key.purpose === 'approval')).toBe(
        false
      );
      expect(await Effect.runPromise(host.deviceCredential())).toMatch(/^[0-9a-f]{64}$/);

      records.push(
        await Effect.runPromise(
          signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(view(), f.owner.deviceId, {
                _tag: 'DeclareCapabilities',
                capabilities: [1],
              })
            ),
            f.owner.ledgerSigner
          )
        )
      );

      const committed = await Effect.runPromise(
        host.restoreRecovery({
          vault,
          local,
          reference,
          pages: () =>
            Effect.sync(() => {
              pagesCalled++;
              throw new Error('input.pages() must not be called when input.ledger is provided');
            }),
          ledger: () =>
            Effect.sync(() => ({
              view: view(),
              offset: `p1:${workspaceId}:${records.length}:tail:0`,
            })),
          fetchCurrentEnvelope: () =>
            Effect.succeed({ sender: f.owner.deviceId, frame: rEnvelope }),
          submitOriginalAsRecovery: (record) =>
            Effect.succeed({ outcome: 'Committed' as const, record: new Uint8Array(record) }),
        })
      );
      expect(committed.outcome).toBe('Committed');
      expect(pagesCalled).toBe(0);
      expect(RETAINED_STATE_MAX_BYTES).toBeGreaterThanOrEqual(512 * 1024 * 1024);
      expect(RETAINED_EVIDENCE_CHUNK_BYTES).toBeLessThanOrEqual(
        CLIENT_APPROVAL_EVIDENCE_LIMITS.maxPageBytes
      );
      expect(
        Math.ceil(RETAINED_STATE_MAX_BYTES / RETAINED_EVIDENCE_CHUNK_BYTES) + 1
      ).toBeLessThanOrEqual(CLIENT_APPROVAL_EVIDENCE_LIMITS.maxPages);
      expect(RETAINED_STATE_MAX_BYTES).toBeLessThan(CLIENT_APPROVAL_EVIDENCE_LIMITS.maxTotalBytes);

      const approvalRowsBefore = [...pairingOriginals.entries()]
        .filter(([, entry]) => entry.key.purpose === 'approval')
        .map(([k, entry]) => [k, hex(entry.value.original)]);

      records.push(
        await Effect.runPromise(
          signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(view(), f.owner.deviceId, {
                _tag: 'DeclareCapabilities',
                capabilities: [1],
              })
            ),
            f.owner.ledgerSigner
          )
        )
      );
      const sameChainRetry = await Effect.runPromise(
        host.restoreRecovery({
          vault,
          local,
          reference,
          pages: () => Effect.die('unused'),
          ledger: () =>
            Effect.sync(() => ({
              view: view(),
              offset: `p1:${workspaceId}:${records.length}:tail:0`,
            })),
          fetchCurrentEnvelope: () =>
            Effect.succeed({ sender: f.owner.deviceId, frame: rEnvelope }),
          submitOriginalAsRecovery: (record) =>
            Effect.succeed({ outcome: 'Committed' as const, record: new Uint8Array(record) }),
        })
      );
      expect(sameChainRetry.outcome).toBe('Committed');
      const approvalRowsAfter = [...pairingOriginals.entries()]
        .filter(([, entry]) => entry.key.purpose === 'approval')
        .map(([k, entry]) => [k, hex(entry.value.original)]);
      expect(approvalRowsAfter).toEqual(approvalRowsBefore);

      const forkedRecords = records.slice(0, records.length - 1);
      const forkedBase = Result.getOrThrow(
        verifyLedger({
          anchor: f.context.genesis,
          records: forkedRecords,
          checkpoint: {
            head: hashRecordBytes(forkedRecords.at(-1)!),
            length: forkedRecords.length,
          },
        })
      );
      const forkedTipRecord = await Effect.runPromise(
        signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(forkedBase, f.owner.deviceId, {
              _tag: 'DeclareCapabilities',
              capabilities: [1, 2],
            })
          ),
          f.owner.ledgerSigner
        )
      );
      const forkedView = Result.getOrThrow(
        verifyLedger({
          anchor: f.context.genesis,
          records: [...forkedRecords, forkedTipRecord],
          checkpoint: {
            head: hashRecordBytes(forkedTipRecord),
            length: forkedRecords.length + 1,
          },
        })
      );
      const forkedRetry = await Effect.runPromise(
        Effect.result(
          host.restoreRecovery({
            vault,
            local,
            reference,
            pages: () => Effect.die('unused'),
            ledger: () =>
              Effect.succeed({
                view: forkedView,
                offset: `p1:${workspaceId}:${forkedView.length}:fork:0`,
              }),
            fetchCurrentEnvelope: () =>
              Effect.succeed({ sender: f.owner.deviceId, frame: rEnvelope }),
            submitOriginalAsRecovery: (record) =>
              Effect.succeed({ outcome: 'Committed' as const, record: new Uint8Array(record) }),
          })
        )
      );
      expect(Result.isFailure(forkedRetry)).toBe(true);
      if (Result.isFailure(forkedRetry)) {
        expect((forkedRetry.failure as { code?: string }).code).toBe('conflict');
      }

      for (const [k, entry] of [...pairingOriginals.entries()]) {
        if (entry.key.purpose === 'approval') pairingOriginals.delete(k);
      }
      evidencePages.clear();
      failApprovalCasOnce = true;
      const halfHistory = await Effect.runPromise(
        Effect.result(
          host.restoreRecovery({
            vault,
            local,
            reference,
            pages: () =>
              Effect.sync(() => [
                {
                  workspaceId,
                  genesisHash: hex(f.context.genesis.toBytes()),
                  startIndex: 0,
                  recordsHex: records.map(hex),
                  nextCursor: null,
                  checkpoint: {
                    headHash: hex(hashRecordBytes(records.at(-1)!).toBytes()),
                    length: records.length,
                  },
                  position: `p1:${workspaceId}:${records.length}:tail:0`,
                },
              ]),
            fetchCurrentEnvelope: () =>
              Effect.succeed({ sender: f.owner.deviceId, frame: rEnvelope }),
            submitOriginalAsRecovery: (record) =>
              Effect.succeed({ outcome: 'Committed' as const, record: new Uint8Array(record) }),
          })
        )
      );
      expect(Result.isFailure(halfHistory)).toBe(true);
      expect(evidencePages.size).toBe(1);
      expect([...pairingOriginals.values()].some((entry) => entry.key.purpose === 'approval')).toBe(
        false
      );
      expect(await Effect.runPromise(host.deviceCredential())).toMatch(/^[0-9a-f]{64}$/);

      records.push(
        await Effect.runPromise(
          signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(view(), f.owner.deviceId, {
                _tag: 'DeclareCapabilities',
                capabilities: [1],
              })
            ),
            f.owner.ledgerSigner
          )
        )
      );
      const switchedToPaged = await Effect.runPromise(
        host.restoreRecovery({
          vault,
          local,
          reference,
          pages: () => Effect.die('unused'),
          ledger: () =>
            Effect.sync(() => ({
              view: view(),
              offset: `p1:${workspaceId}:${records.length}:tail:0`,
            })),
          fetchCurrentEnvelope: () =>
            Effect.succeed({ sender: f.owner.deviceId, frame: rEnvelope }),
          submitOriginalAsRecovery: (record) =>
            Effect.succeed({ outcome: 'Committed' as const, record: new Uint8Array(record) }),
        })
      );
      expect(switchedToPaged.outcome).toBe('Committed');
      expect(admittedRecordHash).toBeDefined();

      for (const [k, entry] of [...pairingOriginals.entries()]) {
        if (entry.key.purpose === 'approval') pairingOriginals.delete(k);
      }
      evidencePages.clear();
      await Effect.runPromise(
        host.acceptAccountHistory({
          genesisRecordHex: hex(f.genesisRecord),
          membershipId,
          admissionRecordHash: admittedRecordHash!,
          pages: [
            {
              workspaceId,
              genesisHash: hex(f.context.genesis.toBytes()),
              startIndex: 0,
              recordsHex: records.map(hex),
              nextCursor: null,
              checkpoint: {
                headHash: hex(hashRecordBytes(records.at(-1)!).toBytes()),
                length: records.length,
              },
              position: `p1:${workspaceId}:${records.length}:tail:0`,
            },
          ],
        })
      );

      const postAdmissionPrefix = records.slice(0, records.length - 1);
      const postAdmissionView = Result.getOrThrow(
        verifyLedger({
          anchor: f.context.genesis,
          records: postAdmissionPrefix,
          checkpoint: {
            head: hashRecordBytes(postAdmissionPrefix.at(-1)!),
            length: postAdmissionPrefix.length,
          },
        })
      );
      const postAdmissionFork = await Effect.runPromise(
        signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(postAdmissionView, f.owner.deviceId, {
              _tag: 'DeclareCapabilities',
              capabilities: [1, 2],
            })
          ),
          f.owner.ledgerSigner
        )
      );
      const forkedAfterTag4 = [...postAdmissionPrefix, postAdmissionFork];
      const rejectedAfterTag4 = await Effect.runPromise(
        Effect.result(
          host.acceptAccountHistory({
            genesisRecordHex: hex(f.genesisRecord),
            membershipId,
            admissionRecordHash: admittedRecordHash!,
            pages: [
              {
                workspaceId,
                genesisHash: hex(f.context.genesis.toBytes()),
                startIndex: 0,
                recordsHex: forkedAfterTag4.map(hex),
                nextCursor: null,
                checkpoint: {
                  headHash: hex(hashRecordBytes(postAdmissionFork).toBytes()),
                  length: forkedAfterTag4.length,
                },
                position: `p1:${workspaceId}:${forkedAfterTag4.length}:fork-after-tag4:0`,
              },
            ],
          })
        )
      );
      expect(Result.isFailure(rejectedAfterTag4)).toBe(true);
      if (Result.isFailure(rejectedAfterTag4)) {
        expect((rejectedAfterTag4.failure as { code?: string }).code).toBe('conflict');
      }

      for (const [k, entry] of [...pairingOriginals.entries()]) {
        if (entry.key.purpose === 'approval') pairingOriginals.delete(k);
      }
      evidencePages.clear();
      failApprovalCasOnce = true;
      const halfRetainedForReverse = await Effect.runPromise(
        Effect.result(
          host.restoreRecovery({
            vault,
            local,
            reference,
            pages: () => Effect.die('unused'),
            ledger: () =>
              Effect.sync(() => ({
                view: view(),
                offset: `p1:${workspaceId}:${records.length}:tail:0`,
              })),
            fetchCurrentEnvelope: () =>
              Effect.succeed({ sender: f.owner.deviceId, frame: rEnvelope }),
            submitOriginalAsRecovery: (record) =>
              Effect.succeed({ outcome: 'Committed' as const, record: new Uint8Array(record) }),
          })
        )
      );
      expect(Result.isFailure(halfRetainedForReverse)).toBe(true);
      expect(evidencePages.size).toBe(1);
      expect([...pairingOriginals.values()].some((entry) => entry.key.purpose === 'approval')).toBe(
        false
      );
      expect(await Effect.runPromise(host.deviceCredential())).toMatch(/^[0-9a-f]{64}$/);

      const forkParentRecords = records.slice(0, records.length - 1);
      const forkParentView = Result.getOrThrow(
        verifyLedger({
          anchor: f.context.genesis,
          records: forkParentRecords,
          checkpoint: {
            head: hashRecordBytes(forkParentRecords.at(-1)!),
            length: forkParentRecords.length,
          },
        })
      );
      const forkAltRecord = await Effect.runPromise(
        signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(forkParentView, f.owner.deviceId, {
              _tag: 'DeclareCapabilities',
              capabilities: [1, 2],
            })
          ),
          f.owner.ledgerSigner
        )
      );
      const forkedAccountRecords = [...forkParentRecords, forkAltRecord];
      const rejectedReverse = await Effect.runPromise(
        Effect.result(
          host.acceptAccountHistory({
            genesisRecordHex: hex(f.genesisRecord),
            membershipId,
            admissionRecordHash: hashRecordBytes(forkAltRecord).toBytes(),
            pages: [
              {
                workspaceId,
                genesisHash: hex(f.context.genesis.toBytes()),
                startIndex: 0,
                recordsHex: forkedAccountRecords.map(hex),
                nextCursor: null,
                checkpoint: {
                  headHash: hex(hashRecordBytes(forkAltRecord).toBytes()),
                  length: forkedAccountRecords.length,
                },
                position: `p1:${workspaceId}:${forkedAccountRecords.length}:fork:0`,
              },
            ],
          })
        )
      );
      expect(Result.isFailure(rejectedReverse)).toBe(true);
      if (Result.isFailure(rejectedReverse)) {
        expect((rejectedReverse.failure as { code?: string }).code).toBe('conflict');
      }
      expect([...pairingOriginals.values()].some((entry) => entry.key.purpose === 'approval')).toBe(
        false
      );
      expect(await Effect.runPromise(host.deviceCredential())).toMatch(/^[0-9a-f]{64}$/);
      const { makePortableAccountPairingRequester, personalHostAccountPairing } =
        await import('../src/account-requester');
      const { deviceIdHex, deviceIdOf, evidenceKeyBundle, possessionDigestOf } =
        await import('@lody/e2ee-core/protocol');
      const revokedDeviceId = currentInstallation!.binding.deviceId;
      const revokeRecord = await Effect.runPromise(
        signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(view(), f.owner.deviceId, {
              _tag: 'RevokeDevice',
              target: revokedDeviceId,
            })
          ),
          f.owner.ledgerSigner
        )
      );
      records.push(revokeRecord);
      const revView = view();
      expect(revView.classifyDevice?.(deviceIdHex(revokedDeviceId))).toBe('revoked');
      const genesisHex = hex(f.context.genesis.toBytes());
      const joinReadCredModes: (boolean | undefined)[] = [];
      const requester = makePortableAccountPairingRequester({
        accountId,
        workspaces: () => [{ workspaceId, name: 'Team', genesisHash: genesisHex, membershipId }],
        history: () => Effect.die('unused'),
        joinSource: (_wsId, _g, opts) => {
          joinReadCredModes.push(opts?.useDeviceCredential);
          return {
            readRecords: (fromIndex, limit) =>
              Effect.succeed({
                records: records.slice(fromIndex, fromIndex + limit),
                tip: {
                  length: records.length,
                  head: hashRecordBytes(records.at(-1)!),
                },
                nextOffset: `p1:${workspaceId}:${records.length}:tail:0`,
              }),
            readSnapshot: () => Effect.die('unused'),
          };
        },
        host: () => Effect.succeed(personalHostAccountPairing(host)),
      });
      const [rejoinWs] = await Effect.runPromise(requester());
      const ownReqEntry = [...pairingOriginals.values()].find((e) => e.key.purpose === 'request')!;
      const approvalKey = { ...ownReqEntry.key, purpose: 'approval' as const };
      pairingOriginals.set(pairingKeyId(approvalKey), {
        key: approvalKey,
        value: { revision: 1, original: new Uint8Array([1]), receipt: null },
      });
      const personalOffer = {
        version: 1 as const,
        workspaceId,
        genesisHash: genesisHex,
        genesisRecordHex: hex(f.genesisRecord),
        endorser: hex(f.owner.publicKey.toBytes()),
        membershipId,
        pairingSessionId: 'aa'.repeat(16),
      };
      await Effect.runPromise(host.prepare(personalOffer, true));
      const requestCountBeforeConflict = [...pairingOriginals.values()].filter(
        (e) => e.key.purpose === 'request'
      ).length;
      const conflictWithPersonal = await Effect.runPromise(Effect.result(rejoinWs!.identity()));
      expect(Result.isFailure(conflictWithPersonal)).toBe(true);
      if (Result.isFailure(conflictWithPersonal)) {
        expect((conflictWithPersonal.failure as { code?: string }).code).toBe('conflict');
      }
      expect([...pairingOriginals.values()].filter((e) => e.key.purpose === 'request').length).toBe(
        requestCountBeforeConflict
      );
      for (const [k, entry] of [...pairingOriginals.entries()]) {
        if (entry.key.pairingSessionId === personalOffer.pairingSessionId) {
          pairingOriginals.delete(k);
        }
      }
      pairingOriginals.delete(pairingKeyId(approvalKey));
      joinReadCredModes.length = 0;
      const replacementIdentity = await Effect.runPromise(rejoinWs!.identity());
      expect(joinReadCredModes).toEqual([false]);
      const replacementBundle = Result.getOrThrow(
        evidenceKeyBundle(replacementIdentity.possessionEvidence)
      );
      const replacementDeviceId = deviceIdOf(replacementBundle);
      expect(hex(replacementDeviceId)).not.toBe(hex(revokedDeviceId.toBytes()));
      const readmitRecord = await Effect.runPromise(
        signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(view(), f.owner.deviceId, {
              _tag: 'AdmitDevice',
              kind: 'personal',
              keyBundle: replacementBundle,
              possessionDigest: possessionDigestOf(replacementIdentity.possessionEvidence),
            })
          ),
          f.owner.ledgerSigner
        )
      );
      records.push(readmitRecord);
      const readmitView = view();
      expect(
        readmitView.classifyDevice?.(
          deviceIdHex(Result.getOrThrow(Bytes.deviceId(replacementDeviceId)))
        )
      ).toBe('active');
      const revokeCandidateRecord = await Effect.runPromise(
        signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(view(), f.owner.deviceId, {
              _tag: 'RevokeDevice',
              target: Result.getOrThrow(Bytes.deviceId(replacementDeviceId)),
            })
          ),
          f.owner.ledgerSigner
        )
      );
      records.push(revokeCandidateRecord);
      const rollbackRequester = makePortableAccountPairingRequester({
        accountId,
        workspaces: () => [{ workspaceId, name: 'Team', genesisHash: genesisHex, membershipId }],
        history: () => Effect.die('unused'),
        joinSource: () => ({
          readRecords: (fromIndex, limit) => {
            if (fromIndex === 0) {
              return Effect.succeed({
                records: records.slice(0, 1),
                tip: { length: records.length, head: hashRecordBytes(records.at(-1)!) },
                nextOffset: `p1:${workspaceId}:${records.length}:tail:0`,
              });
            }
            const truncated = records.slice(0, records.length - 1);
            return Effect.succeed({
              records: truncated.slice(fromIndex, fromIndex + limit),
              tip: { length: truncated.length, head: hashRecordBytes(truncated.at(-1)!) },
              nextOffset: `p1:${workspaceId}:${truncated.length}:tail:0`,
            });
          },
          readSnapshot: () => Effect.die('unused'),
        }),
        host: () => Effect.succeed(personalHostAccountPairing(host)),
      });
      const [rollbackWs] = await Effect.runPromise(rollbackRequester());
      const rollbackResult = await Effect.runPromise(Effect.result(rollbackWs!.identity()));
      expect(Result.isFailure(rollbackResult)).toBe(true);
      blockedUnwrapDeviceIds.add(hex(replacementDeviceId));
      const replacement2Identity = await Effect.runPromise(rejoinWs!.identity());
      const replacement2Bundle = Result.getOrThrow(
        evidenceKeyBundle(replacement2Identity.possessionEvidence)
      );
      const replacement2DeviceId = deviceIdOf(replacement2Bundle);
      expect(hex(replacement2DeviceId)).not.toBe(hex(revokedDeviceId.toBytes()));
      expect(hex(replacement2DeviceId)).not.toBe(hex(replacementDeviceId));
      const readmit2Record = await Effect.runPromise(
        signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(view(), f.owner.deviceId, {
              _tag: 'AdmitDevice',
              kind: 'personal',
              keyBundle: replacement2Bundle,
              possessionDigest: possessionDigestOf(replacement2Identity.possessionEvidence),
            })
          ),
          f.owner.ledgerSigner
        )
      );
      records.push(readmit2Record);
      expect(
        view().classifyDevice?.(
          deviceIdHex(Result.getOrThrow(Bytes.deviceId(replacement2DeviceId)))
        )
      ).toBe('active');
      await Effect.runPromise(
        rejoinWs!.acceptHistory(hashRecordBytes(readmit2Record).toBytes(), replacement2Identity)
      );
      custodyUnavailable = true;
      const unavailableCred = await Effect.runPromise(Effect.result(host.deviceCredential()));
      expect(Result.isFailure(unavailableCred)).toBe(true);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      disposeEpochKey(f.secret);
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('persists unsubmitted member join across host reload and idempotently resubmits the exact saved request', async () => {
    const {
      CLIENT_IDENTITY_PURPOSES,
      ClientApprovalEvidenceStore,
      ClientCustodyWriter,
      ClientIdentityOriginals,
      ClientInstallationStore,
      ClientKeyCustody,
      ClientPairingOriginalStore,
      LocalStoreError,
    } = await import('@lody/e2ee-core/services');
    type ClientInstallation = import('@lody/e2ee-core/services').ClientInstallation;
    type ClientKeyPurpose = import('@lody/e2ee-core/services').ClientKeyPurpose;
    type ClientPairingKey = import('@lody/e2ee-core/services').ClientPairingKey;
    const { accountUserId } = await import('@lody/e2ee-core/protocol');
    const { makePersonalDeviceHost } = await import('../src/host');
    const { memberPairingOffer, memberSafetyNumber } = await import('../src/member');
    const { PersonalHostPlatform, PersonalHostRemote } = await import('../src/platform');

    const accountId = 'k17p1260000000000000000000000001';
    const f = envelopeFixture(0, 100, Result.getOrThrow(accountUserId(accountId)).toBytes());
    const workspaceId = 'ws-member-reload';
    const genesisHex = hex(f.context.genesis.toBytes());
    const genesisRecordHex = hex(f.genesisRecord);
    const scopeSpec = { accountId, workspaceId, genesis: f.context.genesis };

    let currentInstallation: ClientInstallation | null = null;
    const readyInstalls = new Set<string>();
    const wrappedByInstall = new Map<string, Map<ClientKeyPurpose, Uint8Array>>();
    const pairingOriginals = new Map<
      string,
      {
        key: ClientPairingKey;
        value: { revision: number; original: Uint8Array; receipt: Uint8Array | null };
      }
    >();
    const pairingKeyId = (k: ClientPairingKey) =>
      `${k.installationId}:${hex(k.device.toBytes())}:${k.pairingSessionId}:${k.purpose}`;

    const offer = {
      version: 2 as const,
      workspaceId,
      genesisHash: genesisHex,
      genesisRecordHex,
      endorser: hex(f.owner.deviceId.toBytes()),
      token: '77'.repeat(32),
      mode: 'link' as const,
      expiresAt: Date.now() + 3_600_000,
      checkpointPosition: 0,
      checkpointHash: genesisHex,
    };
    const pairingOffer = memberPairingOffer(accountId, offer);
    const linkSecret = Buffer.alloc(16, 0x99).toString('base64url');

    let failSubmit = true;
    const submitInputs: Array<{ token: string; keyPackageHex: string; requestMac?: string }> = [];
    let claimCalls = 0;

    const makeHostLayer = () => {
      const platformLayer = Layer.succeed(PersonalHostPlatform, {
        scope: scopeSpec,
        protection: 'web-crypto' as const,
        custody: (binding) => {
          const map =
            wrappedByInstall.get(binding.installationId) ?? new Map<ClientKeyPurpose, Uint8Array>();
          wrappedByInstall.set(binding.installationId, map);
          return Layer.mergeAll(
            Layer.succeed(ClientKeyCustody, {
              binding,
              status: () =>
                Effect.sync(() =>
                  readyInstalls.has(binding.installationId)
                    ? ('available' as const)
                    : ('missing' as const)
                ),
              create: () =>
                Effect.sync(() => {
                  readyInstalls.add(binding.installationId);
                }),
              wrap: (purpose: ClientKeyPurpose, plaintext: Uint8Array) =>
                Effect.sync(() => {
                  const copy = new Uint8Array(plaintext);
                  if (
                    (CLIENT_IDENTITY_PURPOSES as readonly string[]).includes(purpose) &&
                    !map.has(purpose)
                  ) {
                    map.set(purpose, new Uint8Array(copy));
                  }
                  return copy;
                }),
              unwrap: (_purpose: ClientKeyPurpose, blob: Uint8Array) =>
                Effect.succeed(new Uint8Array(blob)),
              delete: () =>
                Effect.sync(() => {
                  readyInstalls.delete(binding.installationId);
                }),
            }),
            Layer.succeed(ClientIdentityOriginals, {
              binding,
              read: () =>
                Effect.sync(() =>
                  [...map.entries()].map(([purpose, blob]) => ({
                    purpose: purpose as (typeof CLIENT_IDENTITY_PURPOSES)[number],
                    blob: new Uint8Array(blob),
                  }))
                ),
            })
          );
        },
        control: () => Layer.empty as never,
        keys: () => Layer.empty as never,
        evidence: () =>
          Layer.succeed(ClientApprovalEvidenceStore, {
            load: () => Effect.succeed(null),
            retain: () => Effect.die('unused'),
          }),
        members: {
          createInvitation: () => Effect.die('unused'),
          pending: () => Effect.die('unused'),
          read: () => Effect.die('unused'),
          reject: () => Effect.die('unused'),
          revoke: () => Effect.die('unused'),
          submit: (input) => {
            submitInputs.push({ ...input });
            if (failSubmit) return Effect.fail(new Error('network_drop'));
            return Effect.succeed({
              id: 'req-row-1',
              workspaceId,
              accountId,
              keyPackageHex: input.keyPackageHex,
              signingPublicKey: '11'.repeat(32),
              requestId: pairingOffer.pairingSessionId,
              source: 'link' as const,
              state: 'pending' as const,
              expiresAt: offer.expiresAt,
              offer,
              ...(input.requestMac === undefined ? {} : { requestMac: input.requestMac }),
            });
          },
          claim: () => {
            claimCalls++;
            return Effect.fail(
              Object.assign(new Error('e2ee_member_unauthorized'), {
                code: 'e2ee_member_unauthorized',
              })
            );
          },
          retire: () => Effect.succeed({ state: 'cancelled' as const }),
        },
      });

      return Layer.mergeAll(
        platformLayer,
        Layer.succeed(PersonalHostRemote, {
          accountId,
          exchange: () => Effect.fail(new Error('unused')),
        }),
        Layer.succeed(ClientInstallationStore, {
          scope: scopeSpec,
          read: () => Effect.sync(() => currentInstallation),
          readRetired: () => Effect.succeed(null),
          compareAndSet: (expected, next) =>
            Effect.sync(() => {
              if ((currentInstallation?.revision ?? null) !== expected) throw new Error('cas');
              currentInstallation = {
                ...next,
                wrapped: next.wrapped.map((row) => ({
                  purpose: row.purpose,
                  blob: new Uint8Array(row.blob),
                })),
              };
            }),
          replace: () => Effect.void,
        }),
        Layer.succeed(ClientCustodyWriter, { scope: scopeSpec, run: (work) => work }),
        Layer.succeed(ClientPairingOriginalStore, {
          load: (key) => Effect.sync(() => pairingOriginals.get(pairingKeyId(key))?.value ?? null),
          compareAndSet: (key, expectedRevision, next) =>
            Effect.suspend(() => {
              const id = pairingKeyId(key);
              const existing = pairingOriginals.get(id)?.value ?? null;
              if (
                existing &&
                existing.revision === next.revision &&
                Buffer.from(existing.original).equals(next.original) &&
                ((existing.receipt === null && next.receipt === null) ||
                  (existing.receipt !== null &&
                    next.receipt !== null &&
                    Buffer.from(existing.receipt).equals(next.receipt)))
              ) {
                return Effect.void;
              }
              if ((existing?.revision ?? null) !== expectedRevision) {
                return Effect.fail(
                  new LocalStoreError({
                    store: 'ClientPairingOriginalStore',
                    reason: 'conflict',
                  })
                );
              }
              pairingOriginals.set(id, {
                key,
                value: {
                  revision: next.revision,
                  original: new Uint8Array(next.original),
                  receipt: next.receipt ? new Uint8Array(next.receipt) : null,
                },
              });
              return Effect.void;
            }),
          list: (binding) =>
            Effect.sync(() => ({
              entries: [...pairingOriginals.values()].filter(
                (item) =>
                  item.key.installationId === binding.installationId &&
                  item.key.device.equals(binding.device)
              ),
              next: null,
            })),
        })
      );
    };

    const scope1 = Effect.runSync(Scope.make());
    const scope2 = Effect.runSync(Scope.make());
    try {
      // Host #1: persist MemberOriginal locally, then fail initial submit over network.
      const host1 = await Effect.runPromise(
        makePersonalDeviceHost().pipe(Effect.provide(makeHostLayer()), Scope.provide(scope1))
      );
      const firstAttempt = await Effect.runPromise(
        Effect.result(host1.prepareMember(offer, { linkSecret }))
      );
      expect(Result.isFailure(firstAttempt)).toBe(true);
      expect(submitInputs).toHaveLength(1);
      expect(submitInputs[0]!.requestMac).toMatch(/^[0-9a-f]{64}$/);
      await Effect.runPromise(Scope.close(scope1, Exit.void));

      // Host #2 (fresh instance simulating full page reload over the same persistent stores).
      const host2 = await Effect.runPromise(
        makePersonalDeviceHost().pipe(Effect.provide(makeHostLayer()), Scope.provide(scope2))
      );
      // The number that both people compare is the one of the saved request.
      const safetyNumber = memberSafetyNumber(submitInputs[0]!.keyPackageHex);
      const pendingBeforeRetry = await Effect.runPromise(host2.memberJoin(pairingOffer));
      expect(pendingBeforeRetry).toEqual({
        offer,
        requestId: pairingOffer.pairingSessionId,
        submitted: false,
        safetyNumber,
      });

      // Network recovers: claimMember immediately resubmits the exact saved request without calling claim.
      failSubmit = false;
      const claimed = await Effect.runPromise(
        host2.claimMember(pairingOffer, pairingOffer.pairingSessionId)
      );
      expect(claimed).toEqual({ state: 'pending' });
      expect(claimCalls).toBe(0);
      expect(submitInputs).toHaveLength(2);
      expect(submitInputs[1]).toEqual(submitInputs[0]);

      // Submission marker is now persisted: memberJoin no longer reports submitted: false.
      const pendingAfterRetry = await Effect.runPromise(host2.memberJoin(pairingOffer));
      expect(pendingAfterRetry).toEqual({
        offer,
        requestId: pairingOffer.pairingSessionId,
        safetyNumber,
      });
    } finally {
      await Effect.runPromise(Scope.close(scope1, Exit.void));
      await Effect.runPromise(Scope.close(scope2, Exit.void));
      disposeEpochKey(f.secret);
    }
  }, 30_000);
});
