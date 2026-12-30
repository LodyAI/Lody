import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Identity } from '@loro-dev/roost';
import { fromApplicationJson } from '@loro-dev/roost/lody-history';

const identity = (businessId: string, segmentId = '0') => ({
  kind: 'message' as const,
  businessId,
  segmentId,
});

const content = (text: string) =>
  fromApplicationJson({
    role: text.startsWith('user') ? 'user' : 'assistant',
    timestamp: '2026-10-03T00:00:00.000Z',
    items: [{ type: 'text', text }],
  });

describe('local Roost multi-writer supersession adapter contract', () => {
  it('atomically rejects a generation-pointer change racing content/receipts', async () => {
    const [{ RoostNativeClient }, { RoostHistoryGeneration }] = await Promise.all([
      import('@loro-dev/roost-node'),
      import('../src/session/roost-history-generation'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'lody-generation-cas-'));
    const seed = new Uint8Array(32).fill(8),
      owner = Identity.fromLegacySeed(seed).owner();
    const client = new RoostNativeClient({
      dbPath: join(directory, 'history.db'),
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: [owner],
      clockMs: 1_700_000_000_000n,
      maxQueuedRequests: 16,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    try {
      await client.ready;
      const generation = new RoostHistoryGeneration(client, owner, 'pointer-race');
      const created = await generation.history.accept({
        ...identity('reply', 'primary'),
        parents: [],
        content: content('assistant'),
      });
      const cursor = await generation.history.observedEventCursor();
      const raw = client.stream('lody-session:pointer-race');
      const receipt = {
        table: 'app_synthetic_receipts',
        key: new TextEncoder().encode('r'),
        value: new Uint8Array([1]),
      };
      const pointer = {
        table: 'lody_history_generation_v1',
        key: new TextEncoder().encode('next'),
      };
      const original = client.request;
      let armed = true;
      const race = vi.spyOn(client, 'request').mockImplementation(async function (...args) {
        if (armed && args[0].method === 'writeBatch') {
          armed = false;
          await raw.compareAndWriteIndex([], [{ ...pointer, value: new Uint8Array(16).fill(1) }]);
        }
        return original.apply(this, args);
      });
      try {
        await expect(
          generation.host.writeBatch(
            [
              {
                kind: 'edit',
                turnId: created.turnId,
                expectedNextSeq: 1n,
                ops: [
                  {
                    kind: 'appendText',
                    path: [{ key: 'content' }, { key: 'items' }, { index: 0n }, { key: 'text' }],
                    text: 'bad',
                  },
                ],
              },
            ],
            { expectedEventCursor: cursor, indexPuts: [receipt] }
          )
        ).rejects.toMatchObject({ code: 'stale' });
      } finally {
        race.mockRestore();
      }
      expect(await raw.readTurn(created.turnId)).toMatchObject({
        kind: 'found',
        turn: { nextSeq: 1n },
      });
      expect(await raw.readIndex([{ table: receipt.table, key: receipt.key }])).toEqual([null]);
      expect(await raw.eventsAfter(cursor, 10n)).toEqual([]);
    } finally {
      await client.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a generation-pointer change during generation preparation without activating its child', async () => {
    const [{ RoostNativeClient }, { RoostHistoryGeneration }] = await Promise.all([
      import('@loro-dev/roost-node'),
      import('../src/session/roost-history-generation'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'lody-generation-activation-cas-'));
    const seed = new Uint8Array(32).fill(8),
      owner = Identity.fromLegacySeed(seed).owner();
    const client = new RoostNativeClient({
      dbPath: join(directory, 'history.db'),
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: [owner],
      maxQueuedRequests: 16,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    try {
      await client.ready;
      const generation = new RoostHistoryGeneration(client, owner, 'activation-race');
      const created = await generation.history.accept({
        ...identity('original', 'primary'),
        parents: [],
        content: content('assistant'),
      });
      const cursor = await generation.history.observedEventCursor();
      const raw = client.stream('lody-session:activation-race');
      const pointer = {
        table: 'lody_history_generation_v1',
        key: new TextEncoder().encode('next'),
      };
      const foreign = new Uint8Array(16).fill(1);
      const request = client.request;
      let armed = true;
      const race = vi.spyOn(client, 'request').mockImplementation(async function (...args) {
        if (
          armed &&
          args[0].stream === 'lody-session:activation-race' &&
          args[0].method === 'writeBatch' &&
          args[0].indexPuts?.some((put) => put.table === 'lody_history_generation_v1')
        ) {
          armed = false;
          await raw.compareAndWriteIndex([], [{ ...pointer, value: foreign }]);
        }
        return request.apply(this, args);
      });
      try {
        await expect(
          generation.replace(
            [{ id: 'replacement', role: 'assistant', timestamp: 'synthetic', items: [] }],
            'replace-race',
            cursor
          )
        ).rejects.toMatchObject({ code: 'stale' });
      } finally {
        race.mockRestore();
      }
      expect(await raw.readIndex([pointer])).toEqual([foreign]);
      expect(await raw.eventsAfter(cursor, 100n)).toEqual([]);
      expect(await raw.readTurn(created.turnId)).toMatchObject({
        kind: 'found',
        turn: { nextSeq: 1n },
      });
    } finally {
      await client.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps sealed history immutable, supports atomic supersedeAndAppend, and preserves concurrent writers', async () => {
    const [{ RoostNativeClient }, { NodeLodyHistory }] = await Promise.all([
      import('@loro-dev/roost-node'),
      import('@loro-dev/roost/lody-history'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-supersede-'));
    const seed = new Uint8Array(32).fill(8);
    const owner = Identity.fromLegacySeed(seed).owner();
    const client = new RoostNativeClient({
      dbPath: join(directory, 'history.db'),
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: [owner],
      clockMs: 1_700_000_000_000n,
      maxQueuedRequests: 16,
      maxQueuedBytes: 8 * 1024 * 1024,
    });

    try {
      await client.ready;
      const stream = client.stream('lody-branch');
      const history = new NodeLodyHistory(stream, owner);

      expect(await history.readVisiblePrimaries()).toEqual([]);

      const first = await history.accept(
        {
          kind: 'message',
          businessId: 'user-1',
          segmentId: 'primary',
          parents: [],
          content: content('user-first'),
        },
        { seal: true }
      );
      const firstTurn = await stream.readTurn(first.turnId);
      if (firstTurn.kind !== 'found' || !firstTurn.turn.sealed) {
        throw new Error('first turn was not sealed');
      }
      const firstParent = { id: first.turnId, hash: firstTurn.turn.sealed };
      const second = await history.accept(
        {
          kind: 'message',
          businessId: 'assistant-old',
          segmentId: 'primary',
          parents: [firstParent],
          content: content('assistant-old'),
        },
        { seal: true }
      );
      const oldTurnBefore = await stream.readTurn(second.turnId);
      if (oldTurnBefore.kind !== 'found' || !oldTurnBefore.turn.sealed) {
        throw new Error('old suffix was not sealed');
      }
      const oldSeal = [...oldTurnBefore.turn.sealed];
      expect((await history.readVisiblePrimaries()).map((row) => row.primary.businessId)).toEqual([
        'user-1',
        'assistant-old',
      ]);

      const replaceResult = await history.supersedeAndAppend({
        operationId: 'supersede-1',
        supersedes: [second.turnId],
        replacements: [
          {
            businessId: 'assistant-new',
            segmentId: 'primary',
            parents: [firstParent],
            content: content('assistant-new'),
            seal: true,
          },
        ],
      });
      expect(replaceResult.created).toBe(true);
      expect((await history.readVisiblePrimaries()).map((row) => row.primary.businessId)).toEqual([
        'user-1',
        'assistant-new',
      ]);

      // Sealed superseded turn remains intact and immutable in storage.
      const oldTurnAfter = await stream.readTurn(second.turnId);
      if (oldTurnAfter.kind !== 'found' || !oldTurnAfter.turn.sealed) {
        throw new Error('superseded turn disappeared');
      }
      expect([...oldTurnAfter.turn.sealed]).toEqual(oldSeal);
      expect(oldTurnAfter.turn.nextSeq).toBe(oldTurnBefore.turn.nextSeq);
      expect(await history.isSuperseded(second.turnId)).toBe(true);

      // Idempotent retry under same operationId succeeds without creating a duplicate.
      const retry = await history.supersedeAndAppend({
        operationId: 'supersede-1',
        supersedes: [second.turnId],
        replacements: [
          {
            businessId: 'assistant-new',
            segmentId: 'primary',
            parents: [firstParent],
            content: content('assistant-new'),
            seal: true,
          },
        ],
      });
      expect(retry.created).toBe(false);
      expect([...retry.replacementTurnIds[0]!]).toEqual([...replaceResult.replacementTurnIds[0]!]);

      await client.close();
      const reopenedClient = new RoostNativeClient({
        dbPath: join(directory, 'history.db'),
        owner: Identity.fromLegacySeed(seed).owner(),
        allowedOwners: [owner],
        clockMs: 1_700_000_000_000n,
        maxQueuedRequests: 16,
        maxQueuedBytes: 8 * 1024 * 1024,
      });
      try {
        await reopenedClient.ready;
        const reopenedHistory = new NodeLodyHistory(reopenedClient.stream('lody-branch'), owner);
        expect(
          (await reopenedHistory.readVisiblePrimaries()).map((row) => row.primary.businessId)
        ).toEqual(['user-1', 'assistant-new']);
      } finally {
        await reopenedClient.close();
      }
    } finally {
      await client.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30000);
});
