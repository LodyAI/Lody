import { prepareReplacement } from '@lody/shared/history-writer';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Identity, decodeBatch, decodeJson } from '@loro-dev/roost';
import {
  SessionHistoryChangeSchema,
  planAgentHistoryMutation,
  type SessionHistoryInput,
} from '@lody/shared';
import {
  fromApplicationJson,
  toApplicationJson,
  applicationJsonText,
  type HistoryProjectedMessage,
} from '@loro-dev/roost/lody-history';
import {
  agentReceiptPut,
  coalesceAgentTextAppends,
  contentPathKey,
  roostContentPatches,
  stageRoostContent,
} from '../src/session/roost-content-patches';
import { applyRoostMessageState, createRoostHistoryReader } from '@lody/shared/session-data';
import { adaptRoostProjectedMessage, createRoostReadPort } from '../src/session/roost-history-port';
import {
  createRoostHistoryChanges,
  roostCommitMetadata,
} from '../src/session/roost-history-changes';
import {
  encodeRoostHistoryChange,
  decodeRoostHistoryChange,
} from '../src/session/roost-history-change-codec';
import {
  createRoostMessageState,
  projectRoostMessageState,
  roostMessageStatePatches,
} from '../src/session/roost-message-state';

const assistantContent = (text: string, finished = false) =>
  fromApplicationJson({
    role: 'assistant',
    timestamp: '2026-10-03T00:00:01.000Z',
    items: [{ type: 'text', text }],
    finished,
  });

describe('local Roost history writes', () => {
  it('persists a moved long state patch without copying text and recovers its receipt after reopen', async () => {
    const { RoostNativeClient } = await import('@loro-dev/roost-node');
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-state-move-'));
    const seed = new Uint8Array(32).fill(74);
    const options = {
      dbPath: join(directory, 'history.db'),
      seed,
      allowedOwners: [Identity.fromSeed(seed).owner()],
      maxQueuedRequests: 16,
      maxQueuedBytes: 8 * 1024 * 1024,
    };
    let client = new RoostNativeClient(options);
    try {
      await client.ready;
      let stream = client.stream('state-move');
      const primary = { id: 'assistant', text: 'baseline', finished: true };
      const primaryId = '01'.repeat(16);
      const state = createRoostMessageState(primary, primaryId, {
        ...primary,
        text: primary.text + 'long🙂🚀'.repeat(4096),
        finished: false,
      });
      const anchor = state.patches.find((patch) => patch.kind === 'appendText');
      const flag = state.patches.find((patch) => patch !== anchor);
      if (!anchor || !flag) throw new Error('Expected independent state patches');
      const before = { ...state, patches: [flag, anchor] };
      const next = { ...state, patches: [anchor, flag] };
      const created = await stream.create([], applicationJsonText({ content: before }));
      const id = created.updates[0]?.turnId;
      if (!id) throw new Error('Expected state turn');
      const ops = roostMessageStatePatches(before, next);
      const receipt = agentReceiptPut(
        {
          kind: 'publication',
          businessId: primary.id,
          segmentId: `agent:${'ab'.repeat(32)}`,
        },
        'cd'.repeat(32)
      );
      const writes = [{ kind: 'edit' as const, turnId: id, expectedNextSeq: 1n, ops }];
      const commitOptions = {
        expectedEventCursor: 1n,
        indexPuts: [receipt],
        receiptChecks: [receipt],
      };
      await stream.writeBatch(writes, commitOptions);
      const updates = await stream.exportUpdates(id, 1n, BigInt(ops.length));
      expect(updates.byteLength).toBeLessThan(2048);
      expect((await stream.writeBatch(writes, commitOptions)).replayed).toEqual([true]);
      await client.close();
      client = new RoostNativeClient(options);
      await client.ready;
      stream = client.stream('state-move');
      const reopened = await stream.readTurn(id);
      if (reopened.kind !== 'found') throw new Error('Expected reopened state');
      const content: unknown = JSON.parse(reopened.turn.contentJson).content;
      expect(content).toEqual(next);
      expect(projectRoostMessageState(primary, primaryId, content)).toEqual({
        ...primary,
        text: primary.text + 'long🙂🚀'.repeat(4096),
        finished: false,
      });
      expect((await stream.writeBatch(writes, commitOptions)).replayed).toEqual([true]);
      expect(await stream.exportUpdates(id, 1n, BigInt(ops.length))).toEqual(updates);
    } finally {
      await client.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'keeps a parsed thought split through receipt retry, export and reopen (float fields: %s)',
    async (floats) => {
      const { RoostNativeClient } = await import('@loro-dev/roost-node');
      const directory = await mkdtemp(join(tmpdir(), 'lody-roost-thought-split-'));
      const seed = new Uint8Array(32).fill(73);
      const options = {
        dbPath: join(directory, 'history.db'),
        seed,
        allowedOwners: [Identity.fromSeed(seed).owner()],
        maxQueuedRequests: 16,
        maxQueuedBytes: 8 * 1024 * 1024,
      };
      let client = new RoostNativeClient(options);
      const initial: SessionHistoryInput = {
        id: 'synthetic-assistant',
        role: 'assistant',
        timestamp: '2026-10-25T00:00:00.000Z',
        items: [
          {
            type: 'tool_call',
            toolCallId: 'synthetic-tool',
            status: 'completed',
            title: 'Synthetic output',
            rawOutput: {
              text: 'tool output'.repeat(128),
              safe: Number.MAX_SAFE_INTEGER,
              unicode: '\u0000\n🙂🚀',
              ownKeys: JSON.parse('{"__proto__":{"kept":true}}'),
              ...(floats ? { fraction: 0.25, large: 1e21, tiny: 1e-7 } : {}),
            },
          },
          { type: 'text', text: '' },
        ],
      };
      const event = (text: string) => ({
        kind: 'notification' as const,
        value: {
          sessionId: 'synthetic-acp',
          update: {
            sessionUpdate: 'agent_message_chunk' as const,
            content: { type: 'text' as const, text },
          },
        },
      });
      const plan = (before: SessionHistoryInput, text: string) => {
        const planned = planAgentHistoryMutation([before], [event(text)], undefined, {
          targetAssistantEntryId: initial.id,
        });
        const after = planned.history[0];
        if (!after) throw new Error('Expected synthetic assistant');
        const hints = coalesceAgentTextAppends(planned.textAppends, initial.id);
        return { after: prepareReplacement(before, after), hints, changes: planned.changes };
      };
      const body = Array.from({ length: 2048 }, (_, i) => `body-${i}🙂🚀\n`).join('');
      const opened = plan(initial, `\n<thinking>\n${body}`);
      const openingOps = roostContentPatches(initial, opened.after, opened.hints, opened.changes);
      const stored = stageRoostContent(initial, openingOps, opened.hints);
      if (!stored) throw new Error('Expected staged opening');
      const closed = plan(stored, '\n</thinking>\nVisible tail 🚀');
      const ops = roostContentPatches(stored, closed.after, closed.hints, closed.changes);
      expect(stageRoostContent(stored, ops, closed.hints)).toEqual(closed.after);
      expect(closed.after.items).toEqual([
        initial.items[0],
        { type: 'text', text: '\n' },
        { type: 'thought', text: `\n${body}\n` },
        { type: 'text', text: '\nVisible tail 🚀' },
      ]);
      try {
        await client.ready;
        let stream = client.stream('thought-split');
        const created = await stream.create([], applicationJsonText({ content: initial }));
        const id = created.updates[0]?.turnId;
        if (!id) throw new Error('Expected native turn');
        await stream.edit(id, 1n, openingOps);
        const seq = 1n + BigInt(openingOps.length);
        const digest = createHash('sha256').update('synthetic-close-notification').digest('hex');
        const receipt = agentReceiptPut(
          { kind: 'publication', businessId: initial.id, segmentId: `agent:${digest}` },
          digest
        );
        const writes = [{ kind: 'edit' as const, turnId: id, expectedNextSeq: seq, ops }];
        const commitOptions = {
          expectedEventCursor: seq,
          indexPuts: [receipt],
          receiptChecks: [receipt],
        };
        const committed = await stream.writeBatch(writes, commitOptions);
        expect(committed.updates).toHaveLength(ops.length);
        expect(committed.through).toBe(seq + BigInt(ops.length));
        const appendedFrames = await stream.exportUpdates(id, seq, BigInt(ops.length));
        expect(decodeBatch(appendedFrames)).toHaveLength(ops.length);
        // Exported retained operations contain only the new delimiters/tail and
        // scalar edits, not another copy of the previously streamed 30+ KiB body.
        expect(appendedFrames.byteLength).toBeLessThan(2048);
        expect((await stream.writeBatch(writes, commitOptions)).replayed).toEqual([true]);
        expect(await stream.exportUpdates(id, seq, BigInt(ops.length))).toEqual(appendedFrames);
        await stream.seal(id, seq + BigInt(ops.length));
        const exported = await stream.exportTurns([id]);
        await client.close();
        client = new RoostNativeClient(options);
        await client.ready;
        stream = client.stream('thought-split');
        const reopened = await stream.readTurn(id);
        if (reopened.kind !== 'found') throw new Error('Expected reopened split');
        expect(JSON.parse(reopened.turn.contentJson).content).toEqual(closed.after);
        expect(reopened.turn.sealed).not.toBeNull();
        expect((await stream.writeBatch(writes, commitOptions)).replayed).toEqual([true]);
        expect(await stream.exportTurns([id])).toEqual(exported);
        const peerClient = new RoostNativeClient({
          ...options,
          dbPath: join(directory, 'peer.db'),
        });
        try {
          await peerClient.ready;
          const peer = peerClient.stream('thought-split');
          await peer.importBatch(exported);
          expect(await peer.readTurn(id)).toEqual(reopened);
        } finally {
          await peerClient.close();
        }
      } finally {
        await client.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it('restricts text relocation to exact unique tail evidence and preserves unknown fields', () => {
    const body = 'body🙂🚀'.repeat(1024);
    const prefix = { type: 'future_item', opaque: { kept: true } };
    const previous = `🧭header\n${body}`;
    const value = `${previous}\nnew tail`;
    const before = {
      items: [prefix, { type: 'text', text: previous, opaque: { retained: ['value'] } }],
      unknown: { retained: 'outside the authored items' },
    };
    const target = { type: 'thought', text: `${body}\n`, opaque: { retained: ['value'] } };
    const after = {
      ...before,
      items: [
        prefix,
        { type: 'text', text: 'new prefix' },
        target,
        { type: 'text', text: 'new tail' },
      ],
    };
    const key = contentPathKey([
      { key: 'content' },
      { key: 'items' },
      { index: 1n },
      { key: 'text' },
    ]);
    const hints = new Map([[key, { previous, value, text: '\nnew tail' }]]);
    const saved = structuredClone(before);
    const ops = roostContentPatches(before, after, hints);
    expect(stageRoostContent(before, ops, hints)).toEqual(after);
    expect(before).toEqual(saved);
    const insertedBytes = (edits: typeof ops) =>
      edits.reduce(
        (sum, op) =>
          sum +
          Buffer.byteLength(
            'text' in op
              ? op.text
              : 'valuesJson' in op
                ? op.valuesJson
                : 'contentJson' in op
                  ? op.contentJson
                  : ''
          ),
        0
      );
    expect(insertedBytes(ops)).toBeLessThan(1024);
    expect(insertedBytes(roostContentPatches(before, after))).toBeGreaterThan(
      Buffer.byteLength(body)
    );
    for (const invalid of [
      new Map([[key, { previous: 'stale', value, text: '\nnew tail' }]]),
      new Map([[key, { previous, value: previous, text: '\nnew tail' }]]),
    ]) {
      const fallback = roostContentPatches(before, after, invalid);
      expect(fallback).toEqual(roostContentPatches(before, after));
      expect(stageRoostContent(before, fallback)).toEqual(after);
    }
    const ambiguous = { ...after, items: [...after.items, target] };
    expect(roostContentPatches(before, ambiguous, hints)).toEqual(
      roostContentPatches(before, ambiguous)
    );
    const unrelated = { other: before.items },
      next = { other: after.items };
    expect(roostContentPatches(unrelated, next, hints)).toEqual(
      roostContentPatches(unrelated, next)
    );
    for (const opaque of [{ value: '\uD800' }, { ['\uDC00']: 'value' }]) {
      const invalidBefore = { ...before, unknown: opaque },
        invalidAfter = { ...after, unknown: opaque };
      expect(() => roostContentPatches(invalidBefore, invalidAfter, hints)).toThrow();
    }
  });

  it('appends and seals assistant output, merges late segments, and records permission separately', async () => {
    const [{ RoostNativeClient }, { NodeLodyHistory }] = await Promise.all([
      import('@loro-dev/roost-node'),
      import('@loro-dev/roost/lody-history'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-writes-'));
    const seed = new Uint8Array(32).fill(9);
    const owner = Identity.fromSeed(seed).owner();
    const client = new RoostNativeClient({
      dbPath: join(directory, 'history.db'),
      seed,
      allowedOwners: [owner],
      clockMs: 1_700_000_000_000n,
      maxQueuedRequests: 16,
      maxQueuedBytes: 8 * 1024 * 1024,
    });

    try {
      await client.ready;
      const stream = client.stream('lody-writes');
      const history = new NodeLodyHistory(stream, owner);
      const primary = await history.accept({
        kind: 'message',
        businessId: 'assistant-1',
        segmentId: 'primary',
        parents: [],
        content: assistantContent('hello'),
      });

      await history.append(primary.turnId, 1n, [
        {
          kind: 'appendText',
          path: [{ key: 'items' }, { index: 0n }, { key: 'text' }],
          text: ' world',
        },
      ]);
      await history.finish(primary.turnId, 2n);

      const beforePermission = await stream.readTurn(primary.turnId);
      const late = await history.accept({
        kind: 'message',
        businessId: 'assistant-1',
        segmentId: 'late-output',
        parents: [],
        content: assistantContent('late', true),
      });

      const port = createRoostReadPort(history, () => ({
        initial: port.readProjectedMessages(),
        unsubscribe: () => {},
      }));
      const reader = createRoostHistoryReader(port);
      const projected = await reader.readAll();
      expect(projected).toHaveLength(1);
      expect(projected[0]).toMatchObject({
        id: 'assistant-1',
        role: 'assistant',
        finished: true,
      });
      expect(projected[0]?.items).toEqual([
        { type: 'text', text: 'hello world' },
        { type: 'text', text: 'late' },
      ]);

      const permission = await history.respondPermission({
        requestId: 'permission-1',
        assistantBusinessId: 'assistant-1',
        outcome: fromApplicationJson('approved'),
        parents: [],
      });
      const permissionRetry = await history.respondPermission({
        requestId: 'permission-1',
        assistantBusinessId: 'assistant-1',
        outcome: fromApplicationJson('approved'),
        parents: [],
      });
      expect(permission.created).toBe(true);
      expect(permissionRetry.created).toBe(false);
      expect([...permissionRetry.turnId]).toEqual([...permission.turnId]);

      const afterPermission = await stream.readTurn(primary.turnId);
      expect(afterPermission).toEqual(beforePermission);
      expect(late.created).toBe(true);
      const permissionTurn = await stream.readTurn(permission.turnId);
      expect(permissionTurn.kind).toBe('found');
      if (permissionTurn.kind === 'found') expect(permissionTurn.turn.sealed).not.toBeNull();
    } finally {
      await client.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30000);
});

it('recovers verified native change intervals and refuses a missing interval after reopen', async () => {
  const { RoostNativeClient } = await import('@loro-dev/roost-node');
  const directory = await mkdtemp(join(tmpdir(), 'lody-roost-changes-'));
  const seed = new Uint8Array(32).fill(17);
  const owner = Identity.fromSeed(seed).owner();
  const dbPath = join(directory, 'history.db');
  let client = new RoostNativeClient({
    dbPath,
    seed,
    allowedOwners: [owner],
    clockMs: 1_700_000_000_000n,
    maxQueuedRequests: 16,
    maxQueuedBytes: 8 * 1024 * 1024,
  });
  try {
    await client.ready;
    let stream = client.stream('synthetic-changes');
    const scope = createHash('sha256').update(owner).update('synthetic-changes').digest('hex');
    let journal = createRoostHistoryChanges(
      () => stream,
      () => scope
    );
    const initial = await journal.checkpoint(0n);
    const first = await stream.create([], '{"text":"first"}');
    await journal.record(0n, 1n, { kind: 'changed', businessIds: ['logical-first'] }, true);
    await stream.edit(first.updates[0]!.turnId, 1n, [
      { kind: 'appendText', path: [{ key: 'text' }], text: ' update' },
    ]);
    await journal.record(1n, 2n, { kind: 'structure', from: 4, to: 5 }, true, [
      'logical-early-status',
    ]);
    const recovered = await journal.read(initial, 2n);
    expect(recovered).toMatchObject({
      state: 'ready',
      from: 4,
      ids: ['logical-first', 'logical-early-status'],
    });
    await client.close();
    client = new RoostNativeClient({
      dbPath,
      seed,
      allowedOwners: [owner],
      clockMs: 1_700_000_000_000n,
      maxQueuedRequests: 16,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    await client.ready;
    stream = client.stream('synthetic-changes');
    journal = createRoostHistoryChanges(
      () => stream,
      () => scope
    );
    expect(await journal.read(initial, 2n)).toEqual(recovered);
    await stream.create([], '{"text":"unrecorded"}');
    await stream.create([], '{"text":"later"}');
    await journal.record(3n, 4n, { kind: 'changed', businessIds: ['later'] }, true);
    expect(await journal.read(initial, 4n)).toMatchObject({ state: 'reset' });
    const foreign = createRoostHistoryChanges(
      () => stream,
      () => '00'.repeat(32)
    );
    await expect(foreign.read(initial, 4n)).rejects.toThrow();
  } finally {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  }
});

describe('Production Roost compact renderer receipts', () => {
  const scope = 'abcdef0123456789'.repeat(4);
  const nonce = 'fedcba98-7654-4321-8765-0123456789ab';
  const otherIds = [
    nonce.toUpperCase(),
    `${nonce}\n`,
    '中文🙂',
    '',
    '\ud800',
    '\udc00',
    'e\u0301',
    'é',
    '\ufeff',
  ];

  it('preserves exact identities and nonces, rejecting malformed encodings', () => {
    const receipt = {
      nonce,
      reset: false,
      ids: [nonce],
    };
    for (const ids of [[], [nonce], otherIds, [nonce, ...otherIds]]) {
      for (const from of [undefined, 0, Number.MAX_SAFE_INTEGER]) {
        const expected = { ...receipt, ids, from, reset: from !== undefined };
        expect(decodeRoostHistoryChange(encodeRoostHistoryChange(expected))).toEqual(expected);
      }
    }
    const encoded = Buffer.from(encodeRoostHistoryChange(receipt));
    // Native owns the scope/cursors; the payload retains all nonce and ID bits.
    expect(encoded.length).toBe(38);
    for (let length = 0; length < encoded.length; length++)
      expect(() => decodeRoostHistoryChange(encoded.subarray(0, length))).toThrow();
    const corrupt = [Buffer.concat([encoded, Buffer.from([0])]), Buffer.from('{"version":1}')];
    for (const [offset, value] of [
      [0, 2],
      [1, 8],
      [18, 255],
    ] as const) {
      const bytes = Buffer.from(encoded);
      bytes[offset] = value;
      corrupt.push(bytes);
    }
    const replaced = { ...receipt, reset: true };
    expect(decodeRoostHistoryChange(encodeRoostHistoryChange(replaced))).toEqual(replaced);
    const unsafePosition = Buffer.from(encodeRoostHistoryChange({ ...receipt, from: 0 }));
    unsafePosition.writeBigUInt64BE(0xffffffffffffffffn, 18);
    corrupt.push(unsafePosition);
    const jsonHeader = Buffer.from(
      encodeRoostHistoryChange({ ...receipt, ids: ['text'] })
    ).subarray(0, 18);
    for (const body of [
      Buffer.from('[1]'),
      Buffer.from('["text"]x'),
      Buffer.from([91, 34, 255, 34, 93]),
    ])
      corrupt.push(Buffer.concat([jsonHeader, body]));
    for (const bytes of corrupt) expect(() => decodeRoostHistoryChange(bytes)).toThrow();
    expect(() => encodeRoostHistoryChange({ ...receipt, nonce: nonce.toUpperCase() })).toThrow();
    expect(() =>
      encodeRoostHistoryChange({ ...receipt, from: Number.MAX_SAFE_INTEGER + 1 })
    ).toThrow();
  });

  it('recovers a paged receipt chain after reopen and refuses gaps, foreign identities and intervening mutations', async () => {
    const { RoostNativeClient } = await import('@loro-dev/roost-node');
    const seed = new Uint8Array(32).fill(67);
    const directory = await mkdtemp(join(tmpdir(), 'lody-renderer-receipts-'));
    const options = {
      dbPath: join(directory, 'renderer-receipts.db'),
      seed,
      allowedOwners: [Identity.fromSeed(seed).owner()],
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    };
    let client = new RoostNativeClient(options);
    try {
      await client.ready;
      let stream = client.stream('renderer-receipts');
      const changes = createRoostHistoryChanges(
        () => stream,
        () => scope
      );
      const peers = createRoostHistoryChanges(
        () => stream,
        () => scope
      );
      const [checkpoint, concurrent] = await Promise.all([
        changes.checkpoint(0n),
        peers.checkpoint(0n),
      ]);
      expect(concurrent).toBe(checkpoint);
      const advance = (cursor: number) =>
        stream.writeBatch([], {
          indexPuts: [
            {
              table: 'app_synthetic_events',
              key: Buffer.from(String(cursor)),
              value: Buffer.from([1]),
              emitEvent: true,
            },
          ],
        });
      for (let index = 0; index < 129; index++) {
        await advance(index);
        await changes.record(
          BigInt(index),
          BigInt(index + 1),
          index === 128
            ? { kind: 'structure', from: 3, to: 129 }
            : { kind: 'changed', businessIds: [nonce] },
          true,
          index === 128 ? otherIds : []
        );
      }
      const expected = {
        state: 'ready',
        checkpoint: await changes.checkpoint(129n),
        from: 3,
        structure: true,
        ids: [nonce, ...otherIds],
      };
      expect(await changes.read(checkpoint, 129n)).toEqual(expected);
      await client.close();
      client = new RoostNativeClient(options);
      await client.ready;
      stream = client.stream('renderer-receipts');
      expect(await changes.read(checkpoint, 129n)).toEqual(expected);
      expect(await changes.read(expected.checkpoint, 129n)).toEqual({
        state: 'ready',
        checkpoint: expected.checkpoint,
        ids: [],
      });
      const wrongScope = JSON.parse(checkpoint) as string[];
      wrongScope[0] = '00'.repeat(32);
      expect(await changes.read(JSON.stringify(wrongScope), 129n)).toMatchObject({
        state: 'reset',
      });
      const wrongNonce = JSON.parse(checkpoint) as string[];
      wrongNonce[2] = `${wrongNonce[2]}x`;
      expect(await changes.read(JSON.stringify(wrongNonce), 129n)).toMatchObject({
        state: 'reset',
      });

      const bound = Buffer.from(scope, 'hex');
      const stored = await stream.readCommitMetadata(bound, 129n);
      if (!stored) throw new Error('Expected persisted renderer metadata');
      const original = decodeRoostHistoryChange(stored.value);
      await stream.annotateCommit(bound, 129n, { ...stored, before: 129n });
      expect(await changes.read(checkpoint, 129n)).toMatchObject({ state: 'reset' });
      await stream.annotateCommit(bound, 129n, {
        ...stored,
        value: encodeRoostHistoryChange({ ...original, reset: true }),
      });
      expect(await changes.read(checkpoint, 129n)).toMatchObject({ state: 'reset' });
      await expect(stream.annotateCommit(Buffer.alloc(32), 129n, stored)).rejects.toThrow();
      await expect(stream.annotateCommit(bound, 1n, stored)).rejects.toThrow();
      await stream.annotateCommit(bound, 129n, { ...stored, value: stored.value.subarray(0, 10) });
      await expect(changes.read(checkpoint, 129n)).rejects.toThrow('receipt is invalid');
      await stream.annotateCommit(bound, 129n, stored);
      await expect(changes.record(129n, 130n, undefined, true)).rejects.toThrow();
      expect(await changes.read(checkpoint, 129n)).toEqual(expected);
      // A native commit without its derived receipt must still require full recovery.
      await advance(129);
      expect(await changes.read(expected.checkpoint, 130n)).toMatchObject({ state: 'reset' });

      // A batch may straddle scan pages. Only its final annotation proves coverage.
      const batched = client.stream('multi-event-batch');
      const batchChanges = createRoostHistoryChanges(
        () => batched,
        () => scope
      );
      const batchStart = await batchChanges.checkpoint(0n);
      await batched.writeBatch([], {
        indexPuts: Array.from({ length: 129 }, (_, i) => ({
          table: 'app_batch',
          key: Buffer.from(String(i)),
          value: Buffer.from([1]),
          emitEvent: true,
        })),
        expectedEventCursor: 0n,
        commitMetadata: roostCommitMetadata(scope, [nonce]),
      });
      expect(await batchChanges.read(batchStart, 129n)).toMatchObject({
        state: 'ready',
        ids: [nonce],
      });
      const batchCheckpoint = await batchChanges.checkpoint(129n);
      await batched.create([], '"unannotated"');
      await batched.writeBatch([{ kind: 'create', parents: [], contentJson: '"later"' }], {
        commitMetadata: roostCommitMetadata(scope, ['later']),
      });
      expect(await batchChanges.read(batchCheckpoint, 131n)).toMatchObject({ state: 'reset' });
    } finally {
      await client.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it('stages all content operations exactly like Native, including Unicode and own keys, then reopens', async () => {
  const { RoostNativeClient } = await import('@loro-dev/roost-node');
  const directory = await mkdtemp(join(tmpdir(), 'lody-roost-staging-'));
  const seed = new Uint8Array(32).fill(39),
    owner = Identity.fromSeed(seed).owner();
  const options = {
    dbPath: join(directory, 'history.db'),
    seed,
    allowedOwners: [owner],
    maxQueuedRequests: 16,
    maxQueuedBytes: 8 * 1024 * 1024,
  };
  let client = new RoostNativeClient(options);
  try {
    await client.ready;
    const stream = client.stream('staged-operations');
    const initial = {
      items: [{ type: 'text', text: 'a🙂bc🚀d' }],
      nested: { rows: [1, 2] },
      remove: true,
    };
    const created = await stream.create([], applicationJsonText({ content: initial }));
    const id = created.updates[0]?.turnId;
    if (!id) throw new Error('Expected native identity');
    let before: unknown = initial,
      sdk: unknown = fromApplicationJson(initial),
      seq = 1n;
    const versions: unknown[] = [
      {
        items: [
          { type: 'thought', text: 'a🙂XYZ🚀d' },
          { type: 'text', text: 'new' },
        ],
        nested: { rows: [3] },
      },
      JSON.parse(
        '{"items":[{"type":"text","text":"🙂🚀suffix"}],"nested":{"rows":[]},"__proto__":{"own":true}}'
      ),
      ...Array.from({ length: 12 }, (_, i) => ({
        items: [{ type: 'text', text: ['🙂', 'a🚀', '🚀🙂', ''][i % 4] + 'x'.repeat(i) }],
        nested: { rows: [i, null, { x: true }] },
      })),
    ];
    for (const after of versions) {
      const saved = structuredClone(before);
      const changes = [
        ...new Set([...Object.keys(before as object), ...Object.keys(after as object)]),
      ].map((key) => ({ turnId: 'synthetic', path: [key] }));
      const ops = roostContentPatches(before, after, undefined, changes);
      const staged = stageRoostContent(before, ops),
        stagedSdk = stageRoostContent(sdk, ops, undefined, 'sdk');
      expect(staged).toEqual(after);
      expect(stageRoostContent(before, roostContentPatches(before, after))).toEqual(staged);
      expect(before).toEqual(saved);
      await stream.edit(id, seq, ops);
      seq += BigInt(ops.length);
      const read = await stream.readTurn(id);
      if (read.kind !== 'found') throw new Error('Expected native content');
      const actual = decodeJson(new TextEncoder().encode(read.turn.contentJson));
      if (!(actual instanceof Map)) throw new Error('Expected envelope');
      expect(stagedSdk).toEqual(actual.get('content'));
      expect(toApplicationJson(actual.get('content') ?? null)).toEqual(after);
      before = staged;
      sdk = stagedSdk;
    }
    const immutable = structuredClone(before);
    const bad = [
      {
        kind: 'spliceText' as const,
        path: [{ key: 'content' }, { key: 'items' }, { index: 0n }, { key: 'text' }],
        index: 99999n,
        delete: 0n,
        text: 'bad',
      },
    ];
    expect(stageRoostContent(before, bad)).toBeUndefined();
    await expect(stream.edit(id, seq, bad)).rejects.toThrow();
    expect(before).toEqual(immutable);
    await stream.seal(id, seq);
    await client.close();
    client = new RoostNativeClient(options);
    await client.ready;
    const reopened = await client.stream('staged-operations').readTurn(id);
    if (reopened.kind !== 'found') throw new Error('Expected reopened content');
    expect(JSON.parse(reopened.turn.contentJson).content).toEqual(before);
    expect(reopened.turn.sealed).not.toBeNull();
    expect(Object.hasOwn(Object.prototype, 'own')).toBe(false);
  } finally {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  }
});

describe('local Roost release-candidate binding', () => {
  it('converts Roost lossless JSON into the Lody port DTO', () => {
    const row: HistoryProjectedMessage = {
      businessId: 'assistant-1',
      segmentId: 'primary',
      turnId: new Uint8Array(16),
      content: fromApplicationJson({
        id: 'storage-id-must-not-win',
        role: 'assistant',
        timestamp: '2026-10-03T00:00:01.000Z',
        items: [{ type: 'text', text: 'hello' }],
      }),
      nextSeq: 1n,
      sealed: true,
    };

    expect(adaptRoostProjectedMessage(row)).toEqual({
      businessId: 'assistant-1',
      segmentId: 'primary',
      content: {
        id: 'storage-id-must-not-win',
        role: 'assistant',
        timestamp: '2026-10-03T00:00:01.000Z',
        items: [{ type: 'text', text: 'hello' }],
      },
      nextSeq: 1n,
      sealed: true,
    });
  });

  it('handles multi-writer concurrent writes, state re-migration (A->B->A), and permission adoption over sealed/unsealed turns', async () => {
    const [
      { RoostNativeClient },
      { NodeLodyHistory },
      { installRoostNodeSessionBackend, acquireRoostStreamsSyncOwner },
      { createSessionBackend },
      { SessionDocument },
      { LoroRepo },
      { getSessionRoomId, SessionStatusFactory },
    ] = await Promise.all([
      import('@loro-dev/roost-node'),
      import('@loro-dev/roost/lody-history'),
      import('../src/session/roost-node-session'),
      import('../src/session/session-backend'),
      import('../src/lib/loro/doc'),
      import('loro-repo'),
      import('@lody/shared'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-multiwriter-'));
    const seedB = new Uint8Array(32).fill(42);
    const seedC = new Uint8Array(32).fill(43);
    const ownerB = Identity.fromSeed(seedB).owner();
    const ownerC = Identity.fromSeed(seedC).owner();
    const sessionId = 'multiwriter-session' as import('@lody/shared').SessionId;
    const streamId = `lody-session:${sessionId}`;

    installRoostNodeSessionBackend({ dbPath: join(directory, 'writer-a.db') });

    const makeClient = (name: string, seed: Uint8Array, clockMs: bigint) =>
      new RoostNativeClient({
        dbPath: join(directory, `${name}.db`),
        seed,
        allowedOwners: 'any',
        clockMs,
        maxQueuedRequests: 32,
        maxQueuedBytes: 8 * 1024 * 1024,
      });

    const clientB = makeClient('writer-b', seedB, 1_700_000_001_000n);
    const clientC = makeClient('writer-c', seedC, 1_700_000_002_000n);
    const repo = await LoroRepo.create({});
    let ownerLease: Awaited<ReturnType<typeof acquireRoostStreamsSyncOwner>> | undefined;

    try {
      await Promise.all([clientB.ready, clientC.ready]);
      await repo.upsertDocMeta(getSessionRoomId(sessionId), {
        id: sessionId,
        historyBackend: 'roost',
        userId: 'test-user',
        machineId: 'test-machine',
        status: SessionStatusFactory.idle(),
      });
      const doc = new SessionDocument(repo, sessionId, (room) => repo.unloadDoc(room));
      doc.handle = await repo.openPersistedDoc(getSessionRoomId(sessionId));
      doc.composeSessionData(doc.handle.doc, undefined, { historyBackend: 'roost' });

      const backendA = await createSessionBackend(doc, { historyBackend: 'roost' });
      ownerLease = await acquireRoostStreamsSyncOwner();
      const ownerA = ownerLease.owner;
      const streamA = ownerLease.client.stream(streamId);
      const streamB = clientB.stream(streamId);
      const streamC = clientC.stream(streamId);
      const historyB = new NodeLodyHistory(streamB, ownerB);
      const historyC = new NodeLodyHistory(streamC, ownerC);

      // 1. Writer B (browser) accepts a sealed user turn directly.
      const foreignUser: SessionHistoryInput = {
        id: 'browser-user-1',
        role: 'user',
        timestamp: '2026-11-01T00:00:00.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'Run checks from browser' }],
      };
      const browserTurn = await historyB.accept(
        {
          kind: 'message',
          businessId: foreignUser.id,
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(foreignUser),
        },
        { seal: true }
      );
      await streamA.importBatch(await streamB.exportTurns([browserTurn.turnId]));

      // 2. Writer A (CLI) updates the foreign-authored turn status -> writes a state segment.
      const markSeen = await backendA.applyHistoryAction({
        kind: 'user-status',
        turnId: foreignUser.id,
        status: 'seen',
      });
      expect(markSeen.matched).toBe(true);
      expect(await backendA.readTurn(foreignUser.id)).toMatchObject({
        state: 'ready',
        turn: { id: foreignUser.id, status: 'seen' },
      });

      // 3. Writer B creates a newer state segment for the same turn, then Writer A re-migrates (A -> B -> A).
      const primaryHex = Buffer.from(browserTurn.turnId).toString('hex');
      const stateB = await historyB.acceptState(
        {
          businessId: foreignUser.id,
          primaryTurnId: browserTurn.turnId,
          parents: [],
          content: fromApplicationJson(
            createRoostMessageState(foreignUser, primaryHex, { ...foreignUser, status: 'pending' })
          ),
        },
        { seal: true }
      );
      await streamA.importBatch(await streamB.exportTurns([stateB.turnId]));
      const markHandled = await backendA.applyHistoryAction({
        kind: 'user-status',
        turnId: foreignUser.id,
        status: 'handled',
      });
      expect(markHandled.matched).toBe(true);
      expect(await backendA.readTurn(foreignUser.id)).toMatchObject({
        state: 'ready',
        turn: { id: foreignUser.id, status: 'handled' },
      });

      // 4. Permission adoption on an UNSEALED assistant primary body.
      const unsealedAssistant: SessionHistoryInput = {
        id: 'assistant-unsealed-perm',
        role: 'assistant',
        userTurnId: foreignUser.id,
        timestamp: '2026-11-01T00:00:01.000Z',
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc-unsealed',
            title: 'Unsealed tool',
            status: 'in_progress',
            permissionRequest: { requestId: 'req-unsealed', options: [] },
          },
        ],
      };
      await backendA.appendHistoryTurn(unsealedAssistant);
      await backendA.flushLocalWrites();
      expect(
        await backendA.adoptPermissionOutcome!(
          'req-unsealed',
          { outcome: 'selected', optionId: 'allow-once' },
          { turnId: unsealedAssistant.id }
        )
      ).toBe(true);
      await backendA.flushLocalWrites();
      expect(await backendA.readTurn(unsealedAssistant.id)).toMatchObject({
        state: 'ready',
        turn: {
          items: [
            {
              permissionRequest: {
                requestId: 'req-unsealed',
                outcome: { outcome: 'selected', optionId: 'allow-once' },
              },
            },
          ],
        },
      });

      // 5. Permission adoption on a SEALED assistant turn that ALREADY has a browser permission_response overlaid.
      const sealedAssistant: SessionHistoryInput = {
        id: 'assistant-sealed-perm',
        role: 'assistant',
        userTurnId: foreignUser.id,
        timestamp: '2026-11-01T00:00:02.000Z',
        finished: true,
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc-sealed',
            title: 'Sealed tool',
            status: 'in_progress',
            permissionRequest: { requestId: 'req-sealed', options: [] },
          },
        ],
      };
      await backendA.appendHistoryTurn(sealedAssistant);
      await backendA.flushLocalWrites();

      // Competing permission responses from Writer B (earlier) and Writer C (later).
      const respB = await historyB.respondPermission({
        requestId: 'req-sealed',
        assistantBusinessId: sealedAssistant.id,
        outcome: fromApplicationJson({ outcome: 'selected', optionId: 'allow-once' }),
        parents: [],
      });
      const respC = await historyC.respondPermission({
        requestId: 'req-sealed',
        assistantBusinessId: sealedAssistant.id,
        outcome: fromApplicationJson({ outcome: 'cancelled' }),
        parents: [],
      });
      await streamA.importBatch(await streamB.exportTurns([respB.turnId]));
      await streamA.importBatch(await streamC.exportTurns([respC.turnId]));

      // Projected read already sees Writer B's winning permission_response.
      expect(await backendA.readTurn(sealedAssistant.id)).toMatchObject({
        state: 'ready',
        turn: {
          items: [
            {
              permissionRequest: {
                requestId: 'req-sealed',
                outcome: { outcome: 'selected', optionId: 'allow-once' },
              },
            },
          ],
        },
      });

      // Calling adoptPermissionOutcome MUST NOT short-circuit on the overlaid projection;
      // it must write an authoritative state segment onto the sealed assistant turn.
      const historyA = new NodeLodyHistory(streamA, ownerA);
      const beforeStates = await historyA.listStateSegments(
        (await historyA.readVisibleByBusinessId(sealedAssistant.id)).at(-1)!.primary.turnId
      );
      expect(beforeStates).toHaveLength(0);

      expect(
        await backendA.adoptPermissionOutcome!(
          'req-sealed',
          { outcome: 'selected', optionId: 'allow-once' },
          { turnId: sealedAssistant.id }
        )
      ).toBe(true);
      await backendA.flushLocalWrites();

      const afterStates = await historyA.listStateSegments(
        (await historyA.readVisibleByBusinessId(sealedAssistant.id)).at(-1)!.primary.turnId
      );
      expect(afterStates.length).toBeGreaterThanOrEqual(1);

      const foreignUnsealedAssistant: SessionHistoryInput = {
        id: 'assistant-foreign-unsealed',
        role: 'assistant',
        userTurnId: foreignUser.id,
        timestamp: '2026-11-01T00:00:03.000Z',
        finished: false,
        items: [{ type: 'text', text: 'partial from B' }],
        fileDiff: [],
      };
      const foreignTurn = await historyB.accept(
        {
          kind: 'message',
          businessId: foreignUnsealedAssistant.id,
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(foreignUnsealedAssistant),
        },
        { seal: false }
      );
      await streamA.importBatch(await streamB.exportTurns([foreignTurn.turnId]));
      await backendA.applyHistoryAction({
        kind: 'finish-assistant',
        turnId: foreignUnsealedAssistant.id,
        endedAt: 1_700_000_005_000,
      });
      await backendA.flushLocalWrites();
      expect(await backendA.readTurn(foreignUnsealedAssistant.id)).toMatchObject({
        state: 'ready',
        turn: { id: foreignUnsealedAssistant.id, finished: true },
      });

      const removable: SessionHistoryInput = {
        id: 'turn-reappend-remove',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-11-01T00:00:04.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'v1' }],
        fileDiff: [],
      };
      await backendA.appendHistoryTurn(removable);
      await backendA.applyHistoryAction({ kind: 'remove-turn', turnId: removable.id });
      expect(await backendA.readTurn(removable.id)).toEqual({ state: 'missing' });
      const pubAfterRemove = await backendA.history.getPublication!();
      expect(SessionHistoryChangeSchema.safeParse(pubAfterRemove.historyChange).success).toBe(true);

      const v2Turn = { ...removable, items: [{ type: 'text' as const, text: 'v2' }] };
      await backendA.appendHistoryTurn(v2Turn);
      expect(await backendA.readTurn(removable.id)).toMatchObject({
        state: 'ready',
        turn: { items: [{ type: 'text', text: 'v2' }] },
      });
      expect(await backendA.inputAcceptance!.lookup(removable)).toMatchObject({
        status: 'accepted',
        turnId: removable.id,
        active: false,
      });
      expect(await backendA.inputAcceptance!.lookup(v2Turn)).toMatchObject({
        status: 'accepted',
        turnId: removable.id,
        active: true,
      });
      await expect(
        backendA.inputAcceptance!.lookup({
          ...removable,
          items: [{ type: 'text', text: 'v3-conflict' }],
        })
      ).rejects.toThrow(/conflict/i);
      await backendA.applyHistoryAction({ kind: 'remove-turn', turnId: removable.id });
      expect(await backendA.readTurn(removable.id)).toEqual({ state: 'missing' });

      await backendA.appendHistoryTurn({
        id: 'bulk-anchor-assistant',
        role: 'assistant',
        userTurnId: foreignUser.id,
        acpTurnId: 'acp-fork-1',
        timestamp: '2026-11-01T00:00:59.000Z',
        finished: true,
        items: [{ type: 'text', text: 'anchor' }],
        fileDiff: [],
      });
      const bulkStart = 'bulk-u-00';
      const bulkTurns: SessionHistoryInput[] = [
        {
          id: bulkStart,
          role: 'user',
          userId: 'user-1',
          timestamp: '2026-11-01T00:01:00.000Z',
          status: 'handled',
          items: [{ type: 'text', text: 'bulk-0' }],
          fileDiff: [],
        },
        ...Array.from({ length: 31 }, (_, idx): SessionHistoryInput => ({
          id: `bulk-a-${String(idx + 1).padStart(2, '0')}`,
          role: 'assistant',
          userTurnId: bulkStart,
          timestamp: `2026-11-01T00:01:${String(idx + 1).padStart(2, '0')}.000Z`,
          finished: true,
          items: [{ type: 'text', text: `bulk-reply-${idx + 1}` }],
          fileDiff: [],
        })),
      ];
      for (const turn of bulkTurns) {
        await backendA.appendHistoryTurn(turn);
      }
      const bulkReplacement: SessionHistoryInput = {
        id: 'bulk-u-replaced',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-11-01T00:02:00.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'replaced-all-32' }],
        fileDiff: [],
      };
      const editResult = await backendA.replaceEditableTail({
        expectedUserTurnId: bulkStart,
        expectedForkTurnId: 'acp-fork-1',
        replacement: bulkReplacement,
      });
      expect(editResult.status).toBe('accepted');
      expect(await backendA.readTurn(bulkStart)).toEqual({ state: 'missing' });
      expect(await backendA.readTurn(bulkReplacement.id)).toMatchObject({
        state: 'ready',
        turn: { id: bulkReplacement.id },
      });
      const pubAfterBulk = await backendA.history.getPublication!();
      expect(SessionHistoryChangeSchema.safeParse(pubAfterBulk.historyChange).success).toBe(true);

      // 7. Concurrent multi-writer duplicate primary for the same businessId deduplicates without bricking dispatch.
      const dupTurn: SessionHistoryInput = {
        id: 'dup-multiwriter-user',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-11-01T00:03:00.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'duplicate primary from two writers' }],
        fileDiff: [],
      };
      await backendA.appendHistoryTurn(dupTurn);
      const dupB = await historyB.accept(
        {
          kind: 'message',
          businessId: dupTurn.id,
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson(dupTurn),
        },
        { seal: true }
      );
      await streamA.importBatch(await streamB.exportTurns([dupB.turnId]));
      const dedupedHistory = await backendA.readHistory();
      expect(dedupedHistory.filter((entry) => entry.id === dupTurn.id)).toHaveLength(1);
      const dispatchAfterDup = await backendA.readDispatchHistory([dupTurn.id]);
      expect(dispatchAfterDup.some((entry) => entry.id === dupTurn.id)).toBe(true);

      // 8. Long expectedUserTurnId (950 bytes) in replaceEditableTail stays within 1024-byte operationId cap,
      // and >256 readTurns chunks readVisiblePrimaryTurnIdsByBusinessIds cleanly.
      await backendA.appendHistoryTurn({
        id: 'long-anchor-assistant',
        role: 'assistant',
        userTurnId: dupTurn.id,
        acpTurnId: 'acp-fork-long',
        timestamp: '2026-11-01T00:03:10.000Z',
        finished: true,
        items: [{ type: 'text', text: 'anchor-long' }],
        fileDiff: [],
      });
      const longTurnId = `long-u-${'x'.repeat(940)}`;
      await backendA.appendHistoryTurn({
        id: longTurnId,
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-11-01T00:03:20.000Z',
        status: 'handled',
        items: [{ type: 'text', text: 'original-long' }],
        fileDiff: [],
      });
      const longEdit = await backendA.replaceEditableTail({
        expectedUserTurnId: longTurnId,
        expectedForkTurnId: 'acp-fork-long',
        replacement: {
          id: 'long-u-replacement',
          role: 'user',
          userId: 'user-1',
          timestamp: '2026-11-01T00:03:30.000Z',
          status: 'pending',
          items: [{ type: 'text', text: 'replaced-long' }],
          fileDiff: [],
        },
      });
      expect(longEdit.status).toBe('accepted');

      const bulkReadIds = Array.from({ length: 270 }, (_, idx) =>
        idx === 0 ? 'long-u-replacement' : `nonexistent-${idx}`
      );
      const bulkReads = await backendA.history.readTurns!(bulkReadIds);
      expect(bulkReads).toHaveLength(270);
      expect(bulkReads[0]).toMatchObject({ state: 'ready', turn: { id: 'long-u-replacement' } });

      // 9. Cloud-synced stream commits upsert-turn with beforeTurnId in-place via supersedeAndAppend without generation rotation.
      const syncedKey = new Uint8Array([1, 2, 3, 4]);
      await streamA.compareAndWriteIndex(
        [{ table: 'lody_streams_explicit_synced_v1', key: syncedKey, value: null }],
        [{ table: 'lody_streams_explicit_synced_v1', key: syncedKey, value: new Uint8Array([1]) }]
      );
      const insertedBefore = await backendA.applyHistoryAction({
        kind: 'upsert-turn',
        turn: {
          id: 'synced-notice-before',
          role: 'system',
          timestamp: '2026-11-01T00:03:25.000Z',
          items: [{ type: 'text', text: 'in-place synced notice' }],
          fileDiff: [],
        } as never,
        beforeTurnId: 'long-u-replacement',
      });
      expect(insertedBefore.matched).toBe(true);
      const afterSyncedInsert = (await backendA.readHistory()).map((entry) => entry.id);
      expect(afterSyncedInsert.slice(-2)).toEqual(['synced-notice-before', 'long-u-replacement']);

      // 10. Multi-writer duplicate primaries deduplicate in paged directory reads and supersede all copies on remove-turn.
      const dupPrimaryTurn: SessionHistoryInput = {
        id: 'dup-primary-turn',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-11-01T00:04:00.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'duplicate primary v1' }],
        fileDiff: [],
      };
      await backendA.appendHistoryTurn(dupPrimaryTurn);
      const dupPrimaryB = await historyB.accept(
        {
          kind: 'message',
          businessId: dupPrimaryTurn.id,
          segmentId: 'primary:peer-b',
          parents: [],
          content: fromApplicationJson({
            ...dupPrimaryTurn,
            items: [{ type: 'text', text: 'duplicate primary v2' }],
          }),
        },
        { seal: true }
      );
      await streamA.importBatch(await streamB.exportTurns([dupPrimaryB.turnId]));
      await backendA.flushLocalWrites();
      const dupPage = await backendA.history.readLatestDirectoryPage!(40);
      expect(dupPage.rows.filter((row) => row.turnId === dupPrimaryTurn.id)).toHaveLength(1);
      await backendA.applyHistoryAction({ kind: 'remove-turn', turnId: dupPrimaryTurn.id });
      expect(await backendA.readTurn(dupPrimaryTurn.id)).toEqual({ state: 'missing' });

      // 11. inputAcceptance.lookup stays active after upsert-turn rewrites mutable status with same user content.
      const statusRewriteUser: SessionHistoryInput = {
        id: 'status-rewrite-user',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-11-01T00:04:10.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'keep my text' }],
        fileDiff: [],
      };
      await backendA.inputAcceptance!.accept(statusRewriteUser);
      await backendA.applyHistoryAction({
        kind: 'upsert-turn',
        turn: { ...statusRewriteUser, status: 'handled' },
      });
      expect(await backendA.inputAcceptance!.lookup(statusRewriteUser)).toMatchObject({
        status: 'accepted',
        turnId: statusRewriteUser.id,
        active: true,
      });

      // 12. Repeated append -> remove -> append -> remove -> append with same id & content succeeds via segmentId disambiguation.
      const repeatTurn: SessionHistoryInput = {
        id: 'repeat-same-turn',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-11-01T00:04:20.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'repeat identical body' }],
        fileDiff: [],
      };
      for (let cycle = 0; cycle < 3; cycle += 1) {
        await backendA.appendHistoryTurn(repeatTurn);
        expect(await backendA.readTurn(repeatTurn.id)).toMatchObject({
          state: 'ready',
          turn: { id: repeatTurn.id, items: [{ type: 'text', text: 'repeat identical body' }] },
        });
        if (cycle < 2) {
          await backendA.applyHistoryAction({ kind: 'remove-turn', turnId: repeatTurn.id });
          expect(await backendA.readTurn(repeatTurn.id)).toEqual({ state: 'missing' });
        }
      }

      // 13. In-place upsert-turn replacing user content v1 -> v2 marks lookup(v1) inactive and rejects conflicting v2 identity.
      const replacedV1: SessionHistoryInput = {
        id: 'replaced-user-content',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-11-01T00:04:30.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'content-v1' }],
        fileDiff: [],
      };
      const replacedV2: SessionHistoryInput = {
        ...replacedV1,
        items: [{ type: 'text', text: 'content-v2' }],
      };
      await backendA.inputAcceptance!.accept(replacedV1);
      await backendA.applyHistoryAction({ kind: 'upsert-turn', turn: replacedV2 });
      expect(await backendA.inputAcceptance!.lookup(replacedV1)).toMatchObject({
        status: 'accepted',
        turnId: replacedV1.id,
        active: false,
      });
      await expect(backendA.inputAcceptance!.lookup(replacedV2)).rejects.toMatchObject({
        code: 'conflict',
      });

      // 14. applyAgentBatch on a sealed assistant turn commits state segment and receipt atomically so replay does not duplicate text.
      const sealedAgentTurn: SessionHistoryInput = {
        id: 'sealed-agent-atomic',
        role: 'assistant',
        userTurnId: replacedV1.id,
        timestamp: '2026-11-01T00:04:40.000Z',
        finished: true,
        items: [{ type: 'text', text: 'base' }],
        fileDiff: [],
      };
      await backendA.appendHistoryTurn(sealedAgentTurn);
      await backendA.flushLocalWrites();
      await backendA.applyAgentBatch({
        targetAssistantEntryId: sealedAgentTurn.id,
        operationIds: ['sealed-atomic-op-1'],
        contents: [{ type: 'text', text: '+delta' }],
      });
      await backendA.applyAgentBatch({
        targetAssistantEntryId: sealedAgentTurn.id,
        operationIds: ['sealed-atomic-op-1'],
        contents: [{ type: 'text', text: '+delta' }],
      });
      expect(await backendA.readTurn(sealedAgentTurn.id)).toMatchObject({
        state: 'ready',
        turn: {
          id: sealedAgentTurn.id,
          items: [{ type: 'text', text: 'base+delta' }],
        },
      });

      // 15. applyAgentBatch appending a new assistant turn with receipts records structural commitMetadata so readChanges exposes it.
      const beforeAppendCheckpoint = await backendA.history.getCheckpoint!();
      await backendA.applyAgentBatch({
        targetAssistantEntryId: undefined,
        operationIds: ['autonomous-append-op-1'],
        contents: [{ type: 'text', text: 'autonomous-turn' }],
      });
      const changesAfterAppend = await backendA.history.readChanges!(beforeAppendCheckpoint);
      expect(changesAfterAppend).toMatchObject({
        state: 'ready',
        structure: true,
      });
      if (changesAfterAppend.state === 'ready') {
        expect(changesAfterAppend.from).toBeTypeOf('number');
      }

      await doc.destroy({ preserveStatus: true });
    } finally {
      await ownerLease?.release();
      await repo.destroy();
      await Promise.all([clientB.close(), clientC.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('deduplicates cross-page multi-writer primaries across forward and backward directory pages', async () => {
    const [
      { RoostNativeClient },
      { fromApplicationJson, NodeLodyHistory },
      { acquireRoostStreamsSyncOwner, installRoostNodeSessionBackend },
      { createSessionBackend },
      { SessionDocument },
      { LoroRepo },
      { getSessionRoomId, SessionStatusFactory },
    ] = await Promise.all([
      import('@loro-dev/roost-node'),
      import('@loro-dev/roost/lody-history'),
      import('../src/session/roost-node-session'),
      import('../src/session/session-backend'),
      import('../src/lib/loro/doc'),
      import('loro-repo'),
      import('@lody/shared'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-crosspage-dup-'));
    const seedB = new Uint8Array(32).fill(52);
    const seedC = new Uint8Array(32).fill(53);
    const ownerB = Identity.fromSeed(seedB).owner();
    const ownerC = Identity.fromSeed(seedC).owner();
    const sessionId = 'crosspage-dup-session' as import('@lody/shared').SessionId;
    const streamId = `lody-session:${sessionId}`;

    installRoostNodeSessionBackend({ dbPath: join(directory, 'writer-a.db') });
    const nowMs = BigInt(Date.now());
    const clientB = new RoostNativeClient({
      dbPath: join(directory, 'writer-b.db'),
      seed: seedB,
      allowedOwners: 'any',
      clockMs: nowMs - 60_000n,
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    const clientC = new RoostNativeClient({
      dbPath: join(directory, 'writer-c.db'),
      seed: seedC,
      allowedOwners: 'any',
      clockMs: nowMs + 60_000n,
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    const repo = await LoroRepo.create({});
    let ownerLease: Awaited<ReturnType<typeof acquireRoostStreamsSyncOwner>> | undefined;
    try {
      await Promise.all([clientB.ready, clientC.ready]);
      await repo.upsertDocMeta(getSessionRoomId(sessionId), {
        id: sessionId,
        historyBackend: 'roost',
        userId: 'test-user',
        machineId: 'test-machine',
        status: SessionStatusFactory.idle(),
      });
      const doc = new SessionDocument(repo, sessionId, (room) => repo.unloadDoc(room));
      doc.handle = await repo.openPersistedDoc(getSessionRoomId(sessionId));
      doc.composeSessionData(doc.handle.doc, undefined, { historyBackend: 'roost' });

      const backendA = await createSessionBackend(doc, { historyBackend: 'roost' });
      ownerLease = await acquireRoostStreamsSyncOwner();
      const streamA = ownerLease.client.stream(streamId);
      const streamB = clientB.stream(streamId);
      const streamC = clientC.stream(streamId);
      const historyB = new NodeLodyHistory(streamB, ownerB);
      const historyC = new NodeLodyHistory(streamC, ownerC);

      const dupOldTurn = await historyB.accept(
        {
          kind: 'message',
          businessId: 'dup-cross-page',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson({
            id: 'dup-cross-page',
            role: 'user',
            userId: 'user-1',
            timestamp: '2026-11-01T00:01:00.000Z',
            status: 'pending',
            items: [{ type: 'text', text: 'older-primary' }],
            fileDiff: [],
          }),
        },
        { seal: true }
      );
      await streamA.importBatch(await streamB.exportTurns([dupOldTurn.turnId]));
      for (let i = 0; i < 6; i += 1) {
        await backendA.appendHistoryTurn({
          id: `dup-filler-${i}`,
          role: 'user',
          userId: 'user-1',
          timestamp: `2026-11-01T00:01:0${i + 1}.000Z`,
          status: 'pending',
          items: [{ type: 'text', text: `filler-${i}` }],
          fileDiff: [],
        });
      }
      const dupNewTurn = await historyC.accept(
        {
          kind: 'message',
          businessId: 'dup-cross-page',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson({
            id: 'dup-cross-page',
            role: 'user',
            userId: 'user-1',
            timestamp: '2026-11-01T00:02:00.000Z',
            status: 'handled',
            items: [{ type: 'text', text: 'newer-primary' }],
            fileDiff: [],
          }),
        },
        { seal: true }
      );
      await streamA.importBatch(await streamC.exportTurns([dupNewTurn.turnId]));
      await backendA.flushLocalWrites();

      const forwardRows: Array<{ turnId: string; status?: string }> = [];
      let forwardPage = await backendA.history.readOldestDirectoryPage!(3);
      expect(forwardPage.rows.some((row) => row.turnId === 'dup-cross-page')).toBe(false);
      for (;;) {
        for (const row of forwardPage.rows) {
          forwardRows.push({ turnId: row.turnId, status: row.scalars.status });
        }
        if (!forwardPage.hasMoreNewer || !forwardPage.forwardCursor) break;
        forwardPage = await backendA.history.readNewerDirectoryPage!(forwardPage.forwardCursor, 3);
      }
      expect(forwardRows.filter((row) => row.turnId === 'dup-cross-page')).toEqual([
        { turnId: 'dup-cross-page', status: 'handled' },
      ]);
      expect(forwardRows.at(-1)).toEqual({ turnId: 'dup-cross-page', status: 'handled' });

      const backwardRows: Array<{ turnId: string; status?: string }> = [];
      let backwardPage = await backendA.history.readLatestDirectoryPage!(3);
      for (;;) {
        for (const row of backwardPage.rows) {
          backwardRows.push({ turnId: row.turnId, status: row.scalars.status });
        }
        if (!backwardPage.hasMoreOlder || !backwardPage.cursor) break;
        backwardPage = await backendA.history.readOlderDirectoryPage!(backwardPage.cursor, 3);
      }
      expect(backwardRows.filter((row) => row.turnId === 'dup-cross-page')).toEqual([
        { turnId: 'dup-cross-page', status: 'handled' },
      ]);

      await doc.destroy({ preserveStatus: true });
    } finally {
      await ownerLease?.release();
      await repo.destroy();
      await Promise.all([clientB.close(), clientC.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('syncs cloud-synced operation_completion_batch inserted before an open assistant turn to a remote replica', async () => {
    const [
      { RoostNativeClient },
      { NodeLodyHistory },
      { acquireRoostStreamsSyncOwner, installRoostNodeSessionBackend },
      { createSessionBackend },
      { SessionDocument },
      { LoroRepo },
      { getSessionRoomId, SessionStatusFactory },
    ] = await Promise.all([
      import('@loro-dev/roost-node'),
      import('@loro-dev/roost/lody-history'),
      import('../src/session/roost-node-session'),
      import('../src/session/session-backend'),
      import('../src/lib/loro/doc'),
      import('loro-repo'),
      import('@lody/shared'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-batch-order-'));
    const seedB = new Uint8Array(32).fill(62);
    const ownerB = Identity.fromSeed(seedB).owner();
    const sessionId = 'batch-order-sync-session' as import('@lody/shared').SessionId;
    const streamId = `lody-session:${sessionId}`;

    installRoostNodeSessionBackend({ dbPath: join(directory, 'writer-a.db') });
    const clientB = new RoostNativeClient({
      dbPath: join(directory, 'writer-b.db'),
      seed: seedB,
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    const repo = await LoroRepo.create({});
    let doc: InstanceType<typeof SessionDocument> | undefined;
    let ownerLease: Awaited<ReturnType<typeof acquireRoostStreamsSyncOwner>> | undefined;
    let clientBClosed = false;
    try {
      await clientB.ready;
      await repo.upsertDocMeta(getSessionRoomId(sessionId), {
        id: sessionId,
        historyBackend: 'roost',
        userId: 'test-user',
        machineId: 'test-machine',
        status: SessionStatusFactory.idle(),
      });
      doc = new SessionDocument(repo, sessionId, (room) => repo.unloadDoc(room));
      doc.handle = await repo.openPersistedDoc(getSessionRoomId(sessionId));
      doc.composeSessionData(doc.handle.doc, undefined, { historyBackend: 'roost' });

      const backendA = await createSessionBackend(doc, { historyBackend: 'roost' });
      ownerLease = await acquireRoostStreamsSyncOwner();
      const streamA = ownerLease.client.stream(streamId);
      const streamB = clientB.stream(streamId);
      const historyB = new NodeLodyHistory(streamB, ownerB);

      const syncedKey = new Uint8Array([1, 2, 3, 4]);
      await streamA.compareAndWriteIndex(
        [{ table: 'lody_streams_explicit_synced_v1', key: syncedKey, value: null }],
        [{ table: 'lody_streams_explicit_synced_v1', key: syncedKey, value: new Uint8Array([1]) }]
      );

      await backendA.appendHistoryTurn({
        id: 'u1',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-11-01T00:03:20.000Z',
        status: 'handled',
        items: [{ type: 'text', text: 'first turn' }],
        fileDiff: [],
      });
      await backendA.openAssistantTurn({
        turnId: 'assistant:auto-batch-1',
        userTurnId: 'auto-batch-1',
        timestamp: '2026-11-01T00:03:30.000Z',
      });
      const roostBatchId = '11111111-1111-4111-8111-111111111111';
      const batchInsert = await backendA.applyHistoryAction({
        kind: 'upsert-turn',
        beforeTurnId: 'assistant:auto-batch-1',
        turn: {
          id: 'auto-batch-1',
          role: 'system',
          author: { v: 1, kind: 'system' },
          userId: 'user-1',
          timestamp: '2026-11-01T00:03:31.000Z',
          finished: true,
          fileDiff: [],
          items: [
            {
              type: 'operation_completion_batch',
              batchId: roostBatchId,
              memberCount: 1,
              members: [],
              deliveryStatus: 'prepared',
            },
          ],
        },
      });
      expect(batchInsert.matched).toBe(true);
      await backendA.applyHistoryAction({
        kind: 'operation-batch-status',
        batchId: roostBatchId,
        turnId: 'auto-batch-1',
        status: 'submitted',
      });
      await backendA.applyAgentBatch({
        targetAssistantEntryId: 'assistant:auto-batch-1',
        operationIds: ['woken-reply-op-1'],
        contents: [{ type: 'text', text: 'woken reply after batch' }],
      });
      await backendA.applyHistoryAction({
        kind: 'finish-assistant',
        turnId: 'assistant:auto-batch-1',
        endedAt: Date.parse('2026-11-01T00:03:40.000Z'),
      });
      await backendA.applyHistoryAction({
        kind: 'operation-batch-status',
        batchId: roostBatchId,
        turnId: 'auto-batch-1',
        status: 'settled',
      });

      const localHistory = await backendA.readHistory();
      expect(localHistory.map((entry) => entry.id)).toEqual([
        'u1',
        'auto-batch-1',
        'assistant:auto-batch-1',
      ]);
      expect(localHistory.at(-2)?.items?.[0]).toMatchObject({
        type: 'operation_completion_batch',
        batchId: roostBatchId,
        deliveryStatus: 'settled',
      });
      expect(localHistory.at(-1)).toMatchObject({
        id: 'assistant:auto-batch-1',
        role: 'assistant',
        finished: true,
        items: [{ type: 'text', text: 'woken reply after batch' }],
      });

      const syncScope = { remoteId: new Uint8Array(16).fill(9) };
      let importedBatches = 0;
      for (;;) {
        const pending = await streamA.pullPendingBatch(syncScope, { maxBytes: 1024 * 1024 });
        if (!pending || pending.items.length === 0) break;
        const imported = await streamB.importRemoteBatch(syncScope, { items: pending.items });
        expect(imported.hasPendingDependencies).toBe(false);
        await streamA.confirmPendingBatch(syncScope, pending.receipt);
        importedBatches += 1;
      }
      expect(importedBatches).toBeGreaterThan(0);

      const remoteHistory = await createRoostHistoryReader(
        createRoostReadPort(historyB, () => ({ initial: [], unsubscribe: () => {} }))
      ).readAll();
      expect(remoteHistory.map((entry) => entry.id)).toEqual([
        'u1',
        'auto-batch-1',
        'assistant:auto-batch-1',
      ]);
      expect(remoteHistory.at(-2)?.items?.[0]).toMatchObject({
        type: 'operation_completion_batch',
        batchId: roostBatchId,
      });
      const remoteBatchPrimary = (await historyB.readVisibleByBusinessId('auto-batch-1')).at(
        -1
      )!.primary;
      const remoteBatchStates = await historyB.listStateSegments(remoteBatchPrimary.turnId);
      expect(remoteBatchStates.length).toBeGreaterThan(0);
      const projectedRemoteBatch = applyRoostMessageState(
        toApplicationJson(remoteBatchPrimary.content),
        Buffer.from(remoteBatchPrimary.turnId).toString('hex'),
        toApplicationJson(remoteBatchStates.at(-1)!.content)
      ) as { items?: Array<Record<string, unknown>> };
      expect(projectedRemoteBatch.items?.[0]).toMatchObject({
        type: 'operation_completion_batch',
        batchId: roostBatchId,
        deliveryStatus: 'settled',
      });
      expect(remoteHistory.at(-1)).toMatchObject({
        id: 'assistant:auto-batch-1',
        role: 'assistant',
        finished: true,
        items: [{ type: 'text', text: 'woken reply after batch' }],
      });

      // Also verify the remote replica through the production SessionBackend, which overlays
      // replicated state segments directly onto the projected history.
      await doc.destroy({ preserveStatus: true });
      doc = undefined;
      await ownerLease.release();
      ownerLease = undefined;
      await clientB.close();
      clientBClosed = true;

      installRoostNodeSessionBackend({ dbPath: join(directory, 'writer-b.db') });
      const docB = new SessionDocument(repo, sessionId, (room) => repo.unloadDoc(room));
      try {
        docB.handle = await repo.openPersistedDoc(getSessionRoomId(sessionId));
        docB.composeSessionData(docB.handle.doc, undefined, { historyBackend: 'roost' });
        const backendB = await createSessionBackend(docB, { historyBackend: 'roost' });
        const remoteBackendHistory = await backendB.readHistory();
        expect(remoteBackendHistory.map((entry) => entry.id)).toEqual([
          'u1',
          'auto-batch-1',
          'assistant:auto-batch-1',
        ]);
        expect(remoteBackendHistory.at(-2)?.items?.[0]).toMatchObject({
          type: 'operation_completion_batch',
          batchId: roostBatchId,
          deliveryStatus: 'settled',
        });
        expect(remoteBackendHistory.at(-1)).toMatchObject({
          id: 'assistant:auto-batch-1',
          role: 'assistant',
          finished: true,
          items: [{ type: 'text', text: 'woken reply after batch' }],
        });
      } finally {
        await docB.destroy({ preserveStatus: true });
      }
    } finally {
      await doc?.destroy({ preserveStatus: true });
      await ownerLease?.release();
      await repo.destroy();
      if (!clientBClosed) await clientB.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('attaches permission requests on unencrypted Roost across a queued user tail and on an explicit finalized continuation target', async () => {
    const [
      { installRoostNodeSessionBackend },
      { createSessionBackend },
      { SessionDocument },
      { LoroRepo },
      { getSessionRoomId, SessionStatusFactory },
    ] = await Promise.all([
      import('../src/session/roost-node-session'),
      import('../src/session/session-backend'),
      import('../src/lib/loro/doc'),
      import('loro-repo'),
      import('@lody/shared'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'lody-roost-perm-attach-'));
    const sessionId = 'roost-perm-attach-session' as import('@lody/shared').SessionId;
    installRoostNodeSessionBackend({ dbPath: join(directory, 'history.db') });
    const repo = await LoroRepo.create({});
    let doc: InstanceType<typeof SessionDocument> | undefined;
    try {
      await repo.upsertDocMeta(getSessionRoomId(sessionId), {
        id: sessionId,
        historyBackend: 'roost',
        userId: 'test-user',
        machineId: 'test-machine',
        status: SessionStatusFactory.idle(),
      });
      doc = new SessionDocument(repo, sessionId, (room) => repo.unloadDoc(room));
      doc.handle = await repo.openPersistedDoc(getSessionRoomId(sessionId));
      doc.composeSessionData(doc.handle.doc, undefined, { historyBackend: 'roost' });
      const backend = await createSessionBackend(doc, { historyBackend: 'roost' });

      await backend.appendHistoryTurn({
        id: 'u1',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-11-01T00:00:00.000Z',
        status: 'handled',
        items: [{ type: 'text', text: 'start' }],
        fileDiff: [],
      });
      await backend.openAssistantTurn({
        turnId: 'assistant:u1',
        userTurnId: 'u1',
        timestamp: '2026-11-01T00:00:01.000Z',
      });
      await backend.appendHistoryTurn({
        id: 'u2-queued',
        role: 'user',
        userId: 'user-1',
        timestamp: '2026-11-01T00:00:02.000Z',
        status: 'pending',
        items: [{ type: 'text', text: 'queued follow-up' }],
        fileDiff: [],
      });

      const activeQueuedAttach = await backend.applyHistoryAction({
        kind: 'permission-request',
        requestId: 'req-queued-tail',
        request: {
          sessionId,
          toolCall: { toolCallId: 'tc-queued', title: 'Bash', kind: 'execute' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      });
      expect(activeQueuedAttach.matched).toBe(true);
      expect(await backend.readTurn('assistant:u1')).toMatchObject({
        state: 'ready',
        turn: {
          items: [
            {
              type: 'tool_call',
              toolCallId: 'tc-queued',
              permissionRequest: { requestId: 'req-queued-tail' },
            },
          ],
        },
      });

      await backend.applyHistoryAction({
        kind: 'finish-assistant',
        turnId: 'assistant:u1',
        endedAt: Date.parse('2026-11-01T00:00:10.000Z'),
      });

      const continuationRequest = {
        sessionId,
        toolCall: { toolCallId: 'tc-bg', title: 'Follow-up Bash', kind: 'execute' as const },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as const }],
      };
      const refusedWithoutFlag = await backend.applyHistoryAction({
        kind: 'permission-request',
        requestId: 'req-bg-refused',
        request: continuationRequest,
        targetAssistantEntryId: 'assistant:u1',
      });
      expect(refusedWithoutFlag.matched).toBe(false);

      const attachedContinuation = await backend.applyHistoryAction({
        kind: 'permission-request',
        requestId: 'req-bg-ok',
        request: continuationRequest,
        targetAssistantEntryId: 'assistant:u1',
        allowFinalizedTarget: true,
      });
      expect(attachedContinuation.matched).toBe(true);
      expect(await backend.readTurn('assistant:u1')).toMatchObject({
        state: 'ready',
        turn: {
          finished: true,
          items: expect.arrayContaining([
            expect.objectContaining({
              type: 'tool_call',
              toolCallId: 'tc-bg',
              permissionRequest: expect.objectContaining({ requestId: 'req-bg-ok' }),
            }),
          ]),
        },
      });
    } finally {
      await doc?.destroy({ preserveStatus: true });
      await repo.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
