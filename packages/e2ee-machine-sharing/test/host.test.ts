import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it, expect } from 'vitest';
import { Clock, Deferred, Effect, Exit, Fiber, Result, Scope } from 'effect';
import * as P from '@lody/e2ee-core/protocol';
import { disposeEpochKey } from '@lody/e2ee-core/internal';
import { envelopeFixture } from '../../e2ee-core/test/keys/fixture';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import {
  makeMachineSharingHost,
  makeLazyMachineSharingHost,
  MachineSharingError,
  type OpenMachineSharingStore,
  type SharingRemote,
} from '../src';
import { openSqliteMachineSharingStore } from '../src/sqlite';
import { openIndexedDbMachineSharingStore } from '../src/indexeddb';
import type { E2eeMachineSharingVersion, E2eeMachineSharingHeadState } from '@lody/platform';

const hex = (v: { toBytes(): Uint8Array }) => Buffer.from(v.toBytes()).toString('hex');
const ok = Result.getOrThrow;
/** Every case runs once per store: the desktop's SQLite file, then the browser's
 * IndexedDB (fake-indexeddb in Node). Same names reopen the same storage in one case. */
type Backend = {
  readonly name: 'sqlite' | 'indexeddb';
  readonly storeFor: (name: string) => OpenMachineSharingStore;
  /** A store whose open fails until `repair` runs, as a missing directory does. */
  readonly broken: () => { store: OpenMachineSharingStore; repair: () => Promise<void> };
  readonly cleanup: () => Promise<void>;
};
const backends: readonly (() => Promise<Backend>)[] = [
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sharing-host-'));
    return {
      name: 'sqlite',
      storeFor: (name) => openSqliteMachineSharingStore(join(directory, `${name}.sqlite`)),
      broken: () => ({
        store: openSqliteMachineSharingStore(join(directory, 'missing', 'policy.sqlite')),
        repair: async () => {
          const { mkdir } = await import('node:fs/promises');
          await mkdir(join(directory, 'missing'));
        },
      }),
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  },
  async () => {
    const environment = { indexedDB: new IDBFactory(), IDBKeyRange };
    return {
      name: 'indexeddb',
      storeFor: (name) => openIndexedDbMachineSharingStore(name, environment),
      broken: () => {
        let repaired = false;
        return {
          store: Effect.suspend(() =>
            repaired
              ? openIndexedDbMachineSharingStore('policy', environment)
              : Effect.fail(new MachineSharingError({ code: 'sharing_storage' }))
          ),
          repair: async () => {
            repaired = true;
          },
        };
      },
      cleanup: async () => {},
    };
  },
];
const setup = Effect.fnUntraced(function* (backend: Backend) {
  const f = envelopeFixture(1);
  yield* Effect.addFinalizer(() => Effect.sync(() => disposeEpochKey(f.secret)));
  let view = f.view();
  const bob = f.ed(20);
  const { request } = yield* P.prepareMemberJoin({
    genesis: view.genesis,
    requestId: ok(P.Bytes.requestId(new Uint8Array(16).fill(20))),
    userId: ok(P.Bytes.userId(new Uint8Array(32).fill(20))),
    expiresAt: null,
    signer: bob.ledgerSigner,
  });
  const memberRecord = yield* P.signLedgerRecord(
    ok(
      P.prepareLedgerCommand(view, f.owner.deviceId, {
        _tag: 'AdmitMember',
        membershipId: ok(P.Bytes.membershipId(new Uint8Array(16).fill(20))),
        request,
      })
    ),
    f.owner.ledgerSigner
  );
  view = ok(
    P.extendLedger(view, [memberRecord], {
      head: P.hashRecordBytes(memberRecord),
      length: view.length + 1,
    })
  );
  let originals = [...f.records(), memberRecord];
  let head: E2eeMachineSharingHeadState | null = null;
  const versions = new Map<number, E2eeMachineSharingVersion>();
  const requests = new Map<string, E2eeMachineSharingVersion>();
  const io = {
    proofUnavailable: false,
    offline: false,
    lost: false,
    wall: 100,
    mono: 100,
    reads: 0,
    commits: 0,
  };
  const network = <A>(work: () => A) =>
    Effect.try({
      try: () => {
        if (io.offline) throw new Error('offline');
        return work();
      },
      catch: (e) => e,
    });
  const remote: SharingRemote = {
    readHead: () =>
      network(() => {
        io.reads++;
        return head;
      }),
    readVersion: (input) => network(() => versions.get(input.revision) ?? null),
    readRequest: (input) => network(() => requests.get(input.requestId) ?? null),
    commit: (input) =>
      network(() => {
        io.commits++;
        if (
          input.expectedHead?.revision !== head?.revision ||
          input.expectedHead?.digest !== head?.digest ||
          input.expectedHead?.status !== head?.status
        )
          return { status: 'conflict' as const, head };
        const { credential: _, expectedHead: __, ...original } = input;
        const version = {
          ...original,
          digest: ok(P.machineSharingDigest(Buffer.from(input.frameHex, 'hex'))),
        };
        versions.set(input.revision, version);
        requests.set(input.requestId, version);
        const { revision, digest } = version;
        head = {
          workspaceId: input.workspaceId,
          genesisHash: input.genesisHash,
          machineId: input.machineId,
          ownerMembershipId: input.ownerMembershipId,
          generation: input.generation,
          status: 'active',
          revision,
          digest,
        };
        if (io.lost) throw new Error('lost acknowledgement');
        return { status: 'committed' as const, version };
      }),
  };
  const base = yield* Clock.Clock;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => io.wall,
    currentTimeNanosUnsafe: () => BigInt(io.wall) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(io.wall) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(io.mono) * 1_000_000n,
    sleep: base.sleep.bind(base),
    currentTimeMillis: Effect.sync(() => io.wall),
    monotonicTimeNanos: Effect.sync(() => BigInt(io.mono) * 1_000_000n),
  };
  const make = (name: string, signer = f.owner.ledgerSigner) =>
    makeMachineSharingHost({
      store: backend.storeFor(name),
      workspaceId: 'workspace',
      genesisHash: hex(view.genesis),
      signer,
      ledger: () => Effect.sync(() => view),
      refreshLedger: () => network(() => undefined),
      admissionHistory: () =>
        Effect.succeed(
          io.proofUnavailable
            ? []
            : originals.map((record, index) => ({ record, length: index + 1 }))
        ),
      readEpochKey: () => Effect.succeed(f.secret),
      credential: 'synthetic-secret',
    }).pipe(Effect.provideService(Clock.Clock, clock));
  const run = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    work.pipe(Effect.provideService(Clock.Clock, clock));
  const owner = yield* make('owner');
  const machine = yield* make('machine', f.phone.ledgerSigner);
  return {
    backend,
    f,
    bob,
    owner,
    machine,
    remote,
    io,
    make,
    run,
    versions,
    setHead: (value: E2eeMachineSharingHeadState | null) => {
      head = value;
    },
    newResource: () => {
      head = null;
      versions.clear();
      requests.clear();
    },
    append: Effect.fnUntraced(function* (command: Parameters<typeof P.prepareLedgerCommand>[2]) {
      const record = yield* P.signLedgerRecord(
        ok(P.prepareLedgerCommand(view, f.owner.deviceId, command)),
        f.owner.ledgerSigner
      );
      view = ok(
        P.extendLedger(view, [record], { head: P.hashRecordBytes(record), length: view.length + 1 })
      );
      originals.push(record);
    }),
    head: () => head,
    view: () => view,
    setView: (v: P.LedgerView) => {
      view = v;
    },
  };
});
async function test(
  body: (
    f: Effect.Success<ReturnType<typeof setup>>
  ) => Effect.Effect<unknown, unknown, Scope.Scope>
) {
  for (const open of backends) {
    const backend = await open();
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const f = yield* setup(backend);
            return yield* body(f);
          })
        )
      );
    } catch (error) {
      if (error instanceof Error) error.message = `[${backend.name} store] ${error.message}`;
      throw error;
    } finally {
      await backend.cleanup();
    }
  }
}
const change = { kind: 'project', localProjectId: 'project-a', sharedWithTeam: true } as const;
const rid = (n: number) => n.toString(16).padStart(32, '0');
describe('native machine-sharing control and execution', () => {
  for (const denied of ['machine', 'project'] as const) {
    it(`refreshes a cached ${denied} denial before refusing a newly shared project`, () =>
      test((f) =>
        Effect.gen(function* () {
          const write = (n: number, update: Parameters<typeof f.owner.write>[3]) =>
            f.run(
              f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(n), update, f.remote)
            );
          yield* write(
            1,
            denied === 'machine'
              ? { kind: 'machine', sharedWithTeam: false }
              : { kind: 'project', localProjectId: 'other', sharedWithTeam: true }
          );
          yield* f.run(f.machine.read('fixture-machine', f.remote));
          yield* write(2, change);
          const decision = yield* f.run(
            f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
          );
          expect(decision).toMatchObject({ allowed: true, reason: 'team' });
          expect(
            'isCurrent' in decision &&
              typeof decision.isCurrent === 'function' &&
              decision.isCurrent()
          ).toBe(true);
        })
      ));
  }
  it('shares concurrent denial refreshes and retries after the five-second window', () =>
    test((f) =>
      Effect.gen(function* () {
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            hex(f.f.phone.deviceId),
            rid(1),
            { kind: 'machine', sharedWithTeam: false },
            f.remote
          )
        );
        yield* f.run(f.machine.read('fixture-machine', f.remote));
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let reads = 0;
        const remote: SharingRemote = {
          ...f.remote,
          readHead: (input) =>
            Effect.gen(function* () {
              reads++;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
              return yield* f.remote.readHead(input);
            }),
        };
        const authorize = () =>
          f.run(f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', remote));
        const first = yield* Effect.forkChild(authorize());
        yield* Deferred.await(entered);
        const second = yield* Effect.forkChild(authorize());
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(first)).toMatchObject({
          allowed: false,
          reason: 'machine-not-shared',
        });
        expect(yield* Fiber.join(second)).toMatchObject({
          allowed: false,
          reason: 'machine-not-shared',
        });
        expect(reads).toBe(1);
        yield* f.run(
          f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(2), change, f.remote)
        );
        f.io.wall += 4_999;
        f.io.mono += 4_999;
        expect(yield* authorize()).toMatchObject({ allowed: false, reason: 'machine-not-shared' });
        expect(reads).toBe(1);
        f.io.wall++;
        f.io.mono++;
        expect(yield* authorize()).toMatchObject({ allowed: true, reason: 'team' });
        expect(reads).toBe(2);
      })
    ));
  it('shares one authenticated read among concurrent cold dispatch checks', () =>
    test((f) =>
      Effect.gen(function* () {
        yield* f.run(
          f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
        );
        // A restarted machine host: no RAM grant, only the persisted pin.
        const cold = yield* f.make('machine', f.f.phone.ledgerSigner);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let heads = 0;
        let versions = 0;
        const remote: SharingRemote = {
          ...f.remote,
          readHead: (input) =>
            Effect.gen(function* () {
              heads++;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
              return yield* f.remote.readHead(input);
            }),
          readVersion: (input) => {
            versions++;
            return f.remote.readVersion(input);
          },
        };
        const authorize = () =>
          f.run(cold.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', remote));
        const first = yield* Effect.forkChild(authorize());
        yield* Deferred.await(entered);
        const second = yield* Effect.forkChild(authorize());
        const third = yield* Effect.forkChild(authorize());
        yield* Deferred.succeed(release, undefined);
        for (const fiber of [first, second, third])
          expect(yield* Fiber.join(fiber)).toMatchObject({ allowed: true, reason: 'team' });
        expect(heads).toBe(1);
        expect(versions).toBeLessThanOrEqual(1);
        // Warm: the shared read filled the cache for every later dispatch.
        expect(yield* authorize()).toMatchObject({ allowed: true, reason: 'team' });
        expect(heads).toBe(1);
      })
    ));
  it('uses an inlined original from readHead instead of a second readVersion round trip', () =>
    test((f) =>
      Effect.gen(function* () {
        yield* f.run(
          f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
        );
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            hex(f.f.phone.deviceId),
            rid(2),
            { kind: 'project', localProjectId: 'project-b', sharedWithTeam: true },
            f.remote
          )
        );
        let versions = 0;
        const inlining = (version: (head: E2eeMachineSharingHeadState) => unknown) =>
          ({
            ...f.remote,
            readHead: (input) =>
              Effect.map(f.remote.readHead(input), (head) =>
                head?.status === 'active' ? { ...head, version: version(head) } : head
              ),
            readVersion: (input) => {
              versions++;
              return f.remote.readVersion(input);
            },
          }) as SharingRemote;
        // This machine host last pinned revision 1: revision 2 needs its original.
        yield* f.run(f.machine.read('fixture-machine', f.remote));
        const fresh = yield* f.make('machine-inline', f.f.phone.ledgerSigner);
        const decision = yield* f.run(
          fresh.authorize(
            'fixture-machine',
            hex(f.bob.publicKey),
            'project-b',
            inlining((head) => f.versions.get(head.revision))
          )
        );
        expect(decision).toMatchObject({ allowed: true, reason: 'team' });
        expect(versions).toBe(0);
        // An inlined original for a different head is ignored, never trusted.
        const other = yield* f.make('machine-mismatch', f.f.phone.ledgerSigner);
        const mismatched = yield* f.run(
          other.authorize(
            'fixture-machine',
            hex(f.bob.publicKey),
            'project-b',
            inlining(() => f.versions.get(1))
          )
        );
        expect(mismatched).toMatchObject({ allowed: true, reason: 'team' });
        expect(versions).toBe(1);
        // The persisted pin stays the plain head: a restarted host reads it back and
        // verifies the same revision from its retained original.
        const reopened = yield* f.make('machine-inline', f.f.phone.ledgerSigner);
        expect(
          yield* f.run(
            reopened.authorize('fixture-machine', hex(f.bob.publicKey), 'project-b', f.remote)
          )
        ).toMatchObject({ allowed: true, reason: 'team' });
        expect(versions).toBe(1);
      })
    ));
  it('keeps the accepted denial through a failed refresh without caching a grant', () =>
    test((f) =>
      Effect.gen(function* () {
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            hex(f.f.phone.deviceId),
            rid(1),
            { kind: 'machine', sharedWithTeam: false },
            f.remote
          )
        );
        yield* f.run(f.machine.read('fixture-machine', f.remote));
        yield* f.run(
          f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(2), change, f.remote)
        );
        let attempts = 0;
        const remote: SharingRemote = {
          ...f.remote,
          readHead: () =>
            Effect.suspend(() => {
              attempts++;
              return Effect.fail(new Error('offline'));
            }),
        };
        const authorize = () =>
          f.run(f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', remote));
        expect(yield* authorize()).toMatchObject({ allowed: false, reason: 'machine-not-shared' });
        expect(yield* authorize()).toMatchObject({ allowed: false, reason: 'machine-not-shared' });
        expect(attempts).toBe(1);
        expect(f.machine.inspectCache('fixture-machine')).toEqual({
          cachedPolicies: 0,
          cachedExecutionGrants: 0,
        });
        expect(
          yield* f.run(f.machine.knownDenial('fixture-machine', hex(f.bob.publicKey), 'project-a'))
        ).toMatchObject({ allowed: false, reason: 'machine-not-shared' });
        f.io.wall += 5_000;
        f.io.mono += 5_000;
        expect(
          yield* f.run(
            f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
          )
        ).toMatchObject({ allowed: true, reason: 'team' });
      })
    ));
  it('fences a denial refresh invalidated while its newly granted head is in flight', () =>
    test((f) =>
      Effect.gen(function* () {
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            hex(f.f.phone.deviceId),
            rid(1),
            { kind: 'machine', sharedWithTeam: false },
            f.remote
          )
        );
        yield* f.run(f.machine.read('fixture-machine', f.remote));
        yield* f.run(
          f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(2), change, f.remote)
        );
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const remote: SharingRemote = {
          ...f.remote,
          readHead: (input) =>
            Effect.gen(function* () {
              const head = yield* f.remote.readHead(input);
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
              return head;
            }),
        };
        const waiting = yield* Effect.forkChild(
          f
            .run(f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', remote))
            .pipe(Effect.result)
        );
        yield* Deferred.await(entered);
        f.machine.invalidate();
        yield* Deferred.succeed(release, undefined);
        const outcome = yield* Fiber.join(waiting);
        expect(Result.isFailure(outcome) || !outcome.success.allowed).toBe(true);
        expect(f.machine.inspectCache('fixture-machine')).toEqual({
          cachedPolicies: 0,
          cachedExecutionGrants: 0,
        });
        expect(
          yield* f.run(
            f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
          )
        ).toMatchObject({ allowed: true, reason: 'team' });
      })
    ));
  it('opens and updates the latest signed policy without fetching missing intermediate revisions', () =>
    test((f) =>
      Effect.gen(function* () {
        const generation = hex(f.f.phone.deviceId);
        yield* f.run(f.owner.write('fixture-machine', generation, rid(1), change, f.remote));
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            generation,
            rid(2),
            { ...change, localProjectId: 'project-b' },
            f.remote
          )
        );
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            generation,
            rid(3),
            { ...change, localProjectId: 'project-c' },
            f.remote
          )
        );
        f.versions.delete(1);
        f.versions.delete(2);
        const cold = yield* f.make('cold-latest', f.bob.ledgerSigner);
        expect(yield* f.run(cold.read('fixture-machine', f.remote))).toMatchObject({
          head: { revision: 3 },
          projects: ['project-a', 'project-b', 'project-c'],
        });
        const writer = yield* f.make('cold-writer');
        yield* f.run(
          writer.write(
            'fixture-machine',
            generation,
            rid(4),
            { kind: 'session', sessionId: 'session-a', audience: 'team' as const, level: 'read' },
            f.remote
          )
        );
        expect(yield* f.run(cold.read('fixture-machine', f.remote))).toMatchObject({
          head: { revision: 4 },
          sessions: [{ sessionId: 'session-a', audience: 'team' as const, level: 'read' }],
        });
      })
    ));
  it('retains owner-only session grants across restart and revokes without opening execution', () =>
    test((f) =>
      Effect.gen(function* () {
        const generation = hex(f.f.phone.deviceId);
        const member = yield* f.make('member-session-reader', f.bob.ledgerSigner);
        const grant = {
          kind: 'session',
          sessionId: 'session-a',
          audience: 'team' as const,
          level: 'read',
        } as const;
        const denied = yield* Effect.result(
          f.run(member.write('fixture-machine', generation, rid(1), grant, f.remote))
        );
        expect(Result.isFailure(denied) && denied.failure).toMatchObject({
          code: 'machine_not_owned',
        });
        yield* f.run(f.owner.write('fixture-machine', generation, rid(1), grant, f.remote));
        const reopened = yield* f.make('new-session-reader', f.bob.ledgerSigner);
        expect(yield* f.run(reopened.read('fixture-machine', f.remote))).toMatchObject({
          canManage: false,
          sharedWithTeam: false,
          projects: [],
          sessions: [{ sessionId: 'session-a', audience: 'team' as const, level: 'read' }],
        });
        const admission = yield* f.run(reopened.readSessionAccess('fixture-machine', f.remote));
        expect(admission.isCurrent()).toBe(true);
        // Another unchanged read must not invalidate an active poll.
        yield* f.run(reopened.readSessionAccess('fixture-machine', f.remote));
        expect(admission.isCurrent()).toBe(true);
        expect(
          yield* f.run(
            f.machine.authorize('fixture-machine', hex(f.bob.publicKey), undefined, f.remote)
          )
        ).toMatchObject({
          allowed: false,
          reason: 'machine-not-shared',
        });
        yield* f.run(
          f.owner.write('fixture-machine', generation, rid(2), { ...grant, level: null }, f.remote)
        );
        expect(yield* f.run(reopened.read('fixture-machine', f.remote))).toMatchObject({
          sessions: [],
          sharedWithTeam: false,
        });
        expect(admission.isCurrent()).toBe(false);
        const withdrawn = yield* f.run(reopened.readSessionAccess('fixture-machine', f.remote));
        expect(withdrawn.view.sessions).toEqual([]);
        reopened.invalidate();
        expect(withdrawn.isCurrent()).toBe(false);
      })
    ));
  it('reconciles a lost commit after restart using exact originals and no second publication', () =>
    test((f) =>
      Effect.gen(function* () {
        f.io.lost = true;
        const scope = yield* Scope.make();
        const owner = yield* f.make('writer').pipe(Scope.provide(scope));
        expect(
          yield* f.run(
            owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
          )
        ).toEqual({
          status: 'pending',
          requestId: rid(1),
        });
        const original = f.versions.get(1)?.frameHex;
        yield* Scope.close(scope, Exit.void);
        const reopened = yield* f.make('writer');
        f.io.offline = true;
        expect(yield* f.run(reopened.read('fixture-machine', f.remote))).toMatchObject({
          unavailable: true,
          pendingRequest: { requestId: rid(1), change },
        });
        f.io.offline = false;
        expect(
          yield* f.run(
            reopened.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
          )
        ).toEqual({
          status: 'saved',
          requestId: rid(1),
        });
        expect(f.versions.get(1)?.frameHex).toBe(original);
        expect(f.io.commits).toBe(1);
        expect(
          Result.isFailure(
            yield* Effect.result(
              reopened.write(
                'fixture-machine',
                hex(f.f.phone.deviceId),
                rid(1),
                { kind: 'machine', sharedWithTeam: false },
                f.remote
              )
            )
          )
        ).toBe(true);
      })
    ));
  it('requires both switches, honors known withdrawal, and rejects rollback after reopen', () =>
    test((f) =>
      Effect.gen(function* () {
        const lifetime = yield* Scope.make();
        const machine = yield* f
          .make('retained-machine', f.f.phone.ledgerSigner)
          .pipe(Scope.provide(lifetime));
        yield* f.run(
          f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
        );
        const allow = () =>
          f.run(machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote));
        expect(yield* allow()).toMatchObject({ allowed: true, reason: 'team' });
        expect(
          yield* f.run(
            machine.authorize('fixture-machine', hex(f.bob.publicKey), 'private', f.remote)
          )
        ).toMatchObject({ allowed: false, reason: 'project-not-shared' });
        const old = f.head();
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            hex(f.f.phone.deviceId),
            rid(2),
            { kind: 'machine', sharedWithTeam: false },
            f.remote
          )
        );
        // Not yet observed by this host: the owner-approved < 15 minute read keeps its grant.
        expect(yield* allow()).toMatchObject({ allowed: true, reason: 'team' });
        yield* f.run(machine.read('fixture-machine', f.remote));
        expect(yield* allow()).toMatchObject({ allowed: false, reason: 'machine-not-shared' });
        f.setHead(old);
        machine.invalidate();
        // The rollback is rejected and the retained verified withdrawal still decides.
        expect(yield* allow()).toMatchObject({ allowed: false, reason: 'machine-not-shared' });
        yield* Scope.close(lifetime, Exit.void);
        const reopened = yield* f.make('retained-machine', f.f.phone.ledgerSigner);
        // The same durable resource remembers revision two after its owner has closed.
        expect(
          Result.isFailure(yield* Effect.result(f.run(reopened.read('fixture-machine', f.remote))))
        ).toBe(true);
      })
    ));
  it('keeps a verified withdrawal known through refresh failure and restart until a newer grant', () =>
    test((f) =>
      Effect.gen(function* () {
        const lifetime = yield* Scope.make();
        const member = yield* f.make('member', f.bob.ledgerSigner).pipe(Scope.provide(lifetime));
        const bob = hex(f.bob.publicKey);
        yield* f.run(
          f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
        );
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            hex(f.f.phone.deviceId),
            rid(2),
            { kind: 'machine', sharedWithTeam: false },
            f.remote
          )
        );
        yield* f.run(member.read('fixture-machine', f.remote));
        const decide = (host: typeof member) =>
          f.run(host.authorize('fixture-machine', bob, undefined, f.remote));
        const withdrawn = { allowed: false, reason: 'machine-not-shared' };
        expect(yield* decide(member)).toMatchObject(withdrawn);
        // The cached read expires and every refresh fails: the withdrawal stays known.
        f.io.offline = true;
        f.io.wall += 900_000;
        f.io.mono += 900_000;
        member.invalidate();
        expect(yield* decide(member)).toMatchObject(withdrawn);
        expect(yield* f.run(member.knownDenial('fixture-machine', bob, undefined))).toMatchObject(
          withdrawn
        );
        yield* Scope.close(lifetime, Exit.void);
        const reopened = yield* f.make('member', f.bob.ledgerSigner);
        expect(yield* decide(reopened)).toMatchObject(withdrawn);
        // Only a newer verified grant releases it.
        f.io.offline = false;
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            hex(f.f.phone.deviceId),
            rid(3),
            { kind: 'machine', sharedWithTeam: true },
            f.remote
          )
        );
        expect(yield* decide(reopened)).toMatchObject({ allowed: true, reason: 'team' });
        expect(
          yield* f.run(reopened.knownDenial('fixture-machine', bob, undefined))
        ).toBeUndefined();
      })
    ));
  it('uses strict read-start wall and monotonic freshness, and restart never renews it', () =>
    test((f) =>
      Effect.gen(function* () {
        yield* f.run(
          f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
        );
        const allow = () =>
          f.run(
            f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
          );
        expect(yield* allow()).toMatchObject({ allowed: true });
        f.io.offline = true;
        f.io.wall += 899_999;
        f.io.mono += 899_999;
        expect(yield* allow()).toMatchObject({ allowed: true });
        f.io.wall++;
        f.io.mono++;
        expect(Result.isFailure(yield* Effect.result(allow()))).toBe(true);
      })
    ));
});

it('retains private defaults for a missing policy and refuses a machine writer', () =>
  test((f) =>
    Effect.gen(function* () {
      expect(yield* f.run(f.owner.read('fixture-machine', f.remote))).toMatchObject({
        canManage: true,
        sharedWithTeam: false,
        head: null,
        signer: null,
        needsResign: false,
      });
      expect(yield* f.run(f.machine.read('fixture-machine', f.remote))).toMatchObject({
        canManage: false,
        sharedWithTeam: false,
      });
      const viewer = yield* f.make('viewer', f.bob.ledgerSigner);
      expect(yield* f.run(viewer.read('fixture-machine', f.remote))).toMatchObject({
        canManage: false,
        sharedWithTeam: false,
        deniedReason: 'e2ee_machine_not_shared',
      });
      expect(
        yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.bob.publicKey), undefined, f.remote)
        )
      ).toMatchObject({ allowed: false });
      expect(
        yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.f.owner.publicKey), undefined, f.remote)
        )
      ).toMatchObject({ allowed: true, reason: 'owner' });
      expect(
        Result.isFailure(
          yield* Effect.result(
            f.machine.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
          )
        )
      ).toBe(true);
      expect(f.io.commits).toBe(0);
    })
  ));

it('applies a narrow owner intent to fresh state without overwriting another window project changes', () =>
  test((f) =>
    Effect.gen(function* () {
      const generation = hex(f.f.phone.deviceId);
      yield* f.run(f.owner.write('fixture-machine', generation, rid(1), change, f.remote));
      const another = yield* f.make('another-owner-window');
      yield* f.run(
        another.write(
          'fixture-machine',
          generation,
          rid(2),
          {
            kind: 'project',
            localProjectId: 'project-b',
            sharedWithTeam: true,
          },
          f.remote
        )
      );
      // The first window still shows revision one; only its requested project changes.
      yield* f.run(
        f.owner.write(
          'fixture-machine',
          generation,
          rid(3),
          {
            kind: 'project',
            localProjectId: 'project-a',
            sharedWithTeam: false,
          },
          f.remote
        )
      );
      expect(yield* f.run(f.owner.read('fixture-machine', f.remote))).toMatchObject({
        head: { revision: 3 },
        sharedWithTeam: true,
        projects: ['project-b'],
      });
      yield* f.run(
        f.owner.write(
          'fixture-machine',
          generation,
          rid(4),
          {
            kind: 'machine',
            sharedWithTeam: false,
          },
          f.remote
        )
      );
      expect(yield* f.run(another.read('fixture-machine', f.remote))).toMatchObject({
        head: { revision: 4 },
        sharedWithTeam: false,
        projects: ['project-b'],
      });
    })
  ));

it('does not rebase a confirmed CAS conflict or replace its original on retry', () =>
  test((f) =>
    Effect.gen(function* () {
      yield* f.run(
        f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
      );
      const race: SharingRemote = {
        ...f.remote,
        commit: () => Effect.succeed({ status: 'conflict', head: f.head() }),
      };
      expect(
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            hex(f.f.phone.deviceId),
            rid(2),
            { kind: 'machine', sharedWithTeam: false },
            race
          )
        )
      ).toEqual({ status: 'conflict', requestId: rid(2) });
      expect(
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            hex(f.f.phone.deviceId),
            rid(2),
            { kind: 'machine', sharedWithTeam: false },
            f.remote
          )
        )
      ).toEqual({ status: 'conflict', requestId: rid(2) });
      expect(f.io.commits).toBe(1);
      expect((yield* f.run(f.owner.read('fixture-machine', f.remote))).projects).toEqual([
        'project-a',
      ]);
    })
  ));

it('keeps the accepted sharing list usable after issuer revocation and re-signs it intact', () =>
  test((f) =>
    Effect.gen(function* () {
      yield* f.run(
        f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
      );
      yield* f.run(
        f.owner.write(
          'fixture-machine',
          hex(f.f.phone.deviceId),
          rid(98),
          {
            kind: 'session',
            sessionId: 'retained-history',
            audience: { userId: 'reader-account' },
            level: 'read',
          },
          f.remote
        )
      );
      expect(
        yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
        )
      ).toMatchObject({ allowed: true });
      // Admit another personal device before the issuer revokes itself through that device.
      const second = f.f.ed(21);
      let view = f.view();
      const admission = yield* P.prepareDeviceAdmission({
        genesis: view.genesis,
        membershipId: view.inspectState().owner,
        kind: 'personal',
        signer: second.ledgerSigner,
      });
      const add = yield* P.signLedgerRecord(
        ok(P.prepareLedgerCommand(view, f.f.owner.deviceId, admission.command)),
        f.f.owner.ledgerSigner
      );
      view = ok(
        P.extendLedger(view, [add], { length: view.length + 1, head: P.hashRecordBytes(add) })
      );
      const revoke = yield* P.signLedgerRecord(
        ok(
          P.prepareLedgerCommand(view, second.deviceId, {
            _tag: 'RevokeDevice',
            target: f.f.owner.deviceId,
          })
        ),
        second.ledgerSigner
      );
      view = ok(
        P.extendLedger(view, [revoke], { length: view.length + 1, head: P.hashRecordBytes(revoke) })
      );
      f.setView(view);
      expect(
        yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
        )
      ).toMatchObject({ allowed: true });
      // A stale owner UI cannot use its old personal signer after ledger revocation.
      expect(
        Result.isFailure(
          yield* Effect.result(
            f.run(
              f.owner.write(
                'fixture-machine',
                hex(f.f.phone.deviceId),
                rid(99),
                { kind: 'machine', sharedWithTeam: true },
                f.remote
              )
            )
          )
        )
      ).toBe(true);
      expect(f.head()?.revision).toBe(2);
      const secondHost = yield* f.make('second-personal', second.ledgerSigner);
      expect(yield* f.run(secondHost.read('fixture-machine', f.remote))).toMatchObject({
        canManage: true,
        signer: hex(f.f.owner.deviceId),
        needsResign: true,
        sharedWithTeam: true,
        projects: ['project-a'],
        head: { revision: 2 },
      });
      expect(yield* f.run(f.machine.read('fixture-machine', f.remote))).toMatchObject({
        canManage: false,
        needsResign: true,
      });
      const denied = yield* Effect.result(
        f.run(f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote))
      );
      expect(Result.isSuccess(denied) && denied.success.allowed).toBe(true);
      expect(
        yield* f.run(
          secondHost.write(
            'fixture-machine',
            hex(f.f.phone.deviceId),
            rid(2),
            { kind: 'project', localProjectId: 'project-a', sharedWithTeam: true },
            f.remote
          )
        )
      ).toMatchObject({ status: 'saved' });
      expect(yield* f.run(secondHost.read('fixture-machine', f.remote))).toMatchObject({
        signer: hex(second.deviceId),
        needsResign: false,
        sessions: [
          { sessionId: 'retained-history', audience: { userId: 'reader-account' }, level: 'read' },
        ],
        head: { revision: 3 },
      });
      f.machine.invalidate();
      expect((yield* f.run(f.machine.read('fixture-machine', f.remote))).projects).toEqual([
        'project-a',
      ]);
      expect(
        yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
        )
      ).toMatchObject({ allowed: true });
      const cold = yield* f.make('cold-after-revoke', f.f.phone.ledgerSigner);
      expect(
        yield* f.run(cold.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote))
      ).toMatchObject({ allowed: true });
    })
  ));

it('keeps a withdrawal known after its issuer is revoked, until a newer verified grant', () =>
  test((f) =>
    Effect.gen(function* () {
      const member = yield* f.make('member-after-revoke', f.bob.ledgerSigner);
      const bob = hex(f.bob.publicKey);
      yield* f.run(
        f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
      );
      yield* f.run(
        f.owner.write(
          'fixture-machine',
          hex(f.f.phone.deviceId),
          rid(2),
          { kind: 'machine', sharedWithTeam: false },
          f.remote
        )
      );
      yield* f.run(member.read('fixture-machine', f.remote));
      // The issuer of the withdrawal is then revoked through a second personal device.
      const second = f.f.ed(21);
      let view = f.view();
      const admission = yield* P.prepareDeviceAdmission({
        genesis: view.genesis,
        membershipId: view.inspectState().owner,
        kind: 'personal',
        signer: second.ledgerSigner,
      });
      const add = yield* P.signLedgerRecord(
        ok(P.prepareLedgerCommand(view, f.f.owner.deviceId, admission.command)),
        f.f.owner.ledgerSigner
      );
      view = ok(
        P.extendLedger(view, [add], { length: view.length + 1, head: P.hashRecordBytes(add) })
      );
      const revoke = yield* P.signLedgerRecord(
        ok(
          P.prepareLedgerCommand(view, second.deviceId, {
            _tag: 'RevokeDevice',
            target: f.f.owner.deviceId,
          })
        ),
        second.ledgerSigner
      );
      view = ok(
        P.extendLedger(view, [revoke], { length: view.length + 1, head: P.hashRecordBytes(revoke) })
      );
      f.setView(view);
      // Refreshes fail and the read expires: revocation cannot turn the denial into unknown.
      f.io.offline = true;
      f.io.wall += 900_000;
      f.io.mono += 900_000;
      member.invalidate();
      const withdrawn = { allowed: false, reason: 'machine-not-shared' };
      expect(yield* f.run(member.knownDenial('fixture-machine', bob, undefined))).toMatchObject(
        withdrawn
      );
      expect(
        yield* f.run(member.authorize('fixture-machine', bob, undefined, f.remote))
      ).toMatchObject(withdrawn);
      // A newer grant signed by a currently valid owner device releases it.
      f.io.offline = false;
      const secondHost = yield* f.make('second-after-revoke', second.ledgerSigner);
      yield* f.run(
        secondHost.write(
          'fixture-machine',
          hex(f.f.phone.deviceId),
          rid(3),
          { kind: 'machine', sharedWithTeam: true },
          f.remote
        )
      );
      expect(
        yield* f.run(member.authorize('fixture-machine', bob, undefined, f.remote))
      ).toMatchObject({ allowed: true, reason: 'team' });
    })
  ));

it('persists removal barriers and cannot revive an older active head', () =>
  test((f) =>
    Effect.gen(function* () {
      yield* f.run(
        f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
      );
      yield* f.run(f.machine.read('fixture-machine', f.remote));
      const old = f.head()!;
      f.setHead({ ...old, status: 'removed' });
      expect((yield* f.run(f.machine.read('fixture-machine', f.remote))).removed).toBe(true);
      f.setHead(old);
      expect(
        Result.isFailure(yield* Effect.result(f.run(f.machine.read('fixture-machine', f.remote))))
      ).toBe(true);
    })
  ));

it('charges slow I/O to the cache lifetime and a backward clock never renews it', () =>
  test((f) =>
    Effect.gen(function* () {
      yield* f.run(
        f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
      );
      const slow: SharingRemote = {
        ...f.remote,
        readHead: (input) =>
          Effect.gen(function* () {
            f.io.wall += 120_000;
            f.io.mono += 120_000;
            return yield* f.remote.readHead(input);
          }),
      };
      expect(
        yield* f.run(f.machine.authorize('fixture-machine', hex(f.bob.publicKey), undefined, slow))
      ).toMatchObject({ allowed: true });
      f.io.offline = true;
      f.io.wall += 780_000;
      f.io.mono += 780_000;
      expect(
        Result.isFailure(
          yield* Effect.result(
            f.run(f.machine.authorize('fixture-machine', hex(f.bob.publicKey), undefined, slow))
          )
        )
      ).toBe(true);
      f.io.offline = false;
      expect(
        yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.bob.publicKey), undefined, f.remote)
        )
      ).toMatchObject({ allowed: true });
      f.io.wall--;
      f.io.offline = true;
      expect(
        Result.isFailure(
          yield* Effect.result(
            f.run(f.machine.authorize('fixture-machine', hex(f.bob.publicKey), undefined, f.remote))
          )
        )
      ).toBe(true);
    })
  ));

it('opens policy storage lazily and retries a failed open without touching content owners', () =>
  test((f) =>
    Effect.gen(function* () {
      const broken = f.backend.broken();
      const host = yield* makeLazyMachineSharingHost({
        store: broken.store,
        workspaceId: 'workspace',
        genesisHash: hex(f.view().genesis),
        signer: f.f.phone.ledgerSigner,
        credential: 'synthetic-secret',
        ledger: () => Effect.succeed(f.view()),
        admissionHistory: () =>
          Effect.succeed(f.f.records().map((record, index) => ({ record, length: index + 1 }))),
        readEpochKey: () => Effect.succeed(f.f.secret),
        refreshLedger: () => Effect.void,
      });
      expect(host.inspectCache('fixture-machine')).toEqual({
        cachedPolicies: 0,
        cachedExecutionGrants: 0,
      });
      expect(
        (yield* host.authorize('fixture-machine', hex(f.f.owner.publicKey), 'project-a', f.remote))
          .allowed
      ).toBe(true);
      expect(Result.isFailure(yield* Effect.result(host.read('fixture-machine', f.remote)))).toBe(
        true
      );
      yield* Effect.promise(broken.repair);
      expect((yield* host.read('fixture-machine', f.remote)).sharedWithTeam).toBe(false);
    })
  ));

it('does not publish a delayed old read over a newer verified withdrawal', () =>
  test((f) =>
    Effect.gen(function* () {
      yield* f.run(
        f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
      );
      yield* f.run(f.machine.read('fixture-machine', f.remote));
      const old = f.head();
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const slow: SharingRemote = {
        ...f.remote,
        readHead: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(old)
          ),
      };
      const read = yield* Effect.forkChild(
        f.run(f.machine.read('fixture-machine', slow)).pipe(Effect.result)
      );
      yield* Deferred.await(entered);
      yield* f.run(
        f.owner.write(
          'fixture-machine',
          hex(f.f.phone.deviceId),
          rid(2),
          { kind: 'machine', sharedWithTeam: false },
          f.remote
        )
      );
      expect((yield* f.run(f.machine.read('fixture-machine', f.remote))).sharedWithTeam).toBe(
        false
      );
      yield* Deferred.succeed(release, undefined);
      expect(Result.isFailure(yield* Fiber.join(read))).toBe(true);
      f.io.offline = true;
      expect(
        yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.bob.publicKey), undefined, f.remote)
        )
      ).toMatchObject({ allowed: false, reason: 'machine-not-shared' });
    })
  ));

it('concurrent retries of one intent adopt one retained original before publication', () =>
  test((f) =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let signing = 0;
      const signer = {
        ...f.f.owner.ledgerSigner,
        signDevice: (domain: Uint8Array, encoding: Uint8Array) =>
          Effect.gen(function* () {
            signing++;
            if (signing === 2) yield* Deferred.succeed(ready, undefined);
            yield* Deferred.await(release);
            return yield* f.f.owner.ledgerSigner.signDevice(domain, encoding);
          }),
      };
      const first = yield* f.make('concurrent-writer', signer);
      const second = yield* f.make('concurrent-writer', signer);
      const a = yield* Effect.forkChild(
        f
          .run(first.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote))
          .pipe(Effect.result)
      );
      const b = yield* Effect.forkChild(
        f
          .run(second.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote))
          .pipe(Effect.result)
      );
      yield* Deferred.await(ready);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(a)).toMatchObject({ _tag: 'Success', success: { status: 'saved' } });
      expect(yield* Fiber.join(b)).toMatchObject({ _tag: 'Success', success: { status: 'saved' } });
      expect(f.versions.size).toBe(1);
      expect((yield* f.run(f.machine.read('fixture-machine', f.remote))).projects).toEqual([
        'project-a',
      ]);
    })
  ));

it('isolates pending originals, high water and live caches on same-member machine readmission', () =>
  test((f) =>
    Effect.gen(function* () {
      const old = hex(f.f.phone.deviceId);
      yield* f.run(f.owner.write('fixture-machine', old, rid(1), change, f.remote));
      yield* f.run(
        f.owner.write(
          'fixture-machine',
          old,
          rid(2),
          { kind: 'machine', sharedWithTeam: false },
          f.remote
        )
      );
      f.io.lost = true;
      expect(
        yield* f.run(f.owner.write('fixture-machine', old, rid(3), change, f.remote))
      ).toMatchObject({ status: 'pending' });
      const permitted = yield* f.run(
        f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
      );
      expect(permitted.allowed).toBe(true);
      const replacement = f.f.ed(29);
      yield* f.append({ _tag: 'RevokeDevice', target: f.f.phone.deviceId });
      const admission = yield* P.prepareDeviceAdmission({
        genesis: f.view().genesis,
        membershipId: f.view().inspectState().owner,
        kind: 'machine',
        machineId: 'fixture-machine',
        signer: replacement.ledgerSigner,
      });
      yield* f.append(admission.command);
      f.newResource();
      f.io.lost = false;
      const generation = hex(replacement.deviceId);
      const state = yield* f.run(f.owner.read('fixture-machine', f.remote));
      expect(state).toMatchObject({ generation, head: null, sharedWithTeam: false, projects: [] });
      expect(state.pendingRequest).toBeUndefined();
      expect(
        (yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
        )).allowed
      ).toBe(false);
      expect(
        Result.isFailure(
          yield* Effect.result(f.owner.write('fixture-machine', old, rid(3), change, f.remote))
        )
      ).toBe(true);
      // Reusing an ID in another generation cannot reconcile or retransmit the old original.
      expect(
        yield* f.run(f.owner.write('fixture-machine', generation, rid(3), change, f.remote))
      ).toMatchObject({ status: 'saved' });
      expect(f.head()).toMatchObject({ generation, revision: 1 });
      expect(
        (yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
        )).allowed
      ).toBe(true);
      const reopened = yield* f.make('machine');
      expect(
        (yield* f.run(
          reopened.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
        )).allowed
      ).toBe(true);
    })
  ));

it('gives a member in one process an exact denial after re-pairing, then the new share', () =>
  test((f) =>
    Effect.gen(function* () {
      const member = yield* f.make('member-rejoin', f.bob.ledgerSigner);
      const bob = hex(f.bob.publicKey);
      const old = hex(f.f.phone.deviceId);
      const outcome = () =>
        Effect.result(f.run(member.authorize('fixture-machine', bob, undefined, f.remote)));
      yield* f.run(
        f.owner.write(
          'fixture-machine',
          old,
          rid(1),
          { kind: 'machine', sharedWithTeam: true },
          f.remote
        )
      );
      // The member's process caches a grant for the old generation.
      expect(
        yield* f.run(member.authorize('fixture-machine', bob, undefined, f.remote))
      ).toMatchObject({
        allowed: true,
      });
      const replacement = f.f.ed(29);
      yield* f.append({ _tag: 'RevokeDevice', target: f.f.phone.deviceId });
      yield* f.append(
        (yield* P.prepareDeviceAdmission({
          genesis: f.view().genesis,
          membershipId: f.view().inspectState().owner,
          kind: 'machine',
          machineId: 'fixture-machine',
          signer: replacement.ledgerSigner,
        })).command
      );
      f.newResource();
      const generation = hex(replacement.deviceId);
      expect(yield* f.run(member.read('fixture-machine', f.remote))).toMatchObject({
        generation,
        head: null,
        sharedWithTeam: false,
        deniedReason: 'e2ee_machine_not_shared',
      });
      // A new generation without any owner policy is private: a known denial.
      expect(yield* outcome()).toMatchObject({
        _tag: 'Success',
        success: { allowed: false, reason: 'machine-not-shared' },
      });
      // The owner shares the re-paired machine again: the same process may dispatch.
      yield* f.run(
        f.owner.write(
          'fixture-machine',
          generation,
          rid(2),
          { kind: 'machine', sharedWithTeam: true },
          f.remote
        )
      );
      expect(yield* f.run(member.knownDenial('fixture-machine', bob, undefined))).toBeUndefined();
      expect(yield* outcome()).toMatchObject({
        _tag: 'Success',
        success: { allowed: true, reason: 'team' },
      });
    })
  ));

it('keeps same-member authority when the ledger is temporarily unavailable and retries sharing after recovery', () =>
  test((f) =>
    Effect.gen(function* () {
      yield* f.run(
        f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
      );
      expect(
        (yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
        )).allowed
      ).toBe(true);
      expect(
        yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.f.owner.publicKey), 'project-a', f.remote)
        )
      ).toMatchObject({ allowed: true, reason: 'owner' });
    })
  ));

it('qualifies compact ledger checkpoints from originals and preserves the generation across atomic key replacement', () =>
  test((f) =>
    Effect.gen(function* () {
      const generation = hex(f.f.phone.deviceId);
      yield* f.run(f.owner.write('fixture-machine', generation, rid(1), change, f.remote));
      const replacement = f.f.ed(30);
      const admission = yield* P.prepareDeviceAdmission({
        genesis: f.view().genesis,
        membershipId: f.view().inspectState().owner,
        kind: 'machine',
        machineId: 'fixture-machine',
        signer: replacement.ledgerSigner,
      });
      yield* f.append({ ...admission.command, replaces: f.f.phone.deviceId });
      f.setView(ok(P.restoreVerifiedState(ok(P.exportVerifiedState(f.view())))));
      expect(yield* f.run(f.owner.read('fixture-machine', f.remote))).toMatchObject({
        generation,
        sharedWithTeam: true,
        head: { revision: 1 },
      });
      expect(
        (yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
        )).allowed
      ).toBe(true);
      yield* f.run(
        f.owner.write(
          'fixture-machine',
          generation,
          rid(2),
          { kind: 'machine', sharedWithTeam: false },
          f.remote
        )
      );
      expect(f.head()).toMatchObject({ generation, revision: 2 });
    })
  ));

it('passive cache evidence counts only the requested machine and never renews a grant', () =>
  test((f) =>
    Effect.gen(function* () {
      yield* f.run(
        f.owner.write(
          'fixture-machine',
          hex(f.f.phone.deviceId),
          rid(900),
          { kind: 'machine', sharedWithTeam: true },
          f.remote
        )
      );
      yield* f.run(
        f.machine.authorize('fixture-machine', hex(f.bob.publicKey), undefined, f.remote)
      );
      const before = f.io.reads;
      expect(f.machine.inspectCache('fixture-machine')).toEqual({
        cachedPolicies: 1,
        cachedExecutionGrants: 1,
      });
      expect(f.machine.inspectCache('another-machine')).toEqual({
        cachedPolicies: 0,
        cachedExecutionGrants: 0,
      });
      f.io.wall += 900_001;
      f.io.mono += 900_001;
      expect(f.machine.inspectCache('fixture-machine').cachedExecutionGrants).toBe(1);
      expect(f.io.reads).toBe(before);
      // An expired retained object is observable, not thereby authorized. A real
      // start must refresh; inspecting repeatedly cannot extend the original stamp.
      f.io.offline = true;
      expect(
        Result.isFailure(
          yield* Effect.result(
            f.run(f.machine.authorize('fixture-machine', hex(f.bob.publicKey), undefined, f.remote))
          )
        )
      ).toBe(true);
      expect(f.machine.inspectCache('fixture-machine').cachedExecutionGrants).toBe(0);
      f.machine.stop();
      expect(f.machine.inspectCache('fixture-machine').cachedPolicies).toBe(0);
    })
  ));

it('does not refill a cache from an in-flight read invalidated by a ledger advance', () =>
  test((f) =>
    Effect.gen(function* () {
      yield* f.run(
        f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote)
      );
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const slow: SharingRemote = {
        ...f.remote,
        readHead: (input) =>
          Effect.gen(function* () {
            const head = yield* f.remote.readHead(input);
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            return head;
          }),
      };
      const reading = yield* Effect.forkChild(
        f.run(f.machine.read('fixture-machine', slow)).pipe(Effect.result)
      );
      yield* Deferred.await(entered);
      // Even an unrelated verified change retires the read's captured ledger generation.
      yield* f.append({
        _tag: 'SetRole',
        membershipId: ok(P.Bytes.membershipId(new Uint8Array(16).fill(20))),
        role: 'admin',
      });
      f.machine.invalidate();
      yield* Deferred.succeed(release, undefined);
      expect(Result.isFailure(yield* Fiber.join(reading))).toBe(true);
      expect(f.machine.inspectCache('fixture-machine').cachedExecutionGrants).toBe(0);
      // Recovery starts a new authenticated read; it does not reuse the invalidated one.
      expect(
        yield* f.run(
          f.machine.authorize('fixture-machine', hex(f.bob.publicKey), 'project-a', f.remote)
        )
      ).toMatchObject({ allowed: true });
    })
  ));

for (const revocation of ['member', 'device', 'generation', 'withdrawal'] as const) {
  it(`retires an issued grant immediately on observed ${revocation} revocation`, () =>
    test((f) =>
      Effect.gen(function* () {
        yield* f.append({ _tag: 'DeclareCapabilities', capabilities: [1] });
        yield* f.run(
          f.owner.write(
            'fixture-machine',
            hex(f.f.phone.deviceId),
            rid(1),
            { kind: 'project', localProjectId: 'project-a', sharedWithTeam: true },
            f.remote
          )
        );
        const requester = hex(f.bob.publicKey);
        const grant = yield* f.run(
          f.machine.authorize('fixture-machine', requester, 'project-a', f.remote)
        );
        if (!grant.allowed || !('isCurrent' in grant) || typeof grant.isCurrent !== 'function')
          throw new Error('expected a fenced team grant');
        expect(grant.isCurrent()).toBe(true);
        if (revocation === 'withdrawal') {
          yield* f.run(
            f.owner.write(
              'fixture-machine',
              hex(f.f.phone.deviceId),
              rid(2),
              { kind: 'machine', sharedWithTeam: false },
              f.remote
            )
          );
          // Withdrawal becomes known here; do not change the pre-observation TTL contract.
          yield* f.run(f.machine.read('fixture-machine', f.remote));
        } else {
          if (revocation === 'member') {
            yield* f.append({
              _tag: 'RemoveMember',
              membershipId: ok(P.Bytes.membershipId(new Uint8Array(16).fill(20))),
            });
          } else if (revocation === 'device') {
            yield* f.append({ _tag: 'RevokeDevice', target: f.f.phone.deviceId });
          } else {
            yield* f.append({ _tag: 'RevokeDevice', target: f.f.phone.deviceId });
            const replacement = f.f.ed(29);
            yield* f.append(
              (yield* P.prepareDeviceAdmission({
                genesis: f.view().genesis,
                membershipId: f.view().inspectState().owner,
                kind: 'machine',
                machineId: 'fixture-machine',
                signer: replacement.ledgerSigner,
              })).command
            );
            f.newResource();
          }
          // The desktop's verified-view observer invokes this synchronous fence.
          f.machine.invalidate();
        }
        expect(grant.isCurrent()).toBe(false);
        f.io.offline = true;
        const current = yield* Effect.result(
          f.run(f.machine.authorize('fixture-machine', requester, 'project-a', f.remote))
        );
        if (revocation === 'generation') {
          expect(Result.isFailure(current)).toBe(true);
          expect(f.machine.inspectCache('fixture-machine').cachedExecutionGrants).toBe(0);
        } else {
          expect(ok(current)).toMatchObject({ allowed: false });
        }
        expect(grant.isCurrent()).toBe(false);
      })
    ));
}

it('skips remote.readRequest on fresh writes while reconciling retained pending writes via readRequest', () =>
  test((f) =>
    Effect.gen(function* () {
      let readRequests = 0;
      const countedRemote: SharingRemote = {
        ...f.remote,
        readRequest: (input) => {
          readRequests++;
          return f.remote.readRequest(input);
        },
      };
      // Fresh write succeeds with 0 readRequest calls.
      const fresh = yield* f.run(
        f.owner.write(
          'fixture-machine',
          hex(f.f.phone.deviceId),
          rid(10),
          { kind: 'project', localProjectId: 'project-a', sharedWithTeam: true },
          countedRemote
        )
      );
      expect(fresh.status).toBe('saved');
      expect(readRequests).toBe(0);
      expect(f.io.commits).toBe(1);

      // Interrupted write retains a pending request, then retry reconciles via readRequest.
      f.io.lost = true;
      const pending = yield* f.run(
        f.owner.write(
          'fixture-machine',
          hex(f.f.phone.deviceId),
          rid(11),
          { kind: 'machine', sharedWithTeam: true },
          countedRemote
        )
      );
      expect(pending.status).toBe('pending');
      expect(readRequests).toBe(0);
      expect(f.io.commits).toBe(2);

      f.io.lost = false;
      const reconciled = yield* f.run(
        f.owner.write(
          'fixture-machine',
          hex(f.f.phone.deviceId),
          rid(11),
          { kind: 'machine', sharedWithTeam: true },
          countedRemote
        )
      );
      expect(reconciled.status).toBe('saved');
      expect(readRequests).toBe(1);
      expect(f.io.commits).toBe(2);
    })
  ));

it('overlaps refreshLedger and readHead concurrently during read', () =>
  test((f) =>
    Effect.gen(function* () {
      const refreshEntered = yield* Deferred.make<void>();
      const headEntered = yield* Deferred.make<void>();
      const releaseRefresh = yield* Deferred.make<void>();
      const releaseHead = yield* Deferred.make<void>();
      const concurrentHost = yield* makeMachineSharingHost({
        store: f.backend.storeFor('concurrent-read'),
        workspaceId: 'workspace',
        genesisHash: hex(f.view().genesis),
        signer: f.f.owner.ledgerSigner,
        ledger: () => Effect.sync(() => f.view()),
        refreshLedger: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(refreshEntered, undefined);
            yield* Deferred.await(releaseRefresh);
          }),
        admissionHistory: () =>
          Effect.succeed(f.f.records().map((record, index) => ({ record, length: index + 1 }))),
        readEpochKey: () => Effect.succeed(f.f.secret),
        credential: 'synthetic-secret',
      });
      const overlappingRemote: SharingRemote = {
        ...f.remote,
        readHead: (input) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(headEntered, undefined);
            yield* Deferred.await(releaseHead);
            return yield* f.remote.readHead(input);
          }),
      };
      const fiber = yield* Effect.forkChild(
        f.run(concurrentHost.read('fixture-machine', overlappingRemote))
      );
      // Both refreshLedger and readHead must enter before either is released.
      yield* Deferred.await(refreshEntered);
      yield* Deferred.await(headEntered);
      yield* Deferred.succeed(releaseRefresh, undefined);
      yield* Deferred.succeed(releaseHead, undefined);
      const result = yield* Fiber.join(fiber);
      expect(result.head).toBeNull();
    })
  ));

it('rejects a stale signer bundle before saving a pending request or committing an unreadable policy', () =>
  test((f) =>
    Effect.gen(function* () {
      const staleEnc = new Uint8Array(f.f.owner.ledgerSigner.keyBundle.encryptionPublicKey);
      staleEnc[0]! ^= 1;
      const staleHost = yield* f.make('stale-owner', {
        ...f.f.owner.ledgerSigner,
        keyBundle: {
          ...f.f.owner.ledgerSigner.keyBundle,
          encryptionPublicKey: staleEnc,
        },
      });
      const writeOutcome = yield* Effect.result(
        f.run(staleHost.write('fixture-machine', hex(f.f.phone.deviceId), rid(1), change, f.remote))
      );
      expect(Result.isFailure(writeOutcome)).toBe(true);
      expect(f.head()).toBeNull();
      expect(
        (yield* f.run(staleHost.read('fixture-machine', f.remote))).pendingRequest
      ).toBeUndefined();
      expect(
        yield* f.run(
          f.owner.write('fixture-machine', hex(f.f.phone.deviceId), rid(2), change, f.remote)
        )
      ).toMatchObject({ status: 'saved' });
    })
  ));
