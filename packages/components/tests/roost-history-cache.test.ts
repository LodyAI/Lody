import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createRoostHistoryCache, roostHistoryDatabase } from '../src/lib/roost-history-cache';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('createRoostHistoryCache versionchange resilience', () => {
  it('reopens after external onversionchange (including delete) and only fences after dispose()', async () => {
    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);

    const namespace = 'ws-encrypted-ns';
    const cache = createRoostHistoryCache('session-1', namespace);
    const turn = {
      id: 'turn-1',
      role: 'user' as const,
      timestamp: '2026-11-26T00:00:00.000Z',
      items: [{ type: 'text' as const, text: 'hello' }],
    };

    const accepted = await cache.acceptPage(
      {
        checkpoint: 'cp-1',
        startPosition: 0,
        totalCount: 1,
        rows: [{ position: 0, turnId: 'turn-1', role: 'user' }],
        hasMoreOlder: false,
        cursor: null,
      },
      [turn],
      1
    );
    expect(accepted).toBe(true);
    expect((await cache.getHead())?.checkpoint).toBe('cp-1');

    await new Promise<void>((resolve, reject) => {
      const del = factory.deleteDatabase(roostHistoryDatabase(namespace));
      del.onsuccess = () => resolve();
      del.onerror = () => reject(del.error);
      del.onblocked = () => reject(new Error('deleteDatabase was blocked by Tab A'));
    });

    expect(await cache.getHead()).toBeUndefined();

    const reAccepted = await cache.acceptPage(
      {
        checkpoint: 'cp-2',
        startPosition: 0,
        totalCount: 1,
        rows: [{ position: 0, turnId: 'turn-1', role: 'user' }],
        hasMoreOlder: false,
        cursor: null,
      },
      [turn],
      2
    );
    expect(reAccepted).toBe(true);
    expect((await cache.getHead())?.checkpoint).toBe('cp-2');

    cache.dispose();
    await expect(cache.getHead()).rejects.toThrow('History cache is disposed');
  });

  it('keys rows by message id (v4), prepends older pages safely across tail edits, rejects invalidated older pages, and applies structural removals', async () => {
    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);

    const cache = createRoostHistoryCache('session-v4', 'ws-v4');
    const makeTurn = (id: string, text: string) => ({
      id,
      role: 'user' as const,
      timestamp: '2026-11-26T00:00:00.000Z',
      items: [{ type: 'text' as const, text }],
    });

    try {
      const t2 = makeTurn('t-2', 'two');
      const t3 = makeTurn('t-3', 'three');
      expect(
        await cache.acceptPage(
          {
            checkpoint: 'cp-1',
            rows: [
              { turnId: 't-2', role: 'user' },
              { turnId: 't-3', role: 'user' },
            ],
            hasMoreOlder: true,
            cursor: 'owner-cursor-before-t2',
          },
          [t2, t3],
          1
        )
      ).toBe(true);

      const head1 = (await cache.getHead())!;
      expect(head1.turnIds).toEqual(['t-2', 't-3']);
      expect(head1.hasMoreOlder).toBe(true);
      expect(head1.olderCursor).toBe('owner-cursor-before-t2');

      // Tail-only edit advances checkpoint from cp-1 -> cp-2 without touching older turns.
      const t3Edited = makeTurn('t-3', 'three-updated');
      expect(
        await cache.applyChanges(head1, 2, 'cp-2', {
          changedTurns: [t3Edited],
          changedIds: ['t-3'],
        })
      ).toBe(true);

      // Older page fetched against head1 (cp-1) still merges cleanly because only t-3 changed.
      const t0 = makeTurn('t-0', 'zero');
      const t1 = makeTurn('t-1', 'one');
      const retained = await cache.retainOlderPage(
        head1,
        {
          checkpoint: 'cp-1',
          rows: [
            { turnId: 't-0', role: 'user' },
            { turnId: 't-1', role: 'user' },
          ],
          hasMoreOlder: false,
          cursor: null,
        },
        [t0, t1]
      );
      expect(retained).not.toBeNull();
      expect(retained?.rows.map((row) => row.turnId)).toEqual(['t-0', 't-1']);
      expect(retained?.hasMoreOlder).toBe(false);

      const head2 = (await cache.getHead())!;
      expect(head2.turnIds).toEqual(['t-0', 't-1', 't-2', 't-3']);
      expect(await cache.readTurn('t-0')).toEqual(t0);
      expect((await cache.readTurns(['t-1', 't-3'])).get('t-3')).toEqual(t3Edited);

      // Structural change with removal drops superseded turn t-2 and appends t-4.
      const t4 = makeTurn('t-4', 'four');
      expect(
        await cache.applyChanges(head2, 3, 'cp-3', {
          structure: true,
          removedIds: ['t-2'],
          changedTurns: [t4],
          changedIds: ['t-4'],
          latestPage: {
            checkpoint: 'cp-3',
            rows: [
              { turnId: 't-3', role: 'user' },
              { turnId: 't-4', role: 'user' },
            ],
            hasMoreOlder: true,
            cursor: 'owner-cursor-before-t3',
          },
          latestTurns: [t3Edited, t4],
        })
      ).toBe(true);

      const head3 = (await cache.getHead())!;
      expect(head3.turnIds).toEqual(['t-0', 't-1', 't-3', 't-4']);
      expect(await cache.readTurn('t-2')).toBeUndefined();
      expect(await cache.readTurn('t-4')).toEqual(t4);

      // Stale older page anchored on head1 (different turnIds[0] + structural change) returns null.
      const stale = await cache.retainOlderPage(
        head1,
        {
          checkpoint: 'cp-1',
          rows: [{ turnId: 't-stale', role: 'user' }],
          hasMoreOlder: false,
          cursor: null,
        },
        [makeTurn('t-stale', 'stale')]
      );
      expect(stale).toBeNull();

      const thirdCp = await cache.retainOlderPage(
        head1,
        {
          checkpoint: 'cp-999',
          rows: [{ turnId: 't-wrong-cp', role: 'user' }],
          hasMoreOlder: false,
          cursor: null,
        },
        [makeTurn('t-wrong-cp', 'wrong-cp')]
      );
      expect(thirdCp).toBeNull();

      expect((await cache.readAffected(['t-2', 't-3'])).map((row) => row.turnId)).toEqual(['t-3']);

      const reappendHead = (await cache.getHead())!;
      expect(
        await cache.applyChanges(reappendHead, 4, 'cp-4', {
          structure: true,
          changedTurns: [makeTurn('t-0', 'reappended'), t4],
          changedIds: ['t-0', 't-4'],
          latestPage: {
            checkpoint: 'cp-4',
            rows: [
              { turnId: 't-3', role: 'user' },
              { turnId: 't-0', role: 'user' },
            ],
            hasMoreOlder: true,
            cursor: 'owner-cursor-after-reappend',
          },
          latestTurns: [t3Edited, makeTurn('t-0', 'reappended')],
        })
      ).toBe(true);
      const afterReappend = (await cache.getHead())!;
      expect(afterReappend.turnIds).toEqual(['t-3', 't-0']);
      expect(afterReappend.olderCursor).toBe('owner-cursor-after-reappend');
    } finally {
      cache.dispose();
    }
  });
});
