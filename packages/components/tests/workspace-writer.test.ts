import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LoroRepo } from 'loro-repo';
import { connectNativeRepo } from '../../shared/src/node/native-repo';
import { createNativeRemoteHistoryPort } from '../../shared/src/node/native-docs';
import type { SessionDocDraft } from '../src/atoms/runtime';
import { createNativeRemoteSessionStore } from '../src/providers/native-remote-session-store';
import { QueueSignalError } from '../src/lib/session-accepted-inputs';
import { createSessionSendResources } from '../src/lib/session-send-resources';
import { cancelSessionTurn, replaceQueueItem } from '../src/lib/session-send-delivery';
import { createSessionMirror } from '@lody/shared/session-mirror';
import { RemoteWriteIndeterminateError } from '@lody/shared/session-data';
import { describe, expect, it, onTestFinished } from 'vitest';
import { Flock } from '@loro-dev/flock-wasm';
import { LoroDoc } from 'loro-crdt';
import { type SessionMeta, type MinimalVisualAnnotationAnchor } from '@lody/shared';

import { createDirectWorkspaceWriter } from '../src/providers/workspace-writer-impl';
import { persistReconciledAgentRole } from '../src/lib/agent-role-schema-reconciliation';
import {
  AGENT_ROLE_VERSION,
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  getMachineRoomId,
  getSessionRoomId,
  type SessionId,
  type MachineId,
  workspaceFlockKeys,
  type AgentRole,
  type AcpCapabilityCacheEntry,
} from '@lody/shared';

const anchor: MinimalVisualAnnotationAnchor = {
  version: 1,
  page: {
    url: 'http://localhost:5173',
    pathname: '/',
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
  },
  click: {
    clientX: 10,
    clientY: 20,
    pageX: 10,
    pageY: 20,
    viewportXRatio: 0.1,
    viewportYRatio: 0.2,
  },
  target: {
    tag: 'button',
    attributes: {},
    rect: { x: 0, y: 0, width: 100, height: 30 },
    rectRatio: { x: 0, y: 0, width: 0.1, height: 0.05 },
    selector: 'button',
  },
  context: { ancestors: [] },
};

describe('createDirectWorkspaceWriter', () => {
  async function openNativeQueue() {
    const dataDir = await mkdtemp(join(tmpdir(), 'lody-queue-'));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const sessionId = 'withdraw' as SessionId;
    const roomId = getSessionRoomId(sessionId);
    const open = async () => {
      let stopHost: (() => Promise<void>) | undefined;
      const connection = await connectNativeRepo({
        dataDir,
        launcher: () => ({
          command: process.execPath,
          args: [
            fileURLToPath(
              new URL('../../shared/tests/fixtures/native-repo-host.mjs', import.meta.url)
            ),
          ],
          spawn(command, args, env) {
            const child = spawn(command, args, { env, stdio: 'ignore' });
            const exited = once(child, 'exit');
            stopHost = async () => {
              child.kill();
              await exited;
            };
            return child.pid!;
          },
        }),
      });
      const close = async () => {
        if (!stopHost) return;
        await connection.close();
        await stopHost();
        stopHost = undefined;
      };
      onTestFinished(close);
      const compact = () =>
        connection.client.compactRoom('workspace', { kind: 'loro_doc', id: roomId });
      return {
        port: createNativeRemoteHistoryPort(connection.client, 'workspace', roomId),
        close,
        compact,
      };
    };
    const { port, close, compact } = await open();
    let nextPatch: { afterCommit: boolean; wait: () => Promise<void> } | undefined;
    const holdNextPatch = (phase: 'before' | 'after' = 'before') => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      onTestFinished(() => release.resolve());
      nextPatch = {
        afterCommit: phase === 'after',
        wait: () => {
          entered.resolve();
          return release.promise;
        },
      };
      return { entered: entered.promise, release: release.resolve, reject: release.reject };
    };
    let store = await createNativeRemoteSessionStore({
      sessionId,
      roomId,
      workspaceId: 'workspace',
      controlPort: {
        ...port,
        async applyPatch(ops, precondition) {
          const wait = nextPatch;
          nextPatch = undefined;
          const accepted = wait?.afterCommit ? await port.applyPatch(ops, precondition) : undefined;
          await wait?.wait();
          return accepted ?? port.applyPatch(ops, precondition);
        },
      },
    });
    onTestFinished(() => store.dispose());
    const repo = await LoroRepo.create({});
    onTestFinished(() => repo.destroy());
    const machineId = 'local' as MachineId;
    await repo.upsertDocMeta(roomId, { machineId });
    await repo.upsertDocMeta(getMachineRoomId(machineId), {
      protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
    });
    const writer = createDirectWorkspaceWriter({
      repo,
      acquireSessionStore: async () => store,
      releaseSessionStoreRef: () => {},
      acquirePreviewVisualCommentStore: async () => {
        throw new Error('unused');
      },
      releasePreviewVisualCommentStoreRef: () => {},
    });
    const enqueue = (userTurnId: string) =>
      writer.enqueueSessionMessage(sessionId, {
        task: userTurnId,
        userTurnId,
        userId: 'user',
        timestamp: '2026-10-27T00:00:00.000Z',
      });
    const reopen = async () => {
      store.dispose();
      await close();
      const reopened = await open();
      store = await createNativeRemoteSessionStore({
        sessionId,
        roomId,
        workspaceId: 'workspace',
        controlPort: reopened.port,
      });
      return { store, port: reopened.port };
    };
    return { store, port, writer, sessionId, repo, enqueue, holdNextPatch, reopen, compact };
  }

  it('keeps the next input when its receipt compacts the native queue base', async () => {
    const { store, port, writer, sessionId, enqueue, holdNextPatch, compact } =
      await openNativeQueue();
    await enqueue('drop');
    const cid = store.getState().mq![0]!.$cid;
    await store.commitState!((draft: SessionDocDraft) => {
      draft.humanInputReceipts ??= {};
      draft.humanInputReceipts.keep = { userId: 'user' };
    });
    const blocked = holdNextPatch();
    const keep = enqueue('keep');
    await blocked.entered;
    expect(store.getState().mq?.map((row) => row.task)).toEqual(['drop', 'keep']);
    await compact();
    const removed = writer.removeSessionMessage(sessionId, cid);
    blocked.release();
    await Promise.all([keep, removed]);
    expect(await port.readPath(['mq'])).toMatchObject([{ userTurnId: 'keep' }]);
    expect(store.getState().mq?.map((row) => row.task)).toEqual(['keep']);
  });

  it('withdraws by identity when another row moves ahead before compaction', async () => {
    const { store, port, writer, sessionId, enqueue, holdNextPatch, compact } =
      await openNativeQueue();
    await enqueue('drop');
    await enqueue('keep');
    const blocked = holdNextPatch();
    const removed = writer.removeSessionMessage(sessionId, store.getState().mq![0]!.$cid);
    await blocked.entered;
    const { roomTxId } = await port.readPathAt(['mq']);
    await port.applyPatch([{ op: 'move', from: ['mq', 1], to: ['mq', 0] }], {
      mode: 'cas',
      expected_room_tx_id: roomTxId,
    });
    await compact();
    blocked.release();
    await removed;
    expect(await port.readPath(['mq'])).toMatchObject([{ userTurnId: 'keep' }]);
  });

  it.each([false, true])(
    'refuses a withdrawal lost to promotion (compact=%s)',
    async (compactBase) => {
      const { store, port, writer, sessionId, repo, enqueue, holdNextPatch, compact } =
        await openNativeQueue();
      await enqueue('started');
      await enqueue('keep');
      const meta = () => repo.getDocMeta(getSessionRoomId(sessionId));
      const before = await meta();
      const blocked = holdNextPatch();
      const sent = store.getState().mq![0]!;
      const cid = sent.$cid;
      const removal = writer.removeSessionMessage(sessionId, cid);
      await blocked.entered;
      const { roomTxId } = await port.readPathAt(['mq']);
      await port.applyPatch([{ op: 'arr_splice', path: ['mq'], at: 0, del: 1, items: [] }], {
        mode: 'cas',
        expected_room_tx_id: roomTxId,
      });
      if (compactBase) await compact();
      blocked.release();
      await expect(removal).rejects.toThrow('remote_write_rejected');
      await expect(writer.removeSessionMessage(sessionId, cid)).rejects.toThrow(
        'no longer available'
      );
      await writer.removeSessionMessage(sessionId, sent);
      expect(await port.readPath(['mq'])).toMatchObject([{ userTurnId: 'keep' }]);
      expect(await meta()).toEqual(before);
    }
  );

  it('keeps a changed input paused when a stale Send retries against the compacted queue', async () => {
    const { store, port, writer, sessionId, enqueue, holdNextPatch, compact, reopen } =
      await openNativeQueue();
    await enqueue('same preview');
    await enqueue('next');
    const sent = store.getState().mq![0]!;
    const blocked = holdNextPatch();
    const removal = writer.removeSessionMessage(sessionId, sent);
    await blocked.entered;
    const { roomTxId } = await port.readPathAt(['mq']);
    await port.applyPatch(
      [{ op: 'set', path: ['mq', 0, 'acpSessionConfig'], value: { prompt: 'edited content' } }],
      { mode: 'cas', expected_room_tx_id: roomTxId }
    );
    await compact();
    blocked.release();
    await removal;
    const reopened = await reopen();
    expect(await reopened.port.readPath(['mq'])).toMatchObject([
      { userTurnId: 'same preview', paused: true, acpSessionConfig: { prompt: 'edited content' } },
      { userTurnId: 'next' },
    ]);
    await writer.removeSessionMessage(sessionId, reopened.store.getState().mq![1]!);
    expect(await reopened.port.readPath(['mq'])).toMatchObject([{ userTurnId: 'same preview' }]);
  });

  it('retries an editing lock without restoring an older prompt after compaction', async () => {
    const { store, port, writer, sessionId, repo, enqueue, holdNextPatch, compact } =
      await openNativeQueue();
    await enqueue('original');
    await writer.updateSessionMessage(sessionId, store.getState().mq![0]!.$cid, {
      acpSessionConfig: { prompt: 'original' },
    });
    const row = store.getState().mq![0]!;
    const sendResources = createSessionSendResources({
      acquire: async () => store,
      releaseRef: () => {},
    });
    onTestFinished(() => sendResources.dispose());
    const blocked = holdNextPatch();
    const lock = replaceQueueItem(
      {
        repo,
        writer,
        sendResources,
        requestSessionDispatchTurn: async () => null,
        requestSessionSteer: async () => null,
      },
      sessionId,
      row.$cid,
      row,
      { ...row, isEditing: true, editingStartedAt: 12 }
    );
    await blocked.entered;
    const { roomTxId } = await port.readPathAt(['mq']);
    await port.applyPatch(
      [
        { op: 'set', path: ['mq', 0, 'task'], value: 'new prompt' },
        { op: 'set', path: ['mq', 0, 'acpSessionConfig', 'prompt'], value: 'new prompt' },
      ],
      {
        mode: 'cas',
        expected_room_tx_id: roomTxId,
      }
    );
    await compact();
    blocked.release();
    await lock;
    expect(await port.readPath(['mq'])).toMatchObject([
      { task: 'new prompt', acpSessionConfig: { prompt: 'new prompt' }, isEditing: true },
    ]);
    const before = await repo.getDocMeta(getSessionRoomId(sessionId));
    await writer.updateSessionMessage(sessionId, row.$cid, { isEditing: true });
    expect(await repo.getDocMeta(getSessionRoomId(sessionId))).toEqual(before);
  });

  it('does not append twice when the native commit reply is lost', async () => {
    const { port, enqueue, holdNextPatch } = await openNativeQueue();
    const blocked = holdNextPatch('after');
    const keep = enqueue('keep');
    await blocked.entered;
    blocked.reject(new RemoteWriteIndeterminateError());
    await expect(keep).rejects.toBeInstanceOf(QueueSignalError);
    expect(await port.readPath(['mq'])).toMatchObject([{ userTurnId: 'keep' }]);
  });

  it.each(['pending', 'confirmed'])(
    'keeps the %s head visible until the engine has only its sibling',
    async (identity) => {
      const { store, port, writer, sessionId, enqueue, holdNextPatch } = await openNativeQueue();
      const pending = identity === 'pending' ? holdNextPatch('after') : undefined;
      const drop = enqueue('drop');
      if (pending) await pending.entered;
      else await drop;
      const keepVisible = Promise.withResolvers<void>();
      const stopWatching = store.subscribe(({ mq }) => {
        if (mq?.some((row) => row.userTurnId === 'keep')) keepVisible.resolve();
      });
      const keep = enqueue('keep');
      await keepVisible.promise;
      stopWatching();
      const cid = store.getState().mq![0]!.$cid;
      if (pending) expect(cid).toBe('pending:drop');
      else await keep;
      const blocked = pending ?? holdNextPatch();
      let atDisappearance: Promise<unknown> | undefined;
      const unsubscribe = store.subscribe(({ mq }) => {
        if (!mq?.some((row) => row.userTurnId === 'drop')) {
          atDisappearance ??= port.readPath(['mq']);
        }
      });
      onTestFinished(unsubscribe);
      const removal = writer.removeSessionMessage(sessionId, cid);
      await blocked.entered;
      const visible = store.getState().mq?.map((row) => row.userTurnId);
      blocked.release();
      await Promise.all([drop, keep, removal]);
      expect(await atDisappearance).toMatchObject([{ userTurnId: 'keep' }]);
      expect(visible).toEqual(['drop', 'keep']);
      expect(store.getState().mq?.map((row) => row.userTurnId)).toEqual(['keep']);
      expect(store.getState().mq![0]!.paused).not.toBe(true);
    }
  );

  it('never hides either row on a rejected removal and accepts a retry', async () => {
    const { store, port, writer, sessionId, enqueue, holdNextPatch } = await openNativeQueue();
    await enqueue('drop');
    await enqueue('keep');
    const cid = store.getState().mq![0]!.$cid;
    const blocked = holdNextPatch();
    const visible: string[][] = [];
    const unsubscribe = store.subscribe(({ mq }) => {
      visible.push((mq ?? []).map((row) => row.task));
    });
    const removal = writer.removeSessionMessage(sessionId, cid);
    await blocked.entered;
    blocked.reject(new Error('rejected'));
    await expect(removal).rejects.toThrow('remote_write_rejected');
    unsubscribe();
    for (const rows of visible) expect(rows).toEqual(['drop', 'keep']);
    expect(store.getState().mq?.map((row) => row.task)).toEqual(['drop', 'keep']);
    await writer.removeSessionMessage(sessionId, cid);
    expect(await port.readPath(['mq'])).toMatchObject([{ userTurnId: 'keep' }]);
  });

  it.each(['enqueue', 'remove'])('withdraws before Stop with a pending native %s', async (held) => {
    const { store, port, writer, sessionId, repo, enqueue, holdNextPatch, reopen } =
      await openNativeQueue();
    const stopEntered = Promise.withResolvers<void>();
    const sendResources = createSessionSendResources({
      acquire: async () => {
        stopEntered.resolve();
        return store;
      },
      releaseRef: () => {},
    });
    onTestFinished(() => sendResources.dispose());
    await enqueue('keep');
    const pending = held === 'enqueue' ? holdNextPatch('after') : undefined;
    const queued = enqueue('withdrawn');
    if (pending) await pending.entered;
    else await queued;
    const row = store.getState().mq!.find((item) => item.userTurnId === 'withdrawn')!;
    if (pending) expect(row.$cid).toBe('pending:withdrawn');
    const blocked = pending ?? holdNextPatch();
    const removed = writer.removeSessionMessage(sessionId, row.$cid);
    await blocked.entered;
    let atCancel: Promise<unknown> | undefined;
    const stopped = cancelSessionTurn(
      {
        repo,
        writer,
        nativeEngine: true,
        sendResources,
        requestSessionCancel: async () => {
          atCancel = port.readPath(['mq']);
          return null;
        },
        requestSessionDispatchTurn: async () => null,
        requestSessionSteer: async () => null,
      },
      sessionId,
      'slow',
      { mode: 'stop' }
    );
    await stopEntered.promise;
    blocked.release();
    await Promise.all([queued, removed, stopped]);
    await store.waitUntilSynced();
    expect(await atCancel).toMatchObject([{ userTurnId: 'keep', paused: true }]);
    expect(await port.readPath(['mq'])).toMatchObject([{ userTurnId: 'keep', paused: true }]);
    const reopened = await reopen();
    expect(reopened.store.getState().mq).toMatchObject([{ userTurnId: 'keep', paused: true }]);
    await enqueue('after');
    const rows = await reopened.port.readPath(['mq']);
    expect(rows).toMatchObject([{ userTurnId: 'keep', paused: true }, { userTurnId: 'after' }]);
    expect((rows as { paused?: boolean }[])[1]?.paused).not.toBe(true);
  });

  it('publishes the control version after enqueue, edit, reorder and removal', async () => {
    const doc = new LoroDoc();
    const mirror = createSessionMirror({
      doc,
      initialState: { session: { id: 'session-1' as never }, history: [] },
    });
    let meta: Partial<SessionMeta> = {};
    const writer = createDirectWorkspaceWriter({
      repo: {
        upsertDocMeta: async (_room: string, patch: Partial<SessionMeta>) => {
          meta = { ...meta, ...patch };
        },
      } as never,
      acquireSessionStore: async () => ({ doc, setState: mirror.setState }) as never,
      releaseSessionStoreRef: () => {},
      acquirePreviewVisualCommentStore: async () => {
        throw new Error('not used');
      },
      releasePreviewVisualCommentStoreRef: () => {},
    });
    const mutate = async (action: () => Promise<void>) => {
      const receiver = doc.fork();
      await action();
      const receipt = meta.messageQueueUpdateVersion;
      if (!receipt) throw new Error('Queue update is missing its causal receipt');
      expect(receipt.updatedAt).toBe(meta.messageQueueUpdatedAt);
      const observed = () =>
        receipt.frontiers.every(
          ({ peer, counter }) => (receiver.version().get(peer) ?? 0) > counter
        );
      expect(observed()).toBe(false);
      receiver.import(doc.export({ mode: 'update', from: receiver.version() }));
      expect(observed()).toBe(true);
      expect(receiver.toJSON().mq).toEqual(doc.toJSON().mq);
    };
    try {
      await mutate(() =>
        writer.enqueueSessionMessage('session-1', {
          task: 'one',
          userTurnId: 'one',
          timestamp: '2026-10-27T00:00:00.000Z',
        })
      );
      await mutate(() =>
        writer.enqueueSessionMessage('session-1', {
          task: 'two',
          userTurnId: 'two',
          timestamp: '2026-10-27T00:00:00.000Z',
        })
      );
      const [first, second] = mirror.getState().mq ?? [];
      if (!first || !second) throw new Error('Missing queued messages');
      await mutate(() => writer.updateSessionMessage('session-1', first.$cid, { task: 'edited' }));
      await mutate(() => writer.reorderSessionMessages('session-1', [second.$cid, first.$cid]));
      expect(mirror.getState().mq?.map((row) => row.task)).toEqual(['two', 'edited']);
      await mutate(() => writer.removeSessionMessage('session-1', first));
      expect(mirror.getState().mq).toMatchObject([
        { task: 'two' },
        { $cid: first.$cid, task: 'edited', paused: true },
      ]);
      await mutate(() => writer.removeSessionMessage('session-1', first.$cid));
      await mutate(() => writer.removeSessionMessage('session-1', second.$cid));
      expect(mirror.getState().mq).toEqual([]);
    } finally {
      mirror.dispose();
    }
  });

  it.each(['unchanged', 'edited', 'deleted', 'cancelled', 'other-owner', 'write-failure'] as const)(
    'reconciles the durable role without overwriting intervening changes: %s',
    async (scenario) => {
      const flock = new Flock('role-reconciliation');
      const role: AgentRole = {
        v: AGENT_ROLE_VERSION,
        id: 'role' as never,
        machineId: 'machine' as never,
        agentConfigId: 'config' as never,
        ownerUserId: 'owner',
        visibility: 'private',
        name: 'Reviewer',
        runConfig: { configOptionValues: { retired: 'value' } },
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      };
      const key = workspaceFlockKeys.agentRole(role.id);
      flock.set(key, role as never);
      flock.commit();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const repo = {
        openFlockDoc: async () => {
          await gate;
          if (scenario === 'write-failure') throw new Error('storage unavailable');
          return { flock, syncOnce: async () => {} };
        },
      };
      const writer = createDirectWorkspaceWriter({ repo } as never);
      const runtime = { repo, writer, workspaceId: 'workspace' } as never;
      const capability: AcpCapabilityCacheEntry = {
        cliType: 'builtin',
        agentType: 'codex',
        provenance: 'runtime',
        fetchedAt: 2,
        modes: [],
        models: [],
        configOptions: [],
      };
      const pending = persistReconciledAgentRole(
        runtime,
        role,
        capability,
        scenario === 'other-owner' ? 'someone-else' : 'owner',
        3,
        () => scenario !== 'cancelled'
      );
      if (scenario === 'edited')
        flock.set(key, { ...role, name: 'New name', revision: 2 } as never);
      if (scenario === 'deleted') flock.delete(key);
      flock.commit();
      const before = flock.get(key);
      release();
      if (scenario === 'write-failure')
        await expect(pending).rejects.toThrow('storage unavailable');
      else await pending;
      if (scenario === 'unchanged') {
        expect(flock.get(key)).toEqual({
          ...role,
          runConfig: { configOptionValues: {} },
          revision: 2,
          updatedAt: 3,
        });
        await persistReconciledAgentRole(runtime, role, capability, 'owner', 4, () => true);
        expect(flock.get(key)).toMatchObject({ revision: 2, updatedAt: 3 });
      } else expect(flock.get(key)).toEqual(before);
    }
  );
});
it('persists machine memory associations through the real Flock writer without touching provider identities', async () => {
  const { linkMemoryAssociation, editMemoryAssociation, unlinkMemoryAssociation } =
    await import('../src/lib/memory-association-write');
  const {
    getMachineFlockMemories,
    readMachineFlockRowsFromFlock,
    getMachineFlockDocId,
    isMemoryIdentityMissing,
  } = await import('@lody/shared');
  const flocks = new Map<string, Flock>();
  const repo = {
    openFlockDoc: async (id: string) => {
      let flock = flocks.get(id);
      if (!flock) {
        flock = new Flock(id);
        flocks.set(id, flock);
      }
      return {
        flock,
        syncOnce: async () => {
          throw new Error('offline upload');
        },
      };
    },
  };
  const writer = createDirectWorkspaceWriter({ repo } as never);
  const runtime = { repo, writer, workspaceId: 'workspace' } as never;
  const entry = {
    machineId: 'machine-a',
    providerId: 'nowledge-mem',
    memoryId: 'reviewer',
    name: 'Reviewer',
    description: 'Code review lessons',
  };
  await linkMemoryAssociation(runtime, entry);
  const read = async (machine: string) =>
    getMachineFlockMemories(
      readMachineFlockRowsFromFlock(
        (await repo.openFlockDoc(getMachineFlockDocId('workspace' as never, machine as never)))
          .flock
      ),
      machine as never
    );
  expect(await read('machine-a')).toEqual([entry]);
  expect(await read('machine-b')).toEqual([]);
  await editMemoryAssociation(runtime, { ...entry, name: 'My reviewer' });
  await linkMemoryAssociation(runtime, entry);
  expect(await read('machine-a')).toEqual([{ ...entry, name: 'My reviewer' }]);
  expect(
    isMemoryIdentityMissing(entry, { type: 'machine/memory', status: 'ready', memories: [] })
  ).toBe(true);
  expect(
    isMemoryIdentityMissing(entry, { type: 'machine/memory', status: 'error', memories: [] })
  ).toBe(false);
  await linkMemoryAssociation(runtime, { ...entry, machineId: 'machine-b' });
  await unlinkMemoryAssociation(runtime, 'machine-a' as never, entry);
  expect(await read('machine-a')).toEqual([]);
  expect(await read('machine-b')).toEqual([{ ...entry, machineId: 'machine-b' }]);
  await expect(editMemoryAssociation(runtime, entry)).rejects.toThrow('no longer exists');
  expect(await read('machine-a')).toEqual([]);
});

it('signs respondSessionPermission with canonical prompt binding and fails closed when signer, machineId, or prompt is missing', async () => {
  const recorded: Array<{ requestId: string; outcome: unknown; options?: { turnId?: string } }> =
    [];
  const signedInputs: Array<Record<string, unknown>> = [];
  const assistantTurn = {
    id: 'assistant-1',
    role: 'assistant' as const,
    timestamp: '2026-12-03T00:00:05.000Z',
    items: [
      {
        $cid: 'cid-tool-1',
        type: 'tool_call' as const,
        toolCallId: 'tool-1',
        title: 'Run shell command',
        kind: 'execute',
        rawInput: { command: 'ls -la', $cid: 'cid-raw' },
        permissionRequest: {
          $cid: 'cid-perm',
          requestId: 'req-1',
          toolCall: { toolCallId: 'tool-1' },
          options: [
            { $cid: 'cid-opt-1', optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { $cid: 'cid-opt-2', optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
          _meta: { source: 'acp', $cid: 'cid-meta' },
        },
      },
    ],
  };
  const expectedPrompt = {
    toolCallId: 'tool-1',
    title: 'Run shell command',
    kind: 'execute',
    rawInput: { command: 'ls -la' },
    options: [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ],
    _meta: { source: 'acp' },
  };
  const makeWriter = (opts: {
    machineId?: string;
    signPermissionResponse?: (input: Record<string, unknown>) => Promise<string>;
    history?: Record<string, unknown>;
  }) =>
    createDirectWorkspaceWriter({
      protectedContent: true,
      signPermissionResponse: opts.signPermissionResponse as never,
      repo: {
        getDocMeta: async () =>
          opts.machineId ? { meta: { machineId: opts.machineId } } : { meta: {} },
      } as never,
      acquireSessionStore: async () =>
        ({
          sessionData: {
            history: opts.history ?? {
              readTurn: async (turnId: string) =>
                turnId === 'assistant-1'
                  ? { state: 'ready', turn: assistantTurn }
                  : { state: 'missing' },
              count: async () => 1,
              readRange: async () => [{ state: 'ready', turn: assistantTurn }],
            },
            commands: {
              respondPermission: async (
                requestId: string,
                outcome: unknown,
                respondOptions?: { turnId?: string }
              ) => {
                recorded.push({ requestId, outcome, options: respondOptions });
                return true;
              },
            },
          },
        }) as never,
      releaseSessionStoreRef: () => {},
      acquirePreviewVisualCommentStore: async () => {
        throw new Error('not used');
      },
      releasePreviewVisualCommentStoreRef: () => {},
    });

  await expect(
    makeWriter({ machineId: 'machine-a' }).respondSessionPermission('session-1', 'req-1', {
      outcome: 'selected',
      optionId: 'allow_once',
    })
  ).rejects.toThrow('Encrypted permission response signing is unavailable');

  await expect(
    makeWriter({
      signPermissionResponse: async () => 'signed-intent',
    }).respondSessionPermission('session-1', 'req-1', {
      outcome: 'selected',
      optionId: 'allow_once',
    })
  ).rejects.toThrow('Session execution machine is unavailable');

  let failClosedSignerCalls = 0;
  await expect(
    makeWriter({
      machineId: 'machine-a',
      signPermissionResponse: async () => {
        failClosedSignerCalls += 1;
        return 'should-not-sign';
      },
      history: {
        readTurn: async () => ({ state: 'missing' }),
        count: async () => 1,
        readRange: async () => [
          {
            state: 'ready',
            turn: { ...assistantTurn, id: 'user-spoof', role: 'user' },
          },
        ],
      },
    }).respondSessionPermission('session-1', 'req-1', {
      outcome: 'selected',
      optionId: 'allow_once',
    })
  ).rejects.toThrow('Permission request not found');
  expect(failClosedSignerCalls).toBe(0);
  expect(recorded).toHaveLength(0);

  await expect(
    makeWriter({
      machineId: 'machine-a',
      signPermissionResponse: async () => {
        failClosedSignerCalls += 1;
        return 'should-not-sign';
      },
      history: {
        readTurn: async () => ({
          state: 'ready',
          turn: {
            id: 'assistant-bad',
            role: 'assistant',
            timestamp: '2026-12-03T00:00:05.000Z',
            items: [
              {
                type: 'tool_call',
                toolCallId: '',
                permissionRequest: { requestId: 'req-bad', options: [] },
              },
            ],
          },
        }),
      },
    }).respondSessionPermission(
      'session-1',
      'req-bad',
      { outcome: 'selected', optionId: 'allow_once' },
      { turnId: 'assistant-bad' }
    )
  ).rejects.toThrow('Permission request not found');
  expect(failClosedSignerCalls).toBe(0);

  await makeWriter({
    machineId: 'machine-a',
    signPermissionResponse: async (input) => {
      signedInputs.push(input);
      return 'signed-intent-token';
    },
  }).respondSessionPermission(
    'session-1',
    'req-1',
    {
      outcome: 'selected',
      optionId: 'allow_once',
      e2eeIntent: 'spoofed',
    } as never,
    { turnId: 'assistant-1' }
  );

  expect(signedInputs).toEqual([
    {
      targetMachineId: 'machine-a',
      sessionId: 'session-1',
      requestId: 'req-1',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
      prompt: expectedPrompt,
    },
  ]);
  expect(recorded).toEqual([
    {
      requestId: 'req-1',
      outcome: {
        outcome: 'selected',
        optionId: 'allow_once',
        e2eeIntent: 'signed-intent-token',
      },
      options: { turnId: 'assistant-1' },
    },
  ]);

  signedInputs.length = 0;
  recorded.length = 0;
  await makeWriter({
    machineId: 'machine-a',
    signPermissionResponse: async (input) => {
      signedInputs.push(input);
      return 'signed-paged-token';
    },
    history: {
      readLatestDirectoryPage: async () => ({
        rows: [{ turnId: 'user-2', scalars: { role: 'user' } }],
        hasMoreOlder: true,
        cursor: 'page-1',
      }),
      readOlderDirectoryPage: async () => ({
        rows: [{ turnId: 'assistant-1', scalars: { role: 'assistant' } }],
        hasMoreOlder: false,
        cursor: null,
      }),
      readTurns: async (ids: readonly string[]) =>
        ids.map((id) =>
          id === 'assistant-1' ? { state: 'ready', turn: assistantTurn } : { state: 'missing' }
        ),
    },
  }).respondSessionPermission('session-1', 'req-1', {
    outcome: 'selected',
    optionId: 'reject_once',
  });

  expect(signedInputs).toEqual([
    {
      targetMachineId: 'machine-a',
      sessionId: 'session-1',
      requestId: 'req-1',
      outcome: { outcome: 'selected', optionId: 'reject_once' },
      prompt: expectedPrompt,
    },
  ]);
  expect(recorded).toEqual([
    {
      requestId: 'req-1',
      outcome: {
        outcome: 'selected',
        optionId: 'reject_once',
        e2eeIntent: 'signed-paged-token',
      },
      options: { turnId: 'assistant-1' },
    },
  ]);

  signedInputs.length = 0;
  recorded.length = 0;
  await expect(
    makeWriter({
      machineId: 'machine-a',
      signPermissionResponse: async (input) => {
        signedInputs.push(input);
        return 'should-not-sign';
      },
    }).respondSessionPermission(
      'session-1',
      'req-1',
      { outcome: 'selected', optionId: 'allow_once' },
      {
        turnId: 'assistant-1',
        prompt: {
          ...expectedPrompt,
          title: 'Read README.md',
        },
      }
    )
  ).rejects.toThrow('Permission prompt changed before response');
  expect(signedInputs).toEqual([]);
  expect(recorded).toEqual([]);

  await expect(
    makeWriter({
      machineId: 'machine-a',
      signPermissionResponse: async (input) => {
        signedInputs.push(input);
        return 'should-not-sign';
      },
    }).respondSessionPermission(
      'session-1',
      'req-1',
      { outcome: 'selected', optionId: 'allow_once' },
      {
        turnId: 'assistant-1',
        prompt: null,
      }
    )
  ).rejects.toThrow('Permission prompt is invalid');
  expect(signedInputs).toEqual([]);
  expect(recorded).toEqual([]);

  await makeWriter({
    machineId: 'machine-a',
    signPermissionResponse: async (input) => {
      signedInputs.push(input);
      return 'signed-rendered-token';
    },
  }).respondSessionPermission(
    'session-1',
    'req-1',
    { outcome: 'selected', optionId: 'allow_once' },
    {
      turnId: 'assistant-1',
      prompt: expectedPrompt,
    }
  );
  expect(signedInputs).toEqual([
    {
      targetMachineId: 'machine-a',
      sessionId: 'session-1',
      requestId: 'req-1',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
      prompt: expectedPrompt,
    },
  ]);
  expect(recorded).toEqual([
    {
      requestId: 'req-1',
      outcome: {
        outcome: 'selected',
        optionId: 'allow_once',
        e2eeIntent: 'signed-rendered-token',
      },
      options: { turnId: 'assistant-1' },
    },
  ]);
});

it('waits for repo.flush() before resolving Flock row mutations so reloads cannot drop newly added projects', async () => {
  const flock = new Flock('ws:mf:machine-a');
  let releaseFlush: () => void = () => {};
  let flushCalls = 0;
  let flushShouldFail = false;
  const repo = {
    openFlockDoc: async () => ({
      flock,
      syncOnce: async () => ({}),
    }),
    flush: () => {
      flushCalls += 1;
      if (flushShouldFail) return Promise.reject(new Error('flush failed'));
      return new Promise<void>((resolve) => {
        releaseFlush = resolve;
      });
    },
  };
  const writer = createDirectWorkspaceWriter({ repo } as never);
  const key = ['localProject', 'proj-1'] as const;

  let settled = false;
  const putPromise = writer
    .flockRowPutIfAbsent('ws:mf:machine-a', key, { id: 'proj-1' })
    .then((r) => {
      settled = true;
      return r;
    });
  await Promise.resolve();
  await Promise.resolve();
  expect(flushCalls).toBe(1);
  expect(settled).toBe(false);
  releaseFlush();
  await expect(putPromise).resolves.toEqual({ inserted: true, value: { id: 'proj-1' } });
  expect(settled).toBe(true);

  // Absent insert no-op must not flush unnecessarily.
  await expect(
    writer.flockRowPutIfAbsent('ws:mf:machine-a', key, { id: 'proj-other' })
  ).resolves.toEqual({ inserted: false, value: { id: 'proj-1' } });
  expect(flushCalls).toBe(1);

  // Update no-op must not flush; real update must wait for flush.
  await expect(writer.flockRowUpdate('ws:mf:machine-a', key, () => undefined)).resolves.toBe(false);
  expect(flushCalls).toBe(1);

  flushShouldFail = true;
  await expect(
    writer.flockRowUpdate('ws:mf:machine-a', key, (row) => ({
      ...(row as object),
      name: 'Updated',
    }))
  ).rejects.toThrow('flush failed');
  expect(flushCalls).toBe(2);

  await expect(writer.flockRowPut('ws:mf:machine-a', key, { id: 'proj-2' })).rejects.toThrow(
    'flush failed'
  );
  expect(flushCalls).toBe(3);

  await expect(writer.flockRowDelete('ws:mf:machine-a', key)).rejects.toThrow('flush failed');
  expect(flushCalls).toBe(4);
});
