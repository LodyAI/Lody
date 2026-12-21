import { Effect, Result, Fiber } from 'effect';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  statSync,
  chmodSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { it as effectIt } from '@effect/vitest';
import { TestClock } from 'effect/testing';
import { Bytes } from '@lody/e2ee-core/protocol';
import { NodeE2eeCustodyError } from '@lody/e2ee-core/adapters/node-custody';
import { makeCliE2eeCustody } from '../src/lib/e2ee/custody';

const genesis = Result.getOrThrow(Bytes.genesisHash(new Uint8Array(32).fill(7)));

describe('machine E2EE custody', () => {
  it('selects file protection directly and reopens the same machine identity', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'machine-custody-'));
    try {
      const before = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({ directory });
            expect(custody.protection).toBe('file');
            return (yield* custody.createDevice(genesis)).publicKey.toBytes();
          })
        )
      );
      expect(readFileSync(join(directory, 'protection'), 'utf8')).toBe('file');
      expect(statSync(join(directory, 'kek.safe-storage')).mode & 0o777).toBe(0o600);
      const after = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({ directory });
            expect(custody.protection).toBe('file');
            return (yield* custody.openDevice(genesis)).publicKey.toBytes();
          })
        )
      );
      expect(after).toEqual(before);

      chmodSync(join(directory, 'kek.safe-storage'), 0o644);
      const badPermResult = await Effect.runPromise(
        Effect.scoped(Effect.result(makeCliE2eeCustody({ directory })))
      );
      expect(Result.isFailure(badPermResult)).toBe(true);

      chmodSync(join(directory, 'kek.safe-storage'), 0o600);
      renameSync(join(directory, 'kek.safe-storage'), join(directory, 'original'));
      symlinkSync(join(directory, 'original'), join(directory, 'kek.safe-storage'));
      const symlinkResult = await Effect.runPromise(
        Effect.scoped(Effect.result(makeCliE2eeCustody({ directory })))
      );
      expect(Result.isFailure(symlinkResult)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('names credentials by deviceId per identity and refuses a corrupt keyed original', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'machine-credential-identities-'));
    const genesisHex = Buffer.from(genesis.toBytes()).toString('hex');
    const pathFor = (key: string) =>
      join(directory, `device-credential-${genesisHex}-${key}.sealed`);
    try {
      const first = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({ directory });
            const device = yield* custody.createDevice(genesis);
            return {
              key: device.deviceId,
              credential: yield* custody.prepareDeviceCredential(genesis, device.deviceId),
            };
          })
        )
      );
      const firstHex = Buffer.from(first.key).toString('hex');
      unlinkSync(join(directory, `${genesisHex}.machine.device`));
      const second = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({ directory });
            const device = yield* custody.createDevice(genesis);
            expect(
              Result.isFailure(
                yield* Effect.result(custody.deviceCredential(genesis, device.deviceId))
              )
            ).toBe(true);
            const credential = yield* custody.prepareDeviceCredential(genesis, device.deviceId);
            expect(yield* custody.deviceCredential(genesis, first.key)).toBe(
              first.credential.credential
            );
            return { key: device.deviceId, credential };
          })
        )
      );
      const secondHex = Buffer.from(second.key).toString('hex');
      expect(secondHex).not.toBe(firstHex);
      expect(second.credential).not.toEqual(first.credential);
      expect(existsSync(pathFor(secondHex))).toBe(true);
      const original = readFileSync(pathFor(firstHex));
      const bad = Buffer.from(original);
      bad.writeUInt8(bad.readUInt8(bad.length - 1) ^ 1, bad.length - 1);
      writeFileSync(pathFor(firstHex), bad, { mode: 0o600 });
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({ directory });
            const found = yield* Effect.result(custody.deviceCredential(genesis, first.key));
            expect(found).toMatchObject({ _tag: 'Failure', failure: { code: 'corrupt' } });
            const prepared = yield* Effect.result(
              custody.prepareDeviceCredential(genesis, first.key)
            );
            expect(prepared).toMatchObject({ _tag: 'Failure', failure: { code: 'corrupt' } });
          })
        )
      );
      expect(readFileSync(pathFor(firstHex))).toEqual(bad);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['kek.safe-storage', 'protection'])(
    'retains a surviving credential when device and %s are missing without recreating protection',
    async (missing) => {
      const directory = mkdtempSync(join(tmpdir(), 'machine-credential-protection-loss-'));
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const custody = yield* makeCliE2eeCustody({ directory });
              const device = yield* custody.createDevice(genesis);
              yield* custody.prepareDeviceCredential(genesis, device.deviceId);
            })
          )
        );
        unlinkSync(
          join(directory, `${Buffer.from(genesis.toBytes()).toString('hex')}.machine.device`)
        );
        unlinkSync(join(directory, missing));
        const originals = new Map(
          readdirSync(directory).map((name) => [name, readFileSync(join(directory, name))])
        );
        const result = await Effect.runPromise(
          Effect.scoped(Effect.result(makeCliE2eeCustody({ directory })))
        );
        expect(result).toMatchObject({ _tag: 'Failure', failure: { code: 'identity-lost' } });
        expect(existsSync(join(directory, missing))).toBe(false);
        for (const [name, bytes] of originals)
          expect(readFileSync(join(directory, name))).toEqual(bytes);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it('finishes ACL initialization for an interrupted empty directory, but never repairs originals', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'machine-acl-interrupted-'));
    let restricted = false;
    const directoryAcl = (_directory: string, initialize: boolean) =>
      Effect.suspend(() => {
        if (initialize) restricted = true;
        return restricted
          ? Effect.void
          : Effect.fail(new NodeE2eeCustodyError({ code: 'unavailable' }));
      });
    try {
      // The process that made this directory exited before it restricted access.
      const identity = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({ directory, directoryAcl });
            return (yield* custody.createDevice(genesis)).publicKey.toBytes();
          })
        )
      );
      expect(restricted).toBe(true);
      restricted = false;
      const originals = new Map(
        readdirSync(directory).map((name) => [name, readFileSync(join(directory, name))])
      );
      const reopened = await Effect.runPromise(
        Effect.scoped(Effect.result(makeCliE2eeCustody({ directory, directoryAcl })))
      );
      expect(Result.isFailure(reopened)).toBe(true);
      expect(restricted).toBe(false);
      expect(identity).toHaveLength(32);
      for (const [name, original] of originals)
        expect(readFileSync(join(directory, name))).toEqual(original);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('fails closed without modifying originals when an existing custody directory uses legacy os-keystore protection', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'machine-legacy-os-keystore-'));
    try {
      chmodSync(directory, 0o700);
      const legacyKek = Buffer.alloc(60, 0xab);
      const legacyDevice = Buffer.from('synthetic-legacy-device-blob');
      writeFileSync(join(directory, 'protection'), 'os-keystore', { mode: 0o600 });
      writeFileSync(join(directory, 'kek.safe-storage'), legacyKek, { mode: 0o600 });
      writeFileSync(
        join(directory, `${Buffer.from(genesis.toBytes()).toString('hex')}.machine.device`),
        legacyDevice,
        { mode: 0o600 }
      );

      const result = await Effect.runPromise(
        Effect.scoped(Effect.result(makeCliE2eeCustody({ directory })))
      );
      expect(result).toMatchObject({ _tag: 'Failure', failure: { code: 'identity-lost' } });
      expect(readFileSync(join(directory, 'protection'), 'utf8')).toBe('os-keystore');
      expect(readFileSync(join(directory, 'kek.safe-storage'))).toEqual(legacyKek);
      expect(
        readFileSync(
          join(directory, `${Buffer.from(genesis.toBytes()).toString('hex')}.machine.device`)
        )
      ).toEqual(legacyDevice);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('preserves originals when a KEK or selected protection is missing', async () => {
    for (const missing of ['kek.safe-storage', 'protection']) {
      const directory = mkdtempSync(join(tmpdir(), 'machine-loss-'));
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const custody = yield* makeCliE2eeCustody({ directory });
              yield* custody.createDevice(genesis);
            })
          )
        );
        const originals = new Map(
          readdirSync(directory)
            .filter((name) => name.endsWith('.device'))
            .map((name) => [name, readFileSync(join(directory, name))])
        );
        unlinkSync(join(directory, missing));
        const result = await Effect.runPromise(
          Effect.scoped(Effect.result(makeCliE2eeCustody({ directory })))
        );
        expect(Result.isFailure(result)).toBe(true);
        expect(existsSync(join(directory, missing))).toBe(false);
        for (const [name, bytes] of originals)
          expect(readFileSync(join(directory, name))).toEqual(bytes);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });
});

effectIt.effect('queues concurrent opens while selection.sqlite is busy', () => {
  const directory = mkdtempSync(join(tmpdir(), 'machine-concurrent-'));
  let blockedOnce = false;
  const waiting = Promise.withResolvers<void>();
  const original = DatabaseSync.prototype.exec;
  const observe = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
    this: DatabaseSync,
    sql: string
  ) {
    if (!blockedOnce && sql.includes('BEGIN EXCLUSIVE')) {
      blockedOnce = true;
      waiting.resolve();
      const busy = Object.assign(new Error('database is locked'), { errcode: 5 });
      throw busy;
    }
    return original.call(this, sql);
  });
  return Effect.gen(function* () {
    const opening = yield* Effect.forkChild(
      Effect.scoped(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({ directory });
          return custody.protection;
        })
      )
    );
    yield* Effect.promise(() => waiting.promise);
    yield* TestClock.adjust('100 millis');
    expect(yield* Fiber.join(opening)).toBe('file');
    expect(readFileSync(join(directory, 'protection'), 'utf8')).toBe('file');
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        observe.mockRestore();
        rmSync(directory, { recursive: true, force: true });
      })
    )
  );
});
