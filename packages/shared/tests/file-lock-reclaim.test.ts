import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NodeFileSystem } from '@effect/platform-node-shared';
import { Deferred, Effect, FileSystem, Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FileLockHost,
  FileLocksLive,
  cleanupStaleLocks,
  withFileLock,
} from '../src/node/file-lock';
import { NodeProcess } from '../src/node/process';

let locksDir: string;

beforeEach(async () => {
  locksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-file-lock-reclaim-'));
});

afterEach(async () => {
  await fs.rm(locksDir, { recursive: true, force: true });
});

const fakeProcessLayer = (alivePids: ReadonlySet<number>) =>
  Layer.succeed(NodeProcess, {
    kill: (pid: number, signal?: number | NodeJS.Signals) => {
      if (signal === 0 && alivePids.has(pid)) return true;
      const err = Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      throw err;
    },
  } as unknown as typeof NodeProcess.Service);

const makeProcessLayer = (
  pid: number,
  alivePids: ReadonlySet<number>,
  wrapFs?: (base: FileSystem.FileSystem) => FileSystem.FileSystem
) => {
  const fsLayer = wrapFs
    ? Layer.effect(FileSystem.FileSystem, Effect.map(FileSystem.FileSystem, wrapFs)).pipe(
        Layer.provide(NodeFileSystem.layer)
      )
    : NodeFileSystem.layer;
  return FileLocksLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        fsLayer,
        fakeProcessLayer(alivePids),
        Layer.succeed(FileLockHost, { locksDir, pid })
      )
    )
  );
};

describe('FileLocks stale reclamation across concurrent processes', () => {
  it('never unlinks a live lock when a slower reclaimer observed the same stale lock first', async () => {
    const lockName = 'shared-doc';
    const lockPath = path.join(locksDir, `${lockName}.lock`);
    const stalePayload = JSON.stringify({
      pid: 999_999,
      timestamp: Date.now() - 1_000,
      token: path.join(locksDir, '.lody-lock-dead', 'owner'),
    });
    await fs.writeFile(lockPath, stalePayload);

    const alivePids = new Set([101, 102]);
    let p2SawStale = false;
    const p2ObservedStale = Deferred.makeUnsafe<void>();
    const p1InsideBody = Deferred.makeUnsafe<void>();
    const releaseP1Body = Deferred.makeUnsafe<void>();
    let activeHolders = 0;
    let maxConcurrentHolders = 0;

    // Stall process 102 right after its first read of the stale lock (before it
    // claims the stale generation). Process 101 then reclaims the stale lock,
    // acquires a live lock, and enters its critical section. When process 102
    // resumes, it must NOT unlink process 101's live lock.
    const p1Layer = makeProcessLayer(101, alivePids);
    const p2Layer = makeProcessLayer(102, alivePids, (base) => ({
      ...base,
      readFileString: (filePath, encoding) =>
        base.readFileString(filePath, encoding).pipe(
          Effect.tap((content) => {
            if (filePath !== lockPath || content !== stalePayload || p2SawStale) return Effect.void;
            p2SawStale = true;
            Deferred.doneUnsafe(p2ObservedStale, Effect.void);
            return Deferred.await(p1InsideBody);
          })
        ),
    }));

    const p2Run = Effect.runPromise(
      withFileLock(
        lockName,
        Effect.sync(() => {
          activeHolders += 1;
          maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
          activeHolders -= 1;
          return 'p2';
        }),
        { retryDelay: 5, maxRetryDelay: 20, timeout: 5_000 }
      ).pipe(Effect.provide(p2Layer))
    );

    await Effect.runPromise(Deferred.await(p2ObservedStale));

    const p1Run = Effect.runPromise(
      withFileLock(
        lockName,
        Effect.gen(function* () {
          activeHolders += 1;
          maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
          Deferred.doneUnsafe(p1InsideBody, Effect.void);
          yield* Deferred.await(releaseP1Body);
          activeHolders -= 1;
          return 'p1';
        }),
        { retryDelay: 5, maxRetryDelay: 20, timeout: 5_000 }
      ).pipe(Effect.provide(p1Layer))
    );

    await Effect.runPromise(Deferred.await(p1InsideBody));
    // Give p2 time to finish its resumed reclaim attempt while p1 holds the lock.
    await new Promise((resolve) => setTimeout(resolve, 60));
    Deferred.doneUnsafe(releaseP1Body, Effect.void);

    const results = await Promise.all([p1Run, p2Run]);
    expect(results).toEqual(['p1', 'p2']);
    expect(maxConcurrentHolders).toBe(1);
    expect(await fs.readdir(locksDir)).toEqual([]);
  });

  it('serializes two processes that both start reclaiming the same stale lock', async () => {
    const lockName = 'serialized-reclaim';
    const lockPath = path.join(locksDir, `${lockName}.lock`);
    const stalePayload = JSON.stringify({
      pid: 999_998,
      timestamp: Date.now() - 1_000,
      token: path.join(locksDir, '.lody-lock-dead-race', 'owner'),
    });
    await fs.writeFile(lockPath, stalePayload);

    const alivePids = new Set([111, 112]);
    let p1ReadCount = 0;
    const p1ClaimedReclaim = Deferred.makeUnsafe<void>();
    const resumeP1Reclaim = Deferred.makeUnsafe<void>();
    let p2EnteredEarly = false;
    let activeHolders = 0;
    let maxConcurrentHolders = 0;

    // Stall process 111 right after its second read (while it holds the
    // generation-scoped reclaim claim and right before unlinking lockPath).
    // Process 112 must back off instead of unlinking lockPath out from under 111.
    const p1Layer = makeProcessLayer(111, alivePids, (base) => ({
      ...base,
      readFileString: (filePath, encoding) =>
        base.readFileString(filePath, encoding).pipe(
          Effect.tap((content) => {
            if (filePath !== lockPath || content !== stalePayload) return Effect.void;
            p1ReadCount += 1;
            if (p1ReadCount === 2) {
              Deferred.doneUnsafe(p1ClaimedReclaim, Effect.void);
              return Deferred.await(resumeP1Reclaim);
            }
            return Effect.void;
          })
        ),
    }));
    const p2Layer = makeProcessLayer(112, alivePids);

    const p1Run = Effect.runPromise(
      withFileLock(
        lockName,
        Effect.gen(function* () {
          activeHolders += 1;
          maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
          yield* Effect.sleep('25 millis');
          activeHolders -= 1;
          return 'p1';
        }),
        { retryDelay: 5, maxRetryDelay: 20, timeout: 5_000 }
      ).pipe(Effect.provide(p1Layer))
    );

    await Effect.runPromise(Deferred.await(p1ClaimedReclaim));

    let p1ReleasedClaim = false;
    const p2Run = Effect.runPromise(
      withFileLock(
        lockName,
        Effect.sync(() => {
          if (!p1ReleasedClaim) p2EnteredEarly = true;
          activeHolders += 1;
          maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
          activeHolders -= 1;
          return 'p2';
        }),
        { retryDelay: 5, maxRetryDelay: 20, timeout: 5_000 }
      ).pipe(Effect.provide(p2Layer))
    );

    // Let p2 hit the active reclaim claim several times before letting p1 proceed.
    await new Promise((resolve) => setTimeout(resolve, 40));
    p1ReleasedClaim = true;
    Deferred.doneUnsafe(resumeP1Reclaim, Effect.void);

    const results = await Promise.all([p1Run, p2Run]);
    expect(results).toEqual(['p1', 'p2']);
    expect(p2EnteredEarly).toBe(false);
    expect(maxConcurrentHolders).toBe(1);
    expect(await fs.readdir(locksDir)).toEqual([]);
  });

  it('recovers when a previous reclaimer crashed holding a stale reclaim claim', async () => {
    const lockName = 'crashed-reclaim';
    const lockPath = path.join(locksDir, `${lockName}.lock`);
    const stalePayload = JSON.stringify({
      pid: 999_991,
      timestamp: Date.now() - 1_000,
      token: path.join(locksDir, '.lody-lock-dead1', 'owner'),
    });
    await fs.writeFile(lockPath, stalePayload);

    // Simulate a crashed reclaimer leaving the exact reclaim claim for stalePayload.
    const hash = createHash('sha256').update(stalePayload).digest('hex').slice(0, 16);
    const exactClaim = `${lockPath}.reclaim-${hash}`;
    const deadClaimPayload = JSON.stringify({
      pid: 999_992,
      timestamp: Date.now() - 1_000,
      token: path.join(locksDir, '.lody-lock-dead2', 'owner'),
    });
    await fs.writeFile(exactClaim, deadClaimPayload);

    const alivePids = new Set([201]);
    const layer = makeProcessLayer(201, alivePids);

    // Direct withFileLock must clear the crashed claim and acquire the lock.
    const value = await Effect.runPromise(
      withFileLock(lockName, Effect.succeed('acquired'), {
        retryDelay: 5,
        maxRetryDelay: 20,
        timeout: 5_000,
      }).pipe(Effect.provide(layer))
    );
    expect(value).toBe('acquired');
    expect(await fs.readdir(locksDir)).toEqual([]);

    // cleanupStaleLocks must also clean up orphaned *.lock.reclaim-* files.
    await fs.writeFile(`${lockPath}.reclaim-deadbeef01234567`, deadClaimPayload);
    await Effect.runPromise(cleanupStaleLocks().pipe(Effect.provide(layer)));
    expect(await fs.readdir(locksDir)).toEqual([]);
  });
});
