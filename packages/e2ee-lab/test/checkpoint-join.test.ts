import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Deferred, Effect, Exit, Fiber, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import { StreamsClient } from '@loro-dev/streams-client';
import { e2eeSnapshotChunkPath, e2eeSnapshotManifestPath } from '@lody/cloud-api';
import { Bytes, joinFromAnchor, type LedgerView } from '@lody/e2ee-core';
import { LedgerJoinSource } from '@lody/e2ee-core/services';
import { buildSnapshotArchive } from '@lody/e2ee-core/host';
import {
  decodeRecord,
  extendLedger,
  frameLedgerAppend,
  frameLedgerRecord,
  hashRecordBytes,
  prepareDeviceAdmission,
  prepareLedgerCommand,
  prepareMemberJoin,
  signLedgerRecord,
  signWriterPrefix,
  type LedgerCommand,
} from '@lody/e2ee-core/protocol';
import { testDevice } from '../../e2ee-core/test/ledger-devices';
import { makeLabCredentials } from '../src/platform/credentials';
import { makeLabWorkspaceRegistry } from '../src/platform/workspace-registry';
import { makeLabControlGateway, LabControlGatewayError } from '../src/platform/control-gateway';
import { authorizeLabCheckpointSnapshot } from '../src/platform/gateway';
import { makeLabStreamReader } from '../src/platform/stream-read';
import { makeLabHttpHost } from '../src/platform/host';
import { makeLabHttpIdentity } from '../src/platform/http-identity';
import { openLabExistingWorkspace } from '../src/platform/workspace-session';
import { makeLabCheckpointSnapshots } from '../src/platform/checkpoint-snapshots';
import { labJoinSource } from '../src/platform/join-source';
import { makeLabLedgerClient } from '../src/platform/ledger-client';
import { fixture } from './ledger-fixture';

const ok = Result.getOrThrow;
const budget = { maxRecords: 1000, maxBytes: 16 * 1024 * 1024 };
const signerOf = (seed: number) => {
  const device = testDevice(seed);
  return Object.freeze({
    ...device.signer,
    ledgerSigner: device.ledgerSigner,
    deviceId: device.deviceId,
  });
};
const refusalOf = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result)
    ? ((result.failure as { cause?: { status?: number | null; code?: string } }).cause ??
      result.failure)
    : 'ok';

describe('checkpoint join through the Lab host (specs/e2ee/snapshot-join.md)', () => {
  it('stores the archive before the checkpoint CAS, serves it by digest, and joins a device from position 129', async () => {
    const f = await fixture();
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const workspace = Buffer.from(f.anchor.toBytes()).toString('hex');
            const bucket = yield* Effect.promise(() =>
              fetch(`${f.server.baseUrl}/ds/${workspace}`, { method: 'PUT' })
            );
            expect(bucket.ok).toBe(true);
            const sdk = new StreamsClient({
              url: `${f.server.baseUrl}/ds/${workspace}/control`,
              retry: { maxAttempts: 1 },
            });
            expect(
              (yield* Effect.promise(() => sdk.create({ contentType: 'application/octet-stream' })))
                .ok
            ).toBe(true);
            const append = (record: Uint8Array) =>
              Effect.promise(() =>
                sdk.append({
                  part: {
                    contentType: 'application/octet-stream',
                    body: ok(frameLedgerRecord(record)),
                  },
                })
              ).pipe(Effect.map((appended) => expect(appended.ok).toBe(true)));
            for (const record of f.records) yield* append(record);
            const records = [...f.records];
            let view: LedgerView = f.view;
            const tip = () => ({ head: view.head, length: view.length });
            const witness = (record: Uint8Array) => {
              view = ok(
                extendLedger(view, [record], {
                  head: hashRecordBytes(record),
                  length: view.length + 1,
                })
              );
              records.push(new Uint8Array(record));
            };
            const seed = (command: LedgerCommand) =>
              Effect.gen(function* () {
                const record = yield* signLedgerRecord(
                  ok(prepareLedgerCommand(view, f.owner.deviceId, command)),
                  f.owner.ledgerSigner
                );
                yield* append(record);
                witness(record);
              });
            const admission = (
              device: ReturnType<typeof signerOf>,
              kind: 'personal' | 'recovery'
            ) =>
              prepareDeviceAdmission({
                genesis: f.anchor,
                membershipId: f.membership,
                kind,
                signer: device.ledgerSigner,
              });
            const recovery = signerOf(88),
              early = signerOf(89),
              late = signerOf(90),
              joiner = signerOf(91),
              invitee = signerOf(92);
            for (const [device, kind] of [
              [recovery, 'recovery'],
              [early, 'personal'],
              [late, 'personal'],
            ] as const)
              yield* seed((yield* admission(device, kind)).command);
            const member = ok(Bytes.membershipId(new Uint8Array(16).fill(93)));
            const { request } = yield* prepareMemberJoin({
              genesis: f.anchor,
              requestId: ok(Bytes.requestId(new Uint8Array(16).fill(94))),
              userId: ok(Bytes.userId(new Uint8Array(32).fill(95))),
              expiresAt: null,
              signer: invitee.ledgerSigner,
            });
            yield* seed({ _tag: 'AdmitMember', membershipId: member, request });
            const flipRole = (): LedgerCommand => ({
              _tag: 'SetRole',
              membershipId: member,
              role:
                view.inspectState().members.get(Buffer.from(member.toBytes()).toString('hex'))
                  ?.role === 'guest'
                  ? 'member'
                  : 'guest',
            });

            const credentials = yield* makeLabCredentials({
              path: join(f.dir, 'credentials.sqlite'),
              mode: 'create',
              now: () => 0,
              ledger: (anchor) =>
                anchor.equals(f.anchor)
                  ? Effect.sync(() => view)
                  : Effect.fail(new Error('foreign')),
            });
            const registry = yield* makeLabWorkspaceRegistry({
              path: join(f.dir, 'workspaces.sqlite'),
              mode: 'create',
            });
            yield* registry.register(
              {
                account: 'synthetic-owner',
                device: f.owner.publicKey,
                genesis: null,
                token: '',
                issuedAt: 0,
                expiresAt: 1,
              },
              f.genesis
            );
            const snapshotPath = join(f.dir, 'checkpoint-snapshots.sqlite');
            const gateway = yield* makeLabControlGateway({
              quotaPath: join(f.dir, 'ledger-quota.sqlite'),
              snapshotPath,
              genesis: f.anchor,
              checkpoint: () => Effect.sync(tip),
              now: () => 0,
              budget,
              stream: {
                read: sdk.read.bind(sdk),
                appendCas: async (input) => {
                  const result = await sdk.appendCas(input);
                  if (result.ok && result.result.kind === 'ok')
                    witness(input.part.body.subarray(4));
                  return result;
                },
              },
            });
            const reader = yield* makeLabStreamReader({
              genesis: f.anchor,
              baseUrl: f.server.baseUrl,
              ledger: () => Effect.sync(() => view),
              maxBytes: 16 * 1024 * 1024,
            });
            const host = yield* makeLabHttpHost({
              credentials,
              workspaces: registry,
              streams: () => reader,
              control: () => gateway,
            });
            const identity = yield* makeLabHttpIdentity({
              baseUrl: host.baseUrl,
              genesis: f.anchor,
            });
            const recoveryAuth = yield* identity.authenticate(recovery);
            const earlyAuth = yield* identity.authenticate(early);
            const lateAuth = yield* identity.authenticate(late);

            yield* seed({ _tag: 'RevokeDevice', target: early.deviceId });
            const earlyRevocationLength = view.length;
            while (view.length < 129) yield* seed(flipRole());

            const genuine = ok(buildSnapshotArchive(view));
            const conflicting = yield* makeLabCheckpointSnapshots({
              path: snapshotPath,
              mode: 'open',
            });
            yield* conflicting.store(f.anchor, {
              ...genuine,
              manifestBytes: new Uint8Array([...genuine.manifestBytes, 0]),
            });
            const checkpointRecord = (yield* signWriterPrefix(view, f.owner.ledgerSigner))!;
            const refused = yield* Effect.result(
              gateway.append({
                authenticatedCredential: { device: f.owner.publicKey, genesis: f.anchor },
                requestGenesis: f.anchor,
                body: ok(frameLedgerAppend(checkpointRecord, null)),
              })
            );
            expect(Result.isFailure(refused) && refused.failure).toBeInstanceOf(
              LabControlGatewayError
            );
            expect(refused).toMatchObject({ failure: { code: 'snapshot-storage' } });
            expect(records.length).toBe(129);
            const raw = new Database(snapshotPath);
            raw.exec('DELETE FROM checkpoint_snapshot_chunks; DELETE FROM checkpoint_snapshots;');
            raw.close();

            const owner = yield* openLabExistingWorkspace({
              baseUrl: host.baseUrl,
              genesis: f.anchor,
              signer: f.owner,
              path: join(f.dir, 'owner-feed.sqlite'),
              journalPath: join(f.dir, 'owner-journal.sqlite'),
              mode: 'create',
              checkpoint: () => Effect.sync(tip),
              budget,
            });
            const execute = (command: LedgerCommand, evidence: Uint8Array | null = null) =>
              Effect.gen(function* () {
                const result = yield* owner.control.execute(command, evidence);
                expect(result.outcome).toBe('Committed');
                yield* owner.control.acknowledge(result);
              });
            yield* execute({ _tag: 'RevokeDevice', target: late.deviceId });
            const joinerAdmission = yield* admission(joiner, 'personal');
            yield* execute(joinerAdmission.command, joinerAdmission.evidence);
            yield* execute(flipRole());
            expect(records.length).toBe(133);
            const checkpoint = ok(decodeRecord(records[129]!)).body;
            expect(checkpoint.type === 'ordinary' && checkpoint.operation.type).toBe('checkpoint');
            const stateDigest = Buffer.from(
              checkpoint.type === 'ordinary' && checkpoint.operation.type === 'checkpoint'
                ? checkpoint.operation.stateDigest.toBytes()
                : new Uint8Array()
            ).toString('hex');
            const joinerAuth = yield* identity.authenticate(joiner);
            const anchor = {
              kind: 'checkpoint' as const,
              genesis: f.anchor,
              position: 129,
              checkpointHash: hashRecordBytes(records[129]!),
            };
            const joinWith = (fetch: typeof globalThis.fetch) =>
              Effect.result(
                joinFromAnchor(anchor).pipe(
                  Effect.provide(labJoinSource({ baseUrl: host.baseUrl, genesis: f.anchor, fetch }))
                )
              );
            const joined = ok(yield* joinWith(joinerAuth.fetch));
            expect(joined.view.length).toBe(130);
            expect(joined.origin.kind).toBe('checkpoint');
            if (joined.origin.kind !== 'checkpoint') return;
            const client = yield* makeLabLedgerClient({
              path: join(f.dir, 'joiner-feed.sqlite'),
              mode: 'create',
              genesis: f.anchor,
              expected: { head: joined.view.head, length: joined.view.length },
              budget,
              join: joined.origin.checkpoint,
              stream: new StreamsClient({
                url: `${host.baseUrl}/ds/${workspace}/control`,
                fetch: joinerAuth.fetch,
                retry: { maxAttempts: 1 },
              }),
            });
            const caughtUp = yield* client.read(tip());
            expect(caughtUp.view.length).toBe(133);
            expect(caughtUp.view.head.equals(view.head)).toBe(true);

            const get = (fetch: typeof globalThis.fetch, path: string) =>
              Effect.promise(async () => {
                const response = await fetch(new URL(path, host.baseUrl));
                return {
                  status: response.status,
                  headers: response.headers,
                  body: new Uint8Array(await response.arrayBuffer()),
                };
              });
            const manifest = yield* get(
              joinerAuth.fetch,
              e2eeSnapshotManifestPath(workspace, stateDigest)
            );
            expect(manifest.status).toBe(200);
            expect(manifest.headers.get('content-type')).toBe('application/octet-stream');
            expect(manifest.headers.get('content-length')).toBe(String(manifest.body.length));
            expect(manifest.headers.get('content-encoding')).toBeNull();
            expect(manifest.headers.get('access-control-expose-headers')).toContain(
              'Content-Encoding'
            );
            const absent = yield* get(
              joinerAuth.fetch,
              e2eeSnapshotManifestPath(workspace, 'ab'.repeat(32))
            );
            expect(absent.status).toBe(404);
            const pastChunk = yield* get(
              joinerAuth.fetch,
              e2eeSnapshotChunkPath(workspace, stateDigest, 1)
            );
            expect(pastChunk.status).toBe(404);

            expect(refusalOf(yield* joinWith(recoveryAuth.fetch))).toEqual(
              expect.objectContaining({ status: 403, code: 'e2ee_recovery_device' })
            );
            const revokedBefore = yield* get(
              earlyAuth.fetch,
              e2eeSnapshotManifestPath(workspace, stateDigest)
            );
            expect(revokedBefore.status).toBe(403);
            expect(JSON.parse(new TextDecoder().decode(revokedBefore.body))).toEqual({
              code: 'e2ee_device_revoked',
            });
            const earlyPage = yield* Effect.gen(function* () {
              const source = yield* LedgerJoinSource;
              return yield* source.readRecords(0, 129);
            }).pipe(
              Effect.provide(
                labJoinSource({ baseUrl: host.baseUrl, genesis: f.anchor, fetch: earlyAuth.fetch })
              )
            );
            expect(earlyPage.records.length).toBe(earlyRevocationLength);
            expect(earlyPage.tip.length).toBe(earlyRevocationLength);
            const unboundSnapshotAuth = authorizeLabCheckpointSnapshot({
              view,
              authenticatedCredential: { device: f.owner.publicKey, genesis: null },
              requestGenesis: f.anchor,
            });
            expect(Result.isFailure(unboundSnapshotAuth)).toBe(true);
            if (Result.isFailure(unboundSnapshotAuth)) {
              expect(unboundSnapshotAuth.failure).toMatchObject({
                status: 403,
                code: 'e2ee_unauthorized',
              });
            }
            const revokedAfter = yield* get(
              lateAuth.fetch,
              e2eeSnapshotManifestPath(workspace, stateDigest)
            );
            expect(revokedAfter.status).toBe(200);
            expect(Buffer.from(revokedAfter.body).equals(Buffer.from(manifest.body))).toBe(true);

            const tampering: typeof globalThis.fetch = async (input, init) => {
              const response = await joinerAuth.fetch(input, init);
              if (!new Request(input, init).url.includes('/chunks/')) return response;
              const body = new Uint8Array(await response.arrayBuffer());
              body[body.length - 1]! ^= 1;
              return new Response(body, { status: response.status, headers: response.headers });
            };
            expect(refusalOf(yield* joinWith(tampering))).toEqual(
              expect.objectContaining({ code: 'checkpoint-mismatch' })
            );

            const controlOffsets: string[] = [];
            const observingFetch: typeof globalThis.fetch = async (input, init) => {
              const url = new URL(new Request(input, init).url);
              if (url.pathname.endsWith('/control')) {
                controlOffsets.push(url.searchParams.get('offset') ?? '');
              }
              return joinerAuth.fetch(input, init);
            };
            const indexedRead = yield* Effect.gen(function* () {
              const src = yield* LedgerJoinSource;
              const first = yield* src.readRecords(0, 1);
              const repeated = yield* src.readRecords(0, 1);
              const beforeSecond = controlOffsets.length;
              const page = yield* src.readRecords(129, 1);
              return { first, repeated, page, secondOffsets: controlOffsets.slice(beforeSecond) };
            }).pipe(
              Effect.provide(
                labJoinSource({
                  baseUrl: host.baseUrl,
                  genesis: f.anchor,
                  fetch: observingFetch,
                })
              )
            );
            const expectedTipHead = hashRecordBytes(records[records.length - 1]!);
            expect(indexedRead.first.tip.length).toBe(records.length);
            expect(indexedRead.first.tip.head.equals(expectedTipHead)).toBe(true);
            expect(indexedRead.repeated.tip.length).toBe(records.length);
            expect(indexedRead.repeated.tip.head.equals(expectedTipHead)).toBe(true);
            expect(indexedRead.page.tip.length).toBe(records.length);
            expect(indexedRead.page.tip.head.equals(expectedTipHead)).toBe(true);
            expect(indexedRead.page.records.length).toBe(1);
            expect(indexedRead.secondOffsets.length).toBeGreaterThan(0);
            expect(indexedRead.secondOffsets[0]).not.toBe('-1');
            expect(indexedRead.secondOffsets[0]).toMatch(/^[0-9]{20}$/);
            expect(Number(indexedRead.secondOffsets[0])).toBeGreaterThan(0);

            const chunk0 = yield* get(
              joinerAuth.fetch,
              e2eeSnapshotChunkPath(workspace, stateDigest, 0)
            );
            const digest = ok(Bytes.stateDigest(Buffer.from(stateDigest, 'hex')));
            const retryBudgetOutcome = yield* Effect.gen(function* () {
              const src = yield* LedgerJoinSource;
              const first = yield* Effect.result(src.readSnapshot(digest, chunk0.body.length));
              const second = yield* Effect.result(src.readSnapshot(digest, chunk0.body.length));
              return { first, second };
            }).pipe(
              Effect.provide(
                labJoinSource({
                  baseUrl: host.baseUrl,
                  genesis: f.anchor,
                  fetch: tampering,
                })
              )
            );
            expect(refusalOf(retryBudgetOutcome.first)).toEqual(
              expect.objectContaining({ code: 'checkpoint-mismatch' })
            );
            expect(refusalOf(retryBudgetOutcome.second)).toEqual(
              expect.objectContaining({ code: 'oversize' })
            );

            let chunkFetchAttempts = 0;
            const midStreamDisconnect: typeof globalThis.fetch = async (input, init) => {
              const url = new Request(input, init).url;
              if (!url.includes('/chunks/')) return joinerAuth.fetch(input, init);
              chunkFetchAttempts++;
              const half = Math.max(1, Math.ceil(chunk0.body.length / 2));
              let sent = false;
              const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (!sent) {
                    sent = true;
                    controller.enqueue(chunk0.body.subarray(0, half));
                    return;
                  }
                  controller.error(new Error('stream-reset'));
                },
              });
              return new Response(body, {
                status: 200,
                headers: { 'content-length': String(chunk0.body.length) },
              });
            };
            const midStreamOutcome = yield* Effect.gen(function* () {
              const src = yield* LedgerJoinSource;
              const first = yield* Effect.result(src.readSnapshot(digest, chunk0.body.length));
              const second = yield* Effect.result(src.readSnapshot(digest, chunk0.body.length));
              return { first, second };
            }).pipe(
              Effect.provide(
                labJoinSource({
                  baseUrl: host.baseUrl,
                  genesis: f.anchor,
                  fetch: midStreamDisconnect,
                })
              )
            );
            expect(Result.isFailure(midStreamOutcome.first)).toBe(true);
            expect(refusalOf(midStreamOutcome.second)).toEqual(
              expect.objectContaining({ code: 'oversize' })
            );
            expect(chunkFetchAttempts).toBe(1);

            let manifestFetches = 0;
            let chunkFetches = 0;
            const manifestEntered = yield* Deferred.make<void>();
            const manifestRelease = yield* Deferred.make<void>();
            const gatedFetch: typeof globalThis.fetch = async (input, init) => {
              const url = new Request(input, init).url;
              if (url.endsWith('/manifest')) {
                manifestFetches++;
                Deferred.doneUnsafe(manifestEntered, Exit.void);
                await Effect.runPromise(Deferred.await(manifestRelease));
              } else if (url.includes('/chunks/')) {
                chunkFetches++;
              }
              return joinerAuth.fetch(input, init);
            };
            const coalesced = yield* Effect.gen(function* () {
              const src = yield* LedgerJoinSource;
              const firstFiber = yield* Effect.forkChild(
                src.readSnapshot(digest, chunk0.body.length)
              );
              yield* Deferred.await(manifestEntered);
              const secondFiber = yield* Effect.forkChild(
                src.readSnapshot(digest, chunk0.body.length)
              );
              yield* Effect.yieldNow;
              Deferred.doneUnsafe(manifestRelease, Exit.void);
              const [a, b] = yield* Effect.all([Fiber.join(firstFiber), Fiber.join(secondFiber)]);
              return { a, b };
            }).pipe(
              Effect.provide(
                labJoinSource({
                  baseUrl: host.baseUrl,
                  genesis: f.anchor,
                  fetch: gatedFetch,
                })
              )
            );
            expect(manifestFetches).toBe(1);
            expect(chunkFetches).toBe(1);
            expect(Buffer.from(coalesced.a).equals(Buffer.from(coalesced.b))).toBe(true);

            let shortDeclaredAttempt = 0;
            let shortBodyPulled = false;
            const shortDeclaredFetch: typeof globalThis.fetch = async (input, init) => {
              const url = new Request(input, init).url;
              if (!url.includes('/chunks/') || shortDeclaredAttempt++ > 0) {
                return joinerAuth.fetch(input, init);
              }
              const body = new ReadableStream<Uint8Array>(
                {
                  pull(controller) {
                    shortBodyPulled = true;
                    controller.enqueue(chunk0.body.subarray(0, chunk0.body.length - 1));
                    controller.close();
                  },
                },
                { highWaterMark: 0 }
              );
              return new Response(body, {
                status: 200,
                headers: { 'content-length': String(chunk0.body.length - 1) },
              });
            };
            const shortDeclaredOutcome = yield* Effect.gen(function* () {
              const src = yield* LedgerJoinSource;
              const first = yield* Effect.result(src.readSnapshot(digest, chunk0.body.length));
              const second = yield* src.readSnapshot(digest, chunk0.body.length);
              return { first, second };
            }).pipe(
              Effect.provide(
                labJoinSource({
                  baseUrl: host.baseUrl,
                  genesis: f.anchor,
                  fetch: shortDeclaredFetch,
                })
              )
            );
            expect(refusalOf(shortDeclaredOutcome.first)).toEqual(
              expect.objectContaining({ status: 200, code: 'truncated' })
            );
            expect(shortBodyPulled).toBe(false);
            expect(shortDeclaredOutcome.second.length).toBe(chunk0.body.length);

            let tightenedManifestFetches = 0;
            let tightenedChunkFetches = 0;
            const tightenedEntered = yield* Deferred.make<void>();
            const tightenedRelease = yield* Deferred.make<void>();
            const tightenedFetch: typeof globalThis.fetch = async (input, init) => {
              const url = new Request(input, init).url;
              if (url.endsWith('/manifest')) {
                tightenedManifestFetches++;
                if (tightenedManifestFetches === 1) {
                  Deferred.doneUnsafe(tightenedEntered, Exit.void);
                  await Effect.runPromise(Deferred.await(tightenedRelease));
                }
              } else if (url.includes('/chunks/')) {
                tightenedChunkFetches++;
              }
              return joinerAuth.fetch(input, init);
            };
            const tightenedOutcome = yield* Effect.gen(function* () {
              const src = yield* LedgerJoinSource;
              const wideFiber = yield* Effect.forkChild(
                Effect.result(src.readSnapshot(digest, chunk0.body.length))
              );
              yield* Deferred.await(tightenedEntered);
              const tightFiber = yield* Effect.forkChild(
                Effect.result(src.readSnapshot(digest, chunk0.body.length - 1))
              );
              yield* Effect.yieldNow;
              Deferred.doneUnsafe(tightenedRelease, Exit.void);
              const [wide, tight] = yield* Effect.all([
                Fiber.join(wideFiber),
                Fiber.join(tightFiber),
              ]);
              const retryWide = yield* src.readSnapshot(digest, chunk0.body.length);
              return { wide, tight, retryWide };
            }).pipe(
              Effect.provide(
                labJoinSource({
                  baseUrl: host.baseUrl,
                  genesis: f.anchor,
                  fetch: tightenedFetch,
                })
              )
            );
            expect(refusalOf(tightenedOutcome.wide)).toEqual(
              expect.objectContaining({ code: 'oversize' })
            );
            expect(refusalOf(tightenedOutcome.tight)).toEqual(
              expect.objectContaining({ code: 'oversize' })
            );
            expect(tightenedManifestFetches).toBe(2);
            expect(tightenedChunkFetches).toBe(1);
            expect(tightenedOutcome.retryWide.length).toBe(chunk0.body.length);

            let stalledStreamCancelled = false;
            const stalledAt100 = yield* Deferred.make<void>();
            const stalledManifestFetch: typeof globalThis.fetch = async (input, init) => {
              const url = new Request(input, init).url;
              if (!url.endsWith('/manifest')) return joinerAuth.fetch(input, init);
              let sent = false;
              const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (!sent) {
                    sent = true;
                    controller.enqueue(new Uint8Array(100));
                    return;
                  }
                  Deferred.doneUnsafe(stalledAt100, Exit.void);
                  return new Promise<void>(() => {});
                },
                cancel() {
                  stalledStreamCancelled = true;
                },
              });
              return new Response(body, {
                status: 200,
                headers: { 'content-length': '120' },
              });
            };
            const stalledOutcome = yield* Effect.gen(function* () {
              const src = yield* LedgerJoinSource;
              const wideFiber = yield* Effect.forkChild(
                Effect.result(src.readSnapshot(digest, 4 * 1024 * 1024))
              );
              yield* Deferred.await(stalledAt100);
              const tightFiber = yield* Effect.forkChild(
                Effect.result(src.readSnapshot(digest, 1024))
              );
              const [wide, tight] = yield* Effect.all([
                Fiber.join(wideFiber),
                Fiber.join(tightFiber),
              ]);
              return { wide, tight };
            }).pipe(
              Effect.provide(
                labJoinSource({
                  baseUrl: host.baseUrl,
                  genesis: f.anchor,
                  fetch: stalledManifestFetch,
                })
              )
            );
            expect(refusalOf(stalledOutcome.wide)).toEqual(
              expect.objectContaining({ status: 200, code: 'oversize' })
            );
            expect(refusalOf(stalledOutcome.tight)).toEqual(
              expect.objectContaining({ status: 200, code: 'oversize' })
            );
            expect(stalledStreamCancelled).toBe(true);

            let overDeclaredCancelled = false;
            const overDeclaredFetch: typeof globalThis.fetch = async (input, init) => {
              const url = new Request(input, init).url;
              if (!url.endsWith('/manifest')) return joinerAuth.fetch(input, init);
              let sent = false;
              const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (!sent) {
                    sent = true;
                    controller.enqueue(new Uint8Array(81));
                    return;
                  }
                  return new Promise<void>(() => {});
                },
                cancel() {
                  overDeclaredCancelled = true;
                },
              });
              return new Response(body, {
                status: 200,
                headers: { 'content-length': '80' },
              });
            };
            const overDeclaredOutcome = yield* Effect.gen(function* () {
              const src = yield* LedgerJoinSource;
              return yield* Effect.result(src.readSnapshot(digest, 4 * 1024 * 1024));
            }).pipe(
              Effect.provide(
                labJoinSource({
                  baseUrl: host.baseUrl,
                  genesis: f.anchor,
                  fetch: overDeclaredFetch,
                })
              )
            );
            expect(refusalOf(overDeclaredOutcome)).toEqual(
              expect.objectContaining({ status: 200, code: 'oversize' })
            );
            expect(overDeclaredCancelled).toBe(true);
          })
        )
      );
    } finally {
      await f.close();
    }
  }, 180_000);
});
