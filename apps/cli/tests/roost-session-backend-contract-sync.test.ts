import {
  getLoroSessionHistoryStreamId,
  getSessionRoomId,
  parseSessionNotification,
  SessionHistoryChangesSchema,
  SessionStatusFactory,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { Effect } from 'effect';
import { applySessionHistoryPatches } from '@lody/shared/session-data';
import { decodeBatch, Identity } from '@loro-dev/roost';
import { RoostHostError, RoostNativeClient } from '@loro-dev/roost-node';
import { NodeLodyHistory } from '@loro-dev/roost/lody-history';
import { LoroRepo } from 'loro-repo';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SessionDocument } from '../src/lib/loro/doc';
import { handleACPUpdateMessage } from '../src/lib/acp/history';
import { createSessionBackend } from '../src/session/session-backend';
import { RoostStreamsSyncLegacy } from '../src/session/roost-streams-sync';
import { RoostDispatchIndex } from '../src/session/roost-dispatch-index';
import { readGoalProjection } from '../src/session/roost-goal-projection';
import { RoostHistoryGeneration } from '../src/session/roost-history-generation';
import { RoostHistoryHead } from '../src/session/roost-history-head';
import { encodeRoostContent } from '../src/session/roost-history-port';
import { loadRoostOwnerLegacy } from '../src/session/roost-writer-identity';
import { getDefaultLogger } from '../src/utils/logger';
import {
  coldHistoryHandlerFixture,
  nativeAssistant,
  nativeDirectory,
  nativeFixture,
  nativeUser,
  nextOrdinal,
  registerRoostNativeBackendSuite,
} from './roost-session-backend-test-helpers';

registerRoostNativeBackendSuite();
describe('Production Roost history semantics (projections, patches and goals)', () => {
  it('stops after the in-flight cloud append and resumes the remaining history over {workspaceId}:sh:{sessionId}', async () => {
    const workspaceId = 'synthetic-workspace' as WorkspaceId;
    const fixture = await nativeFixture(undefined, false, undefined, undefined, workspaceId);
    const sessionId = fixture.doc.sessionId;
    await fixture.backend.appendHistoryTurn(nativeUser('publish-on-resume-1'));
    const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const streamPath = `/ds/lody/${encodeURIComponent(physicalStreamId)}`;
    const posted: Uint8Array[] = [];
    let totalBytes = 0;
    let streamCreated = false;
    const firstAppendStarted = Promise.withResolvers<void>();
    const allowFirstAppend = Promise.withResolvers<void>();
    let gatedFirstPost = true;
    const formatOffset = (n: number) => String(n).padStart(20, '0');
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      const method = (init?.method ?? 'GET').toUpperCase();
      expect(url.pathname).toBe(streamPath);
      if (method === 'PUT') {
        streamCreated = true;
        return new Response(null, {
          status: 201,
          headers: { 'Stream-Next-Offset': formatOffset(totalBytes) },
        });
      }
      if (method === 'POST') {
        if (gatedFirstPost) {
          gatedFirstPost = false;
          firstAppendStarted.resolve();
          await allowFirstAppend.promise;
        }
        const body =
          init?.body instanceof Uint8Array
            ? new Uint8Array(init.body)
            : new Uint8Array(await new Response(init?.body).arrayBuffer());
        const prev = totalBytes;
        posted.push(body);
        totalBytes += body.byteLength;
        return new Response(null, {
          status: 204,
          headers: {
            'Stream-Next-Offset': formatOffset(totalBytes),
            'Stream-Prev-Offset': formatOffset(prev),
          },
        });
      }
      if (!streamCreated) return new Response(null, { status: 404 });
      return new Response(new Uint8Array(), {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Stream-Next-Offset': formatOffset(totalBytes),
          'Stream-Up-To-Date': 'true',
        },
      });
    };
    const createSync = () =>
      new RoostStreamsSyncLegacy({
        workspaceId,
        streamsBaseUrl: 'https://streams.invalid',
        webSocketEnabled: false,
        auth: () => Effect.succeed('synthetic-workspace-token'),
        isOwned: async (id) => id === sessionId,
        fetch: mockFetch,
        logger: getDefaultLogger(),
        idleUnsubscribeMs: 0,
      });
    const first = createSync();
    const resumed = createSync();
    try {
      first.enqueue(sessionId);
      await firstAppendStarted.promise;
      const closing = first.close();
      allowFirstAppend.resolve();
      await closing;
      expect(posted.length).toBeGreaterThanOrEqual(1);
      const countAfterFirst = posted.length;

      await fixture.backend.appendHistoryTurn(nativeUser('publish-on-resume-2'));
      await expect(resumed.syncSession(sessionId)).resolves.toBe(true);
      expect(posted.length).toBeGreaterThan(countAfterFirst);
    } finally {
      allowFirstAppend.resolve();
      await Promise.all([first.close(), resumed.close()]);
    }
  });

  it('summarizes successful child commands without losing diagnostics for a parent with the same tool id', async () => {
    const { doc, backend } = await nativeFixture();
    await backend.appendHistoryTurn(nativeAssistant('turn'));
    const run = (payload: object) => ({
      sessionUpdate: 'subagent_event',
      event: { version: 1, sessionId: 'root', runId: 'child', ...payload },
    });
    const start = (command: string) => ({
      sessionUpdate: 'tool_call',
      toolCallId: 'shell',
      title: command,
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command },
      _meta: { lody: { toolName: 'exec_command' } },
    });
    const updates = [
      start('pnpm test'),
      run({
        type: 'snapshot',
        snapshot: {
          state: 'running',
          parentRunId: null,
          support: { stream: ['tool'], progress: false, cancel: false, outputRead: 'none' },
        },
      }),
      run({ type: 'output', nativeTurnId: 'nested', update: start('git status') }),
      run({
        type: 'output',
        nativeTurnId: 'nested',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'shell',
          status: 'completed',
          rawOutput: { exit_code: 0, aggregated_output: 'unneeded output' },
        },
      }),
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'shell',
        status: 'failed',
        rawOutput: { exit_code: 1, aggregated_output: 'test failed' },
      },
    ];
    await handleACPUpdateMessage(
      doc,
      updates.map((update) => parseSessionNotification({ sessionId: 'root', update })),
      { backend, targetAssistantEntryId: 'turn', operationIds: updates.map((_, i) => `op-${i}`) }
    );
    const read = await backend.readTurn('turn');
    if (read.state !== 'ready') throw new Error('Missing turn');
    expect(read.turn.items).toMatchObject([
      {
        title: 'pnpm test',
        status: 'failed',
        content: [{ command: 'pnpm test' }, { output: 'test failed', exitStatus: { exitCode: 1 } }],
      },
      {
        type: 'subagent_task',
        run: {
          items: [
            {
              toolCallId: 'shell',
              title: 'git status',
              status: 'completed',
              nativeTurnId: 'nested',
            },
          ],
        },
      },
    ]);
    expect(read.turn.items).not.toHaveProperty('1.run.items.0.content');
  });

  it('finishes an unbound multi-chunk ACP flush without replaying the committed prefix during index failure', async () => {
    const { backend } = await nativeFixture();
    await backend.appendHistoryTurn(nativeUser('multi-u'));
    await backend.appendHistoryTurn({ ...nativeAssistant('multi-a'), userTurnId: 'multi-u' });
    vi.spyOn(RoostDispatchIndex.prototype, 'checkpoint').mockRejectedValue(
      new Error('No inspection index')
    );
    const contents = Array.from({ length: 61 }, (_, i) => ({
      type: 'text' as const,
      text: `${i}.`,
    }));
    const input = { contents, operationIds: contents.map((c) => c.text) };
    await backend.applyAgentBatch(input);
    await backend.applyAgentBatch(input);
    await backend.applyHistoryAction({ kind: 'finish-assistant', turnId: 'multi-a', endedAt: 708 });
    const turn = await backend.readTurn('multi-a');
    expect(turn).toMatchObject({ state: 'ready', turn: { finished: true, endedAt: 708 } });
    if (turn.state === 'ready')
      expect(
        (turn.turn.items ?? [])
          .flatMap((item) =>
            item &&
            typeof item === 'object' &&
            'type' in item &&
            item.type === 'text' &&
            'text' in item
              ? [item.text]
              : []
          )
          .join('')
      ).toBe(contents.map((c) => c.text).join(''));
  });

  it('keeps retained projections isolated and refreshes peer corrections before a local patch', async () => {
    let fixture = await nativeFixture();
    const id = fixture.doc.sessionId;
    const previous = {
      ...nativeAssistant('projection-old'),
      finished: true,
      items: [
        {
          type: 'tool_call' as const,
          toolCallId: 'retained-tool',
          status: 'completed' as const,
          rawOutput: { text: 'retained output 🙂'.repeat(128) },
        },
      ],
    };
    await fixture.backend.appendHistoryTurn(nativeUser('projection-u'));
    await fixture.backend.appendHistoryTurn(previous);
    await fixture.backend.appendHistoryTurn(nativeUser('projection-next-u'));
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('projection-active'),
      items: [{ type: 'text', text: 'start' }],
    });
    const snapshot = await fixture.backend.readHistory();
    const snapshotCopy = structuredClone(snapshot);
    const exposed = await fixture.backend.readTurn('projection-old');
    if (exposed.state !== 'ready') throw new Error('Expected retained turn');
    const tool = exposed.turn.items[0];
    if (tool?.type !== 'tool_call') throw new Error('Expected retained tool');
    tool.rawOutput = { text: 'caller mutation' };
    const append = (operationId: string, text: string) =>
      fixture.backend.applyAgentBatch({
        targetAssistantEntryId: 'projection-active',
        operationIds: [operationId],
        notifications: [
          {
            sessionId: 'synthetic-acp',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
            },
          },
        ],
      });
    await append('projection-first', '🙂');
    await append('projection-first', '🙂');
    expect(snapshot).toEqual(snapshotCopy);
    expect(await fixture.backend.readTurn('projection-old')).toEqual({
      state: 'ready',
      turn: snapshotCopy[1],
    });
    expect(await fixture.backend.readTurn('projection-active')).toMatchObject({
      turn: { items: [{ type: 'text', text: 'start🙂' }] },
    });
    const activeSnapshot = await fixture.backend.readTurn('projection-active');
    if (activeSnapshot.state !== 'ready') throw new Error('Expected active turn');
    const activeText = activeSnapshot.turn.items[0];
    if (activeText?.type !== 'text') throw new Error('Expected active text');
    activeText.text = 'caller mutation of the active path';
    expect(await fixture.backend.readTurn('projection-active')).toMatchObject({
      turn: { items: [{ type: 'text', text: 'start🙂' }] },
    });

    const peer = await nativeFixture(id);
    await peer.backend.applyHistoryAction({
      kind: 'upsert-turn',
      turn: {
        ...previous,
        items: [...previous.items, { type: 'text', text: 'peer correction 漢字' }],
      } as never,
    });
    await append('projection-second', '漢字');
    const complete = await fixture.backend.readHistory();
    expect(complete.map((entry) => entry.id)).toEqual(snapshotCopy.map((entry) => entry.id));
    expect(complete[1]).toMatchObject({
      items: [...previous.items, { type: 'text', text: 'peer correction 漢字' }],
    });
    expect(complete[3]).toMatchObject({ items: [{ type: 'text', text: 'start🙂漢字' }] });
    expect(snapshot).toEqual(snapshotCopy);
    await peer.close();
    await fixture.close();
    fixture = await nativeFixture(id);
    expect(await fixture.backend.readHistory()).toEqual(complete);
  });

  it('serves certified text appends while body rereads are unavailable and reopens the same committed content', async () => {
    let fixture = await nativeFixture();
    const id = fixture.doc.sessionId;
    const turnId = 'certified-append';
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant(turnId),
      items: [
        {
          type: 'tool_call',
          toolCallId: 'retained',
          status: 'completed',
          rawOutput: { text: '🙂'.repeat(1024) },
        },
        { type: 'text', text: 'start' },
      ],
    });
    const before = await fixture.backend.readTurn(turnId);
    const beforeCopy = structuredClone(before);
    const reread = vi
      .spyOn(NodeLodyHistory.prototype, 'readVisibleMessagesByTurnIds')
      .mockRejectedValue(new Error('Synthetic body reread unavailable'));
    try {
      for (const [i, text] of ['🙂', '漢字', '\n🚀'].entries()) {
        await fixture.backend.applyAgentBatch({
          targetAssistantEntryId: turnId,
          operationIds: [`certified-${i}`],
          contents: [{ type: 'text', text }],
        });
      }
      expect(await fixture.backend.readTurn(turnId)).toMatchObject({
        state: 'ready',
        turn: {
          items: [
            beforeCopy.state === 'ready' ? beforeCopy.turn.items[0] : {},
            { type: 'text', text: 'start🙂漢字\n🚀' },
          ],
        },
      });
      expect(before).toEqual(beforeCopy);
    } finally {
      reread.mockRestore();
    }
    await fixture.backend.applyHistoryAction({ kind: 'finish-assistant', turnId, endedAt: 42 });
    const complete = await fixture.backend.readHistory();
    await fixture.close();
    fixture = await nativeFixture(id);
    expect(await fixture.backend.readHistory()).toEqual(complete);
  });

  it('recovers atomically committed text, receipt and active goal after the Native reply is lost', async () => {
    let fixture = await nativeFixture();
    const id = fixture.doc.sessionId;
    const turnId = 'atomic-goal-a';
    await fixture.backend.appendHistoryTurn(nativeUser('atomic-goal-u'));
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant(turnId),
      acpTurnId: 'atomic-goal-boundary',
      items: [
        {
          type: 'goal',
          threadId: 'atomic-goal',
          objective: 'Preserve this goal',
          status: 'active',
        },
        { type: 'text', text: 'start' },
      ],
    });
    const input = {
      targetAssistantEntryId: turnId,
      operationIds: ['atomic-goal-append'],
      contents: [{ type: 'text' as const, text: '🙂' }],
    };
    const original = RoostNativeClient.prototype.request;
    let committed = false;
    const lost = vi
      .spyOn(RoostNativeClient.prototype, 'request')
      .mockImplementation(async function (...args) {
        const result = await original.apply(this, args);
        const command = args[0];
        if (!committed && command.method === 'writeBatch' && command.derivedIndexes) {
          const commit = result as Awaited<
            ReturnType<import('@loro-dev/roost-node').RoostNodeStream['writeBatch']>
          >;
          expect(commit.derivedIndexesApplied).toBe(true);
          const host = this.stream(command.stream);
          expect(await readGoalProjection(host, commit.through, 2)).toMatchObject({
            turnId,
            position: 1,
            goal: { threadId: 'atomic-goal', status: 'active' },
          });
          const receipts = command.indexPuts.map((put) => ({
            table: put.table,
            key: Buffer.from(put.keyHex, 'hex'),
          }));
          expect((await host.readIndex(receipts)).map((value) => value && [...value])).toEqual(
            command.indexPuts.map((put) => [...Buffer.from(put.valueHex, 'hex')])
          );
          committed = true;
          // Lose the real Native reply before the SDK adopts its checkpoint.
          throw new RoostHostError('unknownOutcome');
        }
        return result;
      });
    try {
      await expect(fixture.backend.applyAgentBatch(input)).rejects.toMatchObject({
        code: 'unknownOutcome',
      });
    } finally {
      lost.mockRestore();
    }
    expect(committed).toBe(true);
    await fixture.backend.applyAgentBatch(input);
    const complete = await fixture.backend.readHistory();
    expect(complete[1]?.items).toEqual([
      { type: 'goal', threadId: 'atomic-goal', objective: 'Preserve this goal', status: 'active' },
      { type: 'text', text: 'start🙂' },
    ]);
    expect(
      await fixture.backend.replaceEditableTail({
        expectedUserTurnId: 'atomic-goal-u',
        expectedForkTurnId: 'atomic-goal-boundary',
        replacement: nativeUser('atomic-goal-replacement') as never,
      })
    ).toMatchObject({ status: 'rejected', reason: { code: 'active_goal' } });
    await fixture.close();
    fixture = await nativeFixture(id);
    expect(await fixture.backend.readHistory()).toEqual(complete);
    await fixture.backend.applyAgentBatch(input);
    expect(await fixture.backend.readHistory()).toEqual(complete);
  });

  it('requires authoritative refresh for an uncertified commit and recovers its receipt without duplicating text', async () => {
    const fixture = await nativeFixture();
    const turnId = 'uncertified-append';
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant(turnId),
      items: [{ type: 'text', text: 'start' }],
    });
    const input = {
      targetAssistantEntryId: turnId,
      operationIds: ['uncertified-operation'],
      contents: [{ type: 'text' as const, text: '🙂' }],
    };
    const commit = RoostHistoryGeneration.prototype.commitPatches;
    const uncertified = vi
      .spyOn(RoostHistoryGeneration.prototype, 'commitPatches')
      .mockImplementationOnce(async function (...args) {
        return { ...(await commit.apply(this, args)), metadataAttached: false };
      });
    const reread = vi
      .spyOn(NodeLodyHistory.prototype, 'readVisibleMessagesByTurnIds')
      .mockRejectedValue(new Error('Synthetic authoritative refresh failure'));
    try {
      await expect(fixture.backend.applyAgentBatch(input)).rejects.toThrow(
        'Synthetic authoritative refresh failure'
      );
    } finally {
      uncertified.mockRestore();
      reread.mockRestore();
    }
    await fixture.backend.applyAgentBatch(input);
    expect(await fixture.backend.readTurn(turnId)).toMatchObject({
      state: 'ready',
      turn: { items: [{ type: 'text', text: 'start🙂' }] },
    });
  });

  it('seals an installed primary without rereading the window and preserves its signed parent for the next turn', async () => {
    let fixture = await nativeFixture();
    const id = fixture.doc.sessionId;
    const finish = NodeLodyHistory.prototype.finish;
    let restoreWindow: (() => void) | undefined;
    const seal = vi
      .spyOn(NodeLodyHistory.prototype, 'finish')
      .mockImplementationOnce(async function (...args) {
        await finish.apply(this, args);
        const blocked = vi
          .spyOn(NodeLodyHistory.prototype, 'readActiveBranchPage')
          .mockRejectedValue(new Error('Synthetic window reread unavailable'));
        restoreWindow = () => blocked.mockRestore();
      });
    try {
      await fixture.backend.appendHistoryTurn({
        ...nativeAssistant('single-seal'),
        finished: true,
        items: [{ type: 'text', text: 'sealed 🙂' }],
      });
    } finally {
      restoreWindow?.();
      seal.mockRestore();
    }
    await fixture.backend.appendHistoryTurn(nativeUser('after-single-seal'));
    const complete = await fixture.backend.readHistory();
    expect(complete.map((entry) => entry.id)).toEqual(['single-seal', 'after-single-seal']);
    expect(complete[0]).toMatchObject({
      finished: true,
      items: [{ type: 'text', text: 'sealed 🙂' }],
    });
    await fixture.close();
    fixture = await nativeFixture(id);
    expect(await fixture.backend.readHistory()).toEqual(complete);
  });

  it('reloads foreign branch work that arrives while sealing an installed primary', async () => {
    const fixture = await nativeFixture();
    const peer = await nativeFixture(fixture.doc.sessionId);
    const accept = NodeLodyHistory.prototype.accept;
    const seal = vi
      .spyOn(NodeLodyHistory.prototype, 'accept')
      .mockImplementationOnce(async function (...args) {
        const result = await accept.apply(this, args);
        await peer.backend.appendHistoryTurn(nativeUser('foreign-after-seal'));
        return result;
      });
    try {
      await fixture.backend.appendHistoryTurn({
        ...nativeAssistant('local-seal'),
        finished: true,
        items: [{ type: 'text', text: 'local content' }],
      });
      expect((await fixture.backend.readHistory()).map((entry) => entry.id)).toEqual([
        'local-seal',
        'foreign-after-seal',
      ]);
      await fixture.backend.appendHistoryTurn(nativeAssistant('local-after-foreign'));
      expect((await fixture.backend.readHistory()).map((entry) => entry.id)).toEqual([
        'local-seal',
        'foreign-after-seal',
        'local-after-foreign',
      ]);
    } finally {
      seal.mockRestore();
      await peer.close();
    }
  });

  it('transmits native streaming edits without resending an unchanged large tool result', async () => {
    const fixture = await coldHistoryHandlerFixture(1);
    const id = [...fixture.docs.keys()][0]!;
    try {
      await fixture.ready(id);
      const tool = {
        type: 'tool_call' as const,
        toolCallId: 'synthetic-large-tool',
        status: 'completed' as const,
        rawOutput: { text: 'unchanged tool result '.repeat(16384) },
      };
      const turn = {
        ...nativeAssistant('rpc-stream'),
        items: [tool, { type: 'text' as const, text: 'a🙂bc🚀d' }],
      };
      expect(
        await fixture.rpc.writeSessionHistoryForRpc(id, 'append', { entry: turn })
      ).toMatchObject({ success: true });
      const page = await fixture.rpc.readSessionHistoryForRpc(id, {
        kind: 'readLatestPage',
        limit: 40,
        withCheckpoint: true,
      });
      let checkpoint = (page.result as { checkpoint: string }).checkpoint;
      let reconstructed = page.pageTurns![0]!;
      let patchBytes = 0;
      let completeBytes = 0;
      for (let step = 0; step < 32; step++) {
        const items = [tool, { type: 'text' as const, text: `a🙂XYZ🚀d${'尾'.repeat(step + 1)}` }];
        expect(
          await fixture.rpc.writeSessionHistoryForRpc(id, 'apply_action', {
            action: { kind: 'assistant-items', turnId: turn.id, mode: 'replace', items },
          })
        ).toMatchObject({ success: true });
        const query = { checkpoint, includeBodiesFrom: 0 };
        const legacy = await fixture.rpc.readSessionHistoryForRpc(id, {
          kind: 'readChanges',
          ...query,
        });
        const response = await fixture.rpc.readSessionHistoryForRpc(id, {
          kind: 'readChanges',
          ...query,
          withPatches: true,
        });
        expect(response.success).toBe(true);
        const changes = SessionHistoryChangesSchema.parse(response.result);
        if (changes.state !== 'ready' || !changes.patches)
          throw new Error('Expected native patches');
        expect(changes.patches.baseCheckpoint).toBe(checkpoint);
        expect(changes.patches.turns.map((row) => row.turnId)).toEqual([turn.id]);
        expect(changes.bodies).toEqual({ changed: [], suffix: [] });
        reconstructed = applySessionHistoryPatches(
          reconstructed,
          changes.patches.turns[0]!.operations
        );
        const complete = SessionHistoryChangesSchema.parse(legacy.result);
        if (complete.state !== 'ready') throw new Error('Expected legacy complete response');
        expect(complete.patches).toBeUndefined();
        expect(complete.bodies?.changed).toEqual([reconstructed]);
        expect(reconstructed.items).toEqual(items);
        checkpoint = changes.checkpoint;
        patchBytes += Buffer.byteLength(JSON.stringify(response));
        completeBytes += Buffer.byteLength(JSON.stringify(legacy));
      }
      expect(patchBytes).toBeLessThan(32 * 4096);
      expect(patchBytes).toBeLessThan(completeBytes / 50);
      expect(
        await fixture.rpc.writeSessionHistoryForRpc(id, 'apply_action', {
          action: { kind: 'finish-assistant', turnId: turn.id, endedAt: 42 },
        })
      ).toMatchObject({ success: true });
      const sealed = SessionHistoryChangesSchema.parse(
        (
          await fixture.rpc.readSessionHistoryForRpc(id, {
            kind: 'readChanges',
            checkpoint,
            includeBodiesFrom: 0,
            withPatches: true,
          })
        ).result
      );
      expect(sealed).toMatchObject({
        state: 'ready',
        bodies: { changed: [{ finished: true, endedAt: 42 }] },
      });
      if (sealed.state !== 'ready') throw new Error('Expected sealed fallback');
      expect(sealed.patches).toBeUndefined();
      expect(
        await fixture.rpc.writeSessionHistoryForRpc(id, 'apply_action', {
          action: {
            kind: 'assistant-items',
            turnId: turn.id,
            mode: 'replace',
            items: [tool, { type: 'text', text: 'late state correction' }],
          },
        })
      ).toMatchObject({ success: true });
      const state = SessionHistoryChangesSchema.parse(
        (
          await fixture.rpc.readSessionHistoryForRpc(id, {
            kind: 'readChanges',
            checkpoint: sealed.checkpoint,
            includeBodiesFrom: 0,
            withPatches: true,
          })
        ).result
      );
      expect(state).toMatchObject({
        state: 'ready',
        bodies: { changed: [{ items: [tool, { type: 'text', text: 'late state correction' }] }] },
      });
      if (state.state !== 'ready') throw new Error('Expected state fallback');
      expect(state.patches).toBeUndefined();
      expect(
        (
          await fixture.rpc.readSessionHistoryForRpc(id, {
            kind: 'readChanges',
            checkpoint: 'unrecognized-checkpoint',
            withPatches: true,
          })
        ).result
      ).toMatchObject({ state: 'reset' });
    } finally {
      await fixture.close();
    }
  });

  it('recovers coalesced patches after reopen and projects derived fields through complete reads', async () => {
    let fixture = await nativeFixture();
    const initial = {
      ...nativeAssistant('reopened-patches'),
      items: [
        { type: 'text' as const, text: 'a🙂bc🚀d' },
        { type: 'text' as const, text: 'remove' },
      ],
    };
    await fixture.backend.appendHistoryTurn(initial);
    const checkpoint = await fixture.backend.history.getCheckpoint!();
    for (const items of [
      [{ type: 'text' as const, text: 'a🙂XYZ🚀d' }],
      [
        { type: 'text' as const, text: 'a🙂XYZ🚀d尾' },
        { type: 'text' as const, text: 'added' },
      ],
    ])
      await fixture.backend.applyHistoryAction({
        kind: 'assistant-items',
        turnId: initial.id,
        mode: 'replace',
        items,
      });
    const sessionId = fixture.doc.sessionId;
    await fixture.close();
    fixture = await nativeFixture(sessionId);
    const changes = await fixture.backend.history.readChanges!(checkpoint, { withPatches: true });
    if (changes.state !== 'ready' || !changes.patches)
      throw new Error('Expected reopened native patches');
    const expected = applySessionHistoryPatches(initial, changes.patches.turns[0]!.operations);
    expect(await fixture.backend.readTurn(initial.id)).toEqual({ state: 'ready', turn: expected });
    await fixture.backend.applyHistoryAction({
      kind: 'assistant-file-diff',
      turnId: initial.id,
      change: { kind: 'clear' },
    });
    const derived = await fixture.backend.history.readChanges!(changes.checkpoint, {
      withPatches: true,
    });
    expect(derived).toMatchObject({ state: 'ready', ids: [initial.id] });
    if (derived.state !== 'ready') throw new Error('Expected derived-field changes');
    expect(derived.patches).toBeUndefined();
    expect(await fixture.backend.readTurn(initial.id)).toMatchObject({
      state: 'ready',
      turn: { fileDiff: [] },
    });
  });

  it('preserves Unicode scalar edits and list changes through sealing and state correction', async () => {
    const fixture = await nativeFixture();
    const turn = {
      ...nativeAssistant('delta-unicode'),
      items: [
        { type: 'text' as const, text: 'a🙂bc🚀d' },
        { type: 'text' as const, text: 'unchanged' },
        { type: 'text' as const, text: 'removed' },
      ],
    };
    await fixture.backend.appendHistoryTurn(turn);
    let items = [{ type: 'text' as const, text: 'a🙂XYZ🚀d' }, turn.items[1]!];
    await fixture.backend.applyHistoryAction({
      kind: 'assistant-items',
      turnId: turn.id,
      mode: 'replace',
      items,
    });
    expect(await fixture.backend.readTurn(turn.id)).toMatchObject({
      state: 'ready',
      turn: { items },
    });
    items = [...items, { type: 'text' as const, text: 'added' }];
    await fixture.backend.applyHistoryAction({
      kind: 'assistant-items',
      turnId: turn.id,
      mode: 'replace',
      items,
    });
    await fixture.backend.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: turn.id,
      endedAt: 42,
    });
    expect(await fixture.backend.readTurn(turn.id)).toMatchObject({
      state: 'ready',
      turn: { items, finished: true, endedAt: 42 },
    });
    // A sealed primary's first correction still uses its SDK state contract;
    // subsequent state edits can use the same atomic delta path.
    for (const text of ['state 🙂 text', 'state 😀 text']) {
      items = [{ type: 'text' as const, text }, turn.items[1]!];
      await fixture.backend.applyHistoryAction({
        kind: 'assistant-items',
        turnId: turn.id,
        mode: 'replace',
        items,
      });
      expect(await fixture.backend.readTurn(turn.id)).toMatchObject({
        state: 'ready',
        turn: { items, finished: true },
      });
    }
    await fixture.backend.flushLocalWrites();
    const id = fixture.doc.sessionId;
    await fixture.close();
    const reopened = await nativeFixture(id);
    expect(await reopened.backend.readTurn(turn.id)).toMatchObject({
      state: 'ready',
      turn: { items, finished: true, endedAt: 42 },
    });
  });

  it('reads legacy whole-message states across reopen and converts only the next mutation', async () => {
    let fixture = await nativeFixture();
    const turn = {
      ...nativeAssistant('legacy-state'),
      finished: true,
      items: [{ type: 'text' as const, text: 'sealed body' }],
    };
    await fixture.backend.appendHistoryTurn(turn);
    const legacy = { ...turn, items: [{ type: 'text' as const, text: 'legacy correction' }] };
    const acceptState = NodeLodyHistory.prototype.acceptState;
    const previous = vi
      .spyOn(NodeLodyHistory.prototype, 'acceptState')
      .mockImplementationOnce(async function (input, options) {
        return acceptState.call(this, { ...input, content: encodeRoostContent(legacy) }, options);
      });
    try {
      await fixture.backend.applyHistoryAction({
        kind: 'assistant-items',
        turnId: turn.id,
        mode: 'replace',
        items: legacy.items,
      });
    } finally {
      previous.mockRestore();
    }
    const sessionId = fixture.doc.sessionId;
    await fixture.close();
    fixture = await nativeFixture(sessionId);
    expect(await fixture.backend.readTurn(turn.id)).toMatchObject({ state: 'ready', turn: legacy });
    const items = [{ type: 'text' as const, text: 'next correction 🙂' }];
    await fixture.backend.applyHistoryAction({
      kind: 'assistant-items',
      turnId: turn.id,
      mode: 'replace',
      items,
    });
    await fixture.close();
    fixture = await nativeFixture(sessionId);
    expect(await fixture.backend.readTurn(turn.id)).toMatchObject({
      state: 'ready',
      turn: { ...legacy, items },
    });
  });

  it('keeps post-seal state updates bounded and recovers a lost first-state reply', async () => {
    const fixture = await nativeFixture();
    const untouched = 'sealed synthetic tool body '.repeat(16384);
    const tool = {
      type: 'tool_call' as const,
      toolCallId: 'large-tool',
      status: 'completed' as const,
      title: 'Synthetic tool',
      rawOutput: { text: untouched },
    };
    const turn = {
      ...nativeAssistant('sealed-state-budget'),
      items: [tool, { type: 'text' as const, text: 'base🙂' }],
    };
    let primaryId: Uint8Array | undefined;
    const accept = NodeLodyHistory.prototype.accept;
    const capture = vi
      .spyOn(NodeLodyHistory.prototype, 'accept')
      .mockImplementation(async function (...args) {
        const result = await accept.apply(this, args);
        if (args[0].businessId === turn.id) primaryId = result.turnId.slice();
        return result;
      });
    try {
      await fixture.backend.appendHistoryTurn(turn);
    } finally {
      capture.mockRestore();
    }
    if (!primaryId) throw new Error('Expected primary');
    await fixture.backend.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: turn.id,
      endedAt: 42,
    });
    const updates = async () => {
      const dbPath = join(nativeDirectory, 'history.db');
      const { ownerId: owner } = await loadRoostOwnerLegacy(dbPath);
      const reader = new RoostNativeClient({
        dbPath,
        owner,
        allowedOwners: [owner],
        maxQueuedRequests: 32,
        maxQueuedBytes: 8 * 1024 * 1024,
      });
      try {
        await reader.ready;
        const stream = reader.stream(`lody-session:${fixture.doc.sessionId}`);
        const headers = await stream.latestTurnHeaders(256n);
        expect(headers.length).toBeLessThan(256);
        const rows: { key: Buffer; value: Buffer }[] = [];
        for (const header of headers) {
          expect(header.nextSeq).toBeLessThan(4096n);
          for (let seq = 0n; seq < header.nextSeq; seq++) {
            const value = Buffer.from(await stream.exportUpdates(header.turnId, seq, 1n));
            expect(decodeBatch(value)).toHaveLength(1);
            const key = Buffer.alloc(24);
            key.set(header.turnId);
            key.writeBigUInt64BE(seq, 16);
            rows.push({ key, value });
          }
        }
        return rows;
      } finally {
        await reader.close();
      }
    };
    const before = new Map((await updates()).map((row) => [row.key.toString('hex'), row.value]));
    expect(before.size).toBeGreaterThan(0);
    let items = turn.items;
    const acceptState = NodeLodyHistory.prototype.acceptState;
    const lost = vi
      .spyOn(NodeLodyHistory.prototype, 'acceptState')
      .mockImplementationOnce(async function (...args) {
        await acceptState.apply(this, args);
        throw new Error('Lost first-state reply');
      });
    items = [tool, { type: 'text', text: 'base🙂🚀' }];
    try {
      await expect(
        fixture.backend.applyHistoryAction({
          kind: 'assistant-items',
          turnId: turn.id,
          mode: 'replace',
          items,
        })
      ).rejects.toThrow('Lost first-state reply');
    } finally {
      lost.mockRestore();
    }
    expect(await fixture.backend.readTurn(turn.id)).toMatchObject({
      state: 'ready',
      turn: { items },
    });
    for (let step = 1; step < 32; step++) {
      items = [tool, { type: 'text', text: `base🙂${'🚀'.repeat(step + 1)}` }];
      await fixture.backend.applyHistoryAction({
        kind: 'assistant-items',
        turnId: turn.id,
        mode: 'replace',
        items,
      });
    }
    await fixture.backend.flushLocalWrites();
    const after = await updates();
    for (const row of after) {
      const old = before.get(row.key.toString('hex'));
      if (old) expect(row.value.equals(old)).toBe(true);
    }
    expect(after.filter((row) => before.has(row.key.toString('hex'))).length).toBe(before.size);
    const added = after.filter((row) => !before.has(row.key.toString('hex')));
    expect(added.length).toBeGreaterThan(0);
    expect(added.reduce((sum, row) => sum + row.value.length, 0)).toBeLessThan(128 * 1024);
    for (const row of added) {
      expect(row.key.subarray(0, 16).equals(Buffer.from(primaryId))).toBe(false);
      expect(row.value.length).toBeLessThan(16 * 1024);
    }
    const sessionId = fixture.doc.sessionId;
    await fixture.close();
    const reopened = await nativeFixture(sessionId);
    expect(await reopened.backend.readTurn(turn.id)).toMatchObject({
      state: 'ready',
      turn: { items, finished: true, endedAt: 42 },
    });
    expect((await reopened.backend.readHistory()).length).toBe(1);
  });

  it('observes owner checkpoints without holding the writer and closes waits on cancellation', async () => {
    const fixture = await nativeFixture();
    const history = fixture.backend.history;
    if (!history.getCheckpoint || !history.waitForChanges)
      throw new Error('Expected checkpoint watch');
    const checkpoint = await history.getCheckpoint();
    const original = history.getCheckpoint;
    let armed = Promise.withResolvers<void>();
    vi.spyOn(history, 'getCheckpoint').mockImplementation(async () => {
      const value = await original();
      armed.resolve();
      return value;
    });
    const scope = new AbortController();
    const observed = history.waitForChanges(checkpoint, scope.signal);
    await armed.promise;
    await fixture.backend.appendHistoryTurn(nativeUser('watched-owner-write'));
    await observed;
    const next = await original();
    expect(next).not.toBe(checkpoint);
    // The durable checkpoint covers a write between the initial read and watch admission.
    await history.waitForChanges(checkpoint, scope.signal);
    expect(await history.readTurn('watched-owner-write')).toMatchObject({ state: 'ready' });
    armed = Promise.withResolvers<void>();
    const abort = new AbortController();
    const cancelled = history.waitForChanges(next, abort.signal).catch((error) => error);
    await armed.promise;
    abort.abort();
    expect(await cancelled).toBeInstanceOf(Error);
    // An aborted viewer does not retire the shared writer or checkpoint reader.
    await fixture.backend.appendHistoryTurn(nativeUser('after-observer-abort'));
    expect(await history.readTurn('after-observer-abort')).toMatchObject({ state: 'ready' });
    const atClose = await original();
    armed = Promise.withResolvers<void>();
    const closing = history.waitForChanges(atClose, scope.signal).catch((error) => error);
    await armed.promise;
    await fixture.close();
    expect(await closing).toBeInstanceOf(Error);
  });

  it('recovers missed logical edits and appends from an owner-issued checkpoint', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('catchup-user'));
    await fixture.backend.appendHistoryTurn(nativeAssistant('catchup-assistant'));
    const history = fixture.backend.history;
    if (!history.getCheckpoint || !history.readChanges)
      throw new Error('Expected incremental owner');
    const checkpoint = await history.getCheckpoint();
    await fixture.backend.applyHistoryAction({
      kind: 'user-status',
      turnId: 'catchup-user',
      status: 'seen',
    });
    await fixture.backend.appendHistoryTurn(nativeUser('catchup-next'));
    await fixture.backend.flushLocalWrites();
    const changes = await history.readChanges(checkpoint);
    expect(changes).toMatchObject({ state: 'ready', from: 2 });
    if (changes.state !== 'ready') throw new Error('Expected complete recovery');
    expect(changes.ids).toContain('catchup-user');
    expect(await history.readTurn('catchup-user')).toMatchObject({
      state: 'ready',
      turn: { status: 'seen' },
    });
    expect(await history.readAt(2)).toMatchObject({ state: 'ready', turn: { id: 'catchup-next' } });
    expect(await history.readChanges(changes.checkpoint)).toMatchObject({
      state: 'ready',
      ids: [],
    });
    expect(await history.readChanges('synthetic-foreign-checkpoint')).toMatchObject({
      state: 'reset',
    });
  });

  it('publishes logical corrections to observers and keeps streaming reads bounded', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('observed-u'));
    await fixture.backend.appendHistoryTurn(nativeAssistant('observed-a'));
    const changes: unknown[] = [];
    const observation = fixture.backend.history.observe((change) => changes.push(change));
    await observation.initial;
    const full = vi
      .spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries')
      .mockRejectedValue(new Error('Full hydration is forbidden'));
    const page = vi
      .spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaryPage')
      .mockRejectedValue(new Error('Streaming branch reload is forbidden'));
    await fixture.backend.applyHistoryAction({
      kind: 'user-status',
      turnId: 'observed-u',
      status: 'seen',
    });
    await fixture.backend.applyAgentBatch({
      targetAssistantEntryId: 'observed-a',
      contents: [{ type: 'text', text: 'bounded output' }],
      operationIds: ['bounded-output'],
    });
    expect(await fixture.backend.readTurn('observed-a')).toMatchObject({
      state: 'ready',
      turn: { items: [{ text: 'bounded output' }] },
    });
    expect(changes).toEqual(
      expect.arrayContaining([
        { kind: 'changed', ids: ['observed-u'] },
        { kind: 'changed', ids: ['observed-a'] },
      ])
    );
    observation.unsubscribe();
    const observed = [...changes];
    await fixture.backend.applyHistoryAction({
      kind: 'user-status',
      turnId: 'observed-u',
      status: 'processing',
    });
    expect(changes).toEqual(observed);
    full.mockRestore();
    page.mockRestore();
  });

  it('allows concurrent readers to follow an atomic generation and fences the old writer', async () => {
    const seed = new Uint8Array(32).fill(39);
    const owner = Identity.fromLegacySeed(seed).owner();
    const client = new RoostNativeClient({
      dbPath: join(nativeDirectory, 'generation.db'),
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: [owner],
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    try {
      await client.ready;
      const writer = new RoostHistoryGeneration(client, owner, 'generation-race');
      const reader = new RoostHistoryGeneration(client, owner, 'generation-race');
      const old = reader.history;
      await writer.replace([nativeUser('generation-u')], 'generation-replace');
      await Promise.all([reader.resolve(), reader.resolve(), reader.resolve()]);
      expect(
        (await reader.history.readVisiblePrimaries()).map((row) => row.primary.businessId)
      ).toEqual(['generation-u']);
      const oldCursor = await old.observedEventCursor();
      await expect(writer.replace([], 'stale-generation', oldCursor)).rejects.toMatchObject({
        code: 'stale',
      });
      const cursor = await reader.history.observedEventCursor();
      await reader.history.accept({
        kind: 'message',
        businessId: 'generation-race-newer',
        segmentId: 'primary',
        parents: [],
        content: encodeRoostContent(nativeUser('generation-race-newer')),
      });
      await expect(reader.replace([], 'stale-generation', cursor)).rejects.toMatchObject({
        code: 'stale',
      });
      expect(
        (await reader.history.readVisiblePrimaries()).map((row) => row.primary.businessId)
      ).toEqual(['generation-u', 'generation-race-newer']);
    } finally {
      await client.close();
    }
  });

  it('copies opaque stored values into an empty target without validating them as newly authored items', async () => {
    const id = `opaque-${nextOrdinal()}` as SessionId;
    const { ownerId: owner } = await loadRoostOwnerLegacy(join(nativeDirectory, 'history.db'));
    const client = new RoostNativeClient({
      dbPath: join(nativeDirectory, 'history.db'),
      owner,
      allowedOwners: [owner],
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    const opaque = {
      ...nativeUser('opaque-u'),
      extension: { version: 2 },
      items: [{ type: 'future_item', opaque: ['unchanged'] }],
    };
    try {
      await client.ready;
      await new RoostHistoryGeneration(client, owner, id).replace([opaque as never], 'stored-seed');
    } finally {
      await client.close();
    }
    const source = await nativeFixture(id);
    const target = await nativeFixture();
    const snapshot = await source.backend.captureForkSnapshot();
    await source.close();
    await target.backend.importForkHistory(snapshot, snapshot.history);
    expect(await target.backend.readHistory()).toEqual([opaque]);
    await target.backend.applyHistoryAction({
      kind: 'user-status',
      turnId: 'opaque-u',
      status: 'seen',
    });
    expect(await target.backend.readHistory()).toMatchObject([
      { extension: opaque.extension, items: opaque.items, status: 'seen' },
    ]);

    const syncedTarget = await nativeFixture();
    const { acquireRoostStreamsSyncOwner } = await import('../src/session/roost-node-session');
    const lease = await acquireRoostStreamsSyncOwner();
    try {
      const rootStream = lease.client.stream(`lody-session:${syncedTarget.doc.sessionId}`);
      await rootStream.compareAndWriteIndex(
        [
          {
            table: 'lody_streams_explicit_cursor_v1',
            key: new Uint8Array([1, 2, 3, 4]),
            value: null,
          },
        ],
        [
          {
            table: 'lody_streams_explicit_cursor_v1',
            key: new Uint8Array([1, 2, 3, 4]),
            value: new TextEncoder().encode(JSON.stringify({ nextOffset: '-1' })),
          },
        ]
      );
      await syncedTarget.backend.importForkHistory(snapshot, snapshot.history);
      expect(await syncedTarget.backend.readHistory()).toEqual([opaque]);
      const gen = new RoostHistoryGeneration(lease.client, lease.owner, syncedTarget.doc.sessionId);
      await gen.resolve();
      expect(gen.streamId).toBe(`lody-session:${syncedTarget.doc.sessionId}`);
    } finally {
      await lease.release();
      await syncedTarget.close();
    }
  });

  it.each([1, 3])(
    'never replays an applied append after %i publication CAS failures',
    async (failures) => {
      const fixture = await nativeFixture();
      await fixture.backend.appendHistoryTurn({
        ...nativeAssistant('publish-once'),
        finished: true,
        items: [{ type: 'text', text: 'base' }],
      });
      const publish = RoostHistoryHead.prototype.publish;
      let remaining = failures;
      const spy = vi.spyOn(RoostHistoryHead.prototype, 'publish').mockImplementation(function (
        ...args
      ) {
        if (remaining-- > 0)
          return Promise.reject(
            Object.assign(new Error('Synthetic publication race'), { code: 'stale' })
          );
        return publish.apply(this, args);
      });
      try {
        const append = fixture.backend.applyHistoryAction({
          kind: 'assistant-items',
          turnId: 'publish-once',
          mode: 'append',
          items: [{ type: 'text', text: 'once' }],
        });
        if (failures === 1) await append;
        else await expect(append).rejects.toMatchObject({ code: 'publication_stale' });
      } finally {
        spy.mockRestore();
      }
      const read = await fixture.backend.readTurn('publish-once');
      if (read.state !== 'ready') throw new Error('Committed body unavailable');
      expect(
        read.turn.items
          .filter((item) => item.type === 'text')
          .map((item) => item.text)
          .join('')
      ).toBe('baseonce');
      expect(await fixture.backend.history.getPublication!()).toMatchObject({ historyCount: 1 });
    }
  );

  it('invalidates an older loaded page after another owner changes it without reading that page again', async () => {
    const id = `outside-window-${nextOrdinal()}`;
    const root = `lody-session:${id}`;
    const hint = Promise.withResolvers<void>();
    let after: bigint | undefined;
    let native!: RoostNativeClient;
    let tapped = false;
    const onChanges = RoostNativeClient.prototype.onChanges;
    const tap = vi
      .spyOn(RoostNativeClient.prototype, 'onChanges')
      .mockImplementation(function (stream, listener, options) {
        if (stream !== root || tapped) return onChanges.call(this, stream, listener, options);
        tapped = true;
        native = this;
        return onChanges.call(
          this,
          stream,
          (cursor, indexChange) => {
            listener(cursor, indexChange);
            if (after !== undefined && cursor !== null && cursor > after) hint.resolve();
          },
          options
        );
      });
    const source = await nativeFixture(id);
    tap.mockRestore();
    for (let i = 0; i < 45; i++) await source.backend.appendHistoryTurn(nativeUser(`outside-${i}`));
    await source.backend.history.readRange(0, 1);
    const changes: { kind: string; from?: number; ids?: readonly string[] }[] = [];
    const observation = source.backend.history.observe((change) => changes.push(change));
    await observation.initial;
    const events = await native.stream(root).eventsAfter(0n, 1000n);
    after = events.at(-1)?.cursor ?? 0n;
    const peer = await nativeFixture(id);
    try {
      await peer.backend.applyHistoryAction({
        kind: 'user-status',
        turnId: 'outside-0',
        status: 'seen',
      });
      await hint.promise;
      await source.backend.flushLocalWrites();
      expect(
        changes.some((change) =>
          change.kind === 'changed' ? change.ids?.includes('outside-0') : change.from === 0
        )
      ).toBe(true);
      expect(await source.backend.readTurn('outside-0')).toMatchObject({
        state: 'ready',
        turn: { status: 'seen' },
      });
    } finally {
      observation.unsubscribe();
      await peer.close();
      await source.close();
    }
  });

  it('does not replay an ordinary command after a committed content reply is superseded', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('commit-once'),
      items: [{ type: 'text', text: 'base' }],
    });
    const commit = RoostHistoryGeneration.prototype.commitPatches;
    const spy = vi
      .spyOn(RoostHistoryGeneration.prototype, 'commitPatches')
      .mockImplementationOnce(async function (...args) {
        await commit.apply(this, args);
        throw Object.assign(new Error('Synthetic projection supersession'), { code: 'stale' });
      });
    try {
      await expect(
        fixture.backend.applyHistoryAction({
          kind: 'assistant-items',
          turnId: 'commit-once',
          mode: 'append',
          items: [{ type: 'text', text: 'once' }],
        })
      ).rejects.toMatchObject({ code: 'write_stale' });
    } finally {
      spy.mockRestore();
    }
    const read = await fixture.backend.readTurn('commit-once');
    if (read.state !== 'ready') throw new Error('Committed body unavailable');
    expect(
      read.turn.items
        .filter((item) => item.type === 'text')
        .map((item) => item.text)
        .join('')
    ).toBe('baseonce');
  });

  it('republishes a committed history correction after its Native head write fails', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('cursor-u'));
    await fixture.backend.appendHistoryTurn(nativeAssistant('cursor-a'));
    const before = await fixture.backend.history.getPublication!();
    const spy = vi
      .spyOn(RoostHistoryHead.prototype, 'publish')
      .mockRejectedValueOnce(new Error('Injected head failure'));
    await expect(
      fixture.backend.applyHistoryAction({
        kind: 'user-status',
        turnId: 'cursor-u',
        status: 'seen',
      })
    ).rejects.toThrow('Injected head failure');
    spy.mockRestore();
    await fixture.backend.applyHistoryAction({
      kind: 'user-status',
      turnId: 'cursor-u',
      status: 'seen',
    });
    expect(await fixture.backend.readTurn('cursor-u')).toMatchObject({
      state: 'ready',
      turn: { status: 'seen' },
    });
    expect((await fixture.backend.history.getPublication!()).historyRevision).toBeGreaterThan(
      before.historyRevision
    );
  });

  it('atomically supersedes the editable tail, rejects rollback, and allows reusing removed identities', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('editable-u'));
    const result = await fixture.backend.replaceEditableTail({
      expectedUserTurnId: 'editable-u',
      expectedForkTurnId: undefined,
      replacement: nativeUser('replacement-u') as never,
    });
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') throw new Error('Expected editable tail');
    await fixture.backend.appendHistoryTurn(nativeAssistant('later-a'));
    // Roost 0.4.0 supersession is append-only; rollback is explicitly unsupported.
    await expect(result.rollback()).rejects.toThrow('rollback_unsupported');
    expect((await fixture.backend.readHistory()).map((entry) => entry.id)).toEqual([
      'replacement-u',
      'later-a',
    ]);
    const reused = await nativeFixture();
    await reused.backend.appendHistoryTurn(nativeUser('reused-u'));
    await reused.backend.appendHistoryTurn(nativeAssistant('reused-a'));
    const replaced = await reused.backend.replaceEditableTail({
      expectedUserTurnId: 'reused-u',
      expectedForkTurnId: undefined,
      replacement: nativeUser('reused-replacement') as never,
    });
    expect(replaced.status).toBe('accepted');
    await reused.backend.appendHistoryTurn({
      ...nativeAssistant('reused-a'),
      items: [{ type: 'text', text: 'new use of removed identity' }],
    });
    expect((await reused.backend.readHistory()).map((entry) => entry.id)).toEqual([
      'reused-replacement',
      'reused-a',
    ]);
    expect(await reused.backend.readTurn('reused-a')).toMatchObject({
      state: 'ready',
      turn: { items: [{ text: 'new use of removed identity' }] },
    });
  });

  it('rejects an edit for an older active goal and rebuilds an invalid derived cache', async () => {
    const fixture = await nativeFixture();
    await fixture.backend.appendHistoryTurn(nativeUser('goal-first-u'));
    await fixture.backend.appendHistoryTurn({
      ...nativeAssistant('goal-first-a'),
      finished: true,
      acpTurnId: 'goal-boundary',
      items: [{ type: 'goal', threadId: 'old-goal', objective: 'Keep working', status: 'active' }],
    });
    await fixture.backend.appendHistoryTurn(nativeUser('goal-tail-u'));
    for (let index = 0; index < 43; index += 1)
      await fixture.backend.appendHistoryTurn({
        ...nativeAssistant(`goal-tail-${index}`),
        finished: true,
      });
    const input = {
      expectedUserTurnId: 'goal-tail-u',
      expectedForkTurnId: 'goal-boundary',
      replacement: nativeUser('goal-replacement') as never,
    };
    const before = await fixture.backend.readHistory();
    const full = vi
      .spyOn(NodeLodyHistory.prototype, 'readVisiblePrimaries')
      .mockRejectedValue(new Error('Cached guard must not scan'));
    try {
      expect(await fixture.backend.replaceEditableTail(input)).toEqual({
        status: 'rejected',
        reason: { code: 'active_goal' },
      });
    } finally {
      full.mockRestore();
    }
    const { ownerId: owner } = await loadRoostOwnerLegacy(join(nativeDirectory, 'history.db'));
    const client = new RoostNativeClient({
      dbPath: join(nativeDirectory, 'history.db'),
      owner,
      allowedOwners: [owner],
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    try {
      await client.ready;
      await client.stream(`lody-session:${fixture.doc.sessionId}`).writeBatch([], {
        indexPuts: [
          {
            table: 'lody_goal_projection_v1',
            key: new Uint8Array(),
            value: new TextEncoder().encode('{invalid'),
          },
        ],
      });
      expect(await fixture.backend.replaceEditableTail(input)).toEqual({
        status: 'rejected',
        reason: { code: 'active_goal' },
      });
      expect(await fixture.backend.readHistory()).toEqual(before);
    } finally {
      await client.close();
    }
  });

  it('marks a browser-sealed foreign pending user turn seen on initialize and retries concurrent init sync writes without staleRead', async () => {
    const workspaceId = 'ws-init-race-and-seal' as WorkspaceId;
    const sessionId = `native-init-race-${nextOrdinal()}` as SessionId;
    const canonicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const foreignSeed = new Uint8Array(32).fill(77);
    const foreignOwner = Identity.fromLegacySeed(foreignSeed).owner();
    const { ownerId: localOwner } = await loadRoostOwnerLegacy(join(nativeDirectory, 'history.db'));

    const foreignClient = new RoostNativeClient({
      dbPath: join(nativeDirectory, `foreign-${sessionId}.db`),
      owner: Identity.fromLegacySeed(foreignSeed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    const importerClient = new RoostNativeClient({
      dbPath: join(nativeDirectory, 'history.db'),
      owner: localOwner,
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    await Promise.all([foreignClient.ready, importerClient.ready]);

    try {
      const foreignStream = foreignClient.stream(canonicalStreamId);
      const foreignHistory = new NodeLodyHistory(foreignStream, foreignOwner);
      const pendingTurn = nativeUser('foreign-user-turn-1');
      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: pendingTurn.id,
          segmentId: 'primary',
          parents: [],
          content: encodeRoostContent(pendingTurn),
        },
        { seal: true }
      );
      const remoteId = new Uint8Array(16).fill(5);
      const batch = await foreignStream.pullPendingBatch({ remoteId }, { partial: false });
      expect(batch?.items.length).toBeGreaterThanOrEqual(2);

      // Empty-stream warming runs outside initialization. Hold its first
      // snapshot explicitly while a second writer imports the foreign turn.
      const warming = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const rebuild = RoostDispatchIndex.prototype.rebuild;
      const rebuildSpy = vi
        .spyOn(RoostDispatchIndex.prototype, 'rebuild')
        .mockImplementationOnce(async function (this: RoostDispatchIndex, ...args) {
          warming.resolve();
          await resume.promise;
          return rebuild.apply(this, args);
        });
      let fixture: Awaited<ReturnType<typeof nativeFixture>> | undefined;
      try {
        fixture = await nativeFixture(sessionId, false, undefined, undefined, workspaceId);
        await warming.promise;
        const importer = importerClient.stream(canonicalStreamId);
        const imported = await importer.importRemoteBatch(
          { remoteId },
          { items: batch!.items, partial: false }
        );
        expect(imported.report.statuses.every((s) => s.kind !== 'rejected')).toBe(true);
        await importer.writeBatch([], {
          indexPuts: [
            { table: 'lody_streams_explicit_synced_v1', key: remoteId, value: new Uint8Array([1]) },
          ],
        });
        resume.resolve();
        await fixture.backend.initialize({ skipAutoRead: false });
        const after = await fixture.backend.readHistory();
        expect(after).toHaveLength(1);
        expect(after[0]?.id).toBe(pendingTurn.id);
        expect(after[0]?.role).toBe('user');
        expect((after[0] as { status?: string }).status).toBe('seen');
        expect((after[0] as { read?: boolean }).read).toBe(true);
      } finally {
        resume.resolve();
        rebuildSpy.mockRestore();
        await fixture?.close();
      }
    } finally {
      await Promise.all([foreignClient.close(), importerClient.close()]);
    }
  });

  it('detaches onChanges listeners on the shared pooled client when session backend init fails after subscribe', async () => {
    const workspaceId = 'ws-init-cleanup' as WorkspaceId;
    const sibling = await nativeFixture(
      `native-init-cleanup-sibling-${nextOrdinal()}`,
      false,
      undefined,
      undefined,
      workspaceId
    );
    const sessionId = `native-init-cleanup-${nextOrdinal()}` as SessionId;
    const canonicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    let leakedCommits = 0;
    let subscribed = false;
    let failedPostSubscribe = false;

    const originalOnChanges = RoostNativeClient.prototype.onChanges;
    const originalObservedCursor = NodeLodyHistory.prototype.observedEventCursor;
    const onChangesSpy = vi
      .spyOn(RoostNativeClient.prototype, 'onChanges')
      .mockImplementation(function (this: RoostNativeClient, stream, listener, options) {
        if (stream === canonicalStreamId) subscribed = true;
        return originalOnChanges.call(this, stream, listener, options);
      });
    const cursorSpy = vi
      .spyOn(NodeLodyHistory.prototype, 'observedEventCursor')
      .mockImplementation(async function (this: NodeLodyHistory) {
        if (subscribed && !failedPostSubscribe) {
          failedPostSubscribe = true;
          throw new Error('simulated post-subscribe cursor read failure');
        }
        return originalObservedCursor.call(this);
      });

    const abortedRepo = await LoroRepo.create({});
    try {
      await abortedRepo.upsertDocMeta(getSessionRoomId(sessionId), {
        id: sessionId,
        historyBackend: 'roost',
        userId: 'test-user',
        machineId: 'test-machine',
        status: SessionStatusFactory.idle(),
      });
      const abortedDoc = new SessionDocument(
        abortedRepo,
        sessionId,
        (room) => abortedRepo.unloadDoc(room),
        undefined,
        undefined,
        undefined,
        () => {
          leakedCommits += 1;
        },
        undefined,
        undefined,
        undefined,
        workspaceId
      );
      abortedDoc.handle = await abortedRepo.openPersistedDoc(getSessionRoomId(sessionId));
      abortedDoc.composeSessionData(abortedDoc.handle.doc, undefined, { historyBackend: 'roost' });

      await expect(createSessionBackend(abortedDoc, { historyBackend: 'roost' })).rejects.toThrow(
        'simulated post-subscribe cursor read failure'
      );
      expect(subscribed).toBe(true);
      expect(failedPostSubscribe).toBe(true);
      await abortedDoc.destroy({ preserveStatus: true });

      onChangesSpy.mockRestore();
      cursorSpy.mockRestore();

      const recoveredRepo = await LoroRepo.create({});
      const recoveredCommit = Promise.withResolvers<void>();
      let recoveredBackend: Awaited<ReturnType<typeof createSessionBackend>> | undefined;
      let recoveredDoc: SessionDocument | undefined;
      try {
        await recoveredRepo.upsertDocMeta(getSessionRoomId(sessionId), {
          id: sessionId,
          historyBackend: 'roost',
          userId: 'test-user',
          machineId: 'test-machine',
          status: SessionStatusFactory.idle(),
        });
        recoveredDoc = new SessionDocument(
          recoveredRepo,
          sessionId,
          (room) => recoveredRepo.unloadDoc(room),
          undefined,
          undefined,
          undefined,
          () => {
            recoveredCommit.resolve();
          },
          undefined,
          undefined,
          undefined,
          workspaceId
        );
        recoveredDoc.handle = await recoveredRepo.openPersistedDoc(getSessionRoomId(sessionId));
        recoveredDoc.composeSessionData(recoveredDoc.handle.doc, undefined, {
          historyBackend: 'roost',
        });
        recoveredBackend = await createSessionBackend(recoveredDoc, { historyBackend: 'roost' });
        await recoveredBackend.appendHistoryTurn(nativeUser('post-failure-turn-1'));
        await recoveredCommit.promise;
        expect(leakedCommits).toBe(0);
      } finally {
        await recoveredBackend?.dispose();
        await recoveredDoc?.destroy({ preserveStatus: true });
        await recoveredRepo.destroy();
      }
    } finally {
      onChangesSpy.mockRestore();
      cursorSpy.mockRestore();
      await abortedRepo.destroy();
      await sibling.close();
    }
  });
});
