import { updateTestHistory } from '../../../tests/history-port-fixture';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { type SessionControlPlaneMirror, type SessionId } from '@lody/shared';
import { LoroDoc, LoroList, LoroMap } from 'loro-crdt';
import type { LoroRepo } from 'loro-repo';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Logger } from '@/utils/logger';
import { SessionDocument } from '../loro/doc';
import { ensurePermissionRequestOnToolCall, findPermissionOutcomeInHistory } from './history';
import { composeTestSessionDoc } from '../../../tests/session-doc-fixture';

const mirrors: SessionControlPlaneMirror[] = [];
afterEach(() => {
  for (const mirror of mirrors.splice(0)) mirror.dispose();
});

const createLogger = (): Logger =>
  ({
    debug: vi.fn(),
    trace: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }) as unknown as Logger;

const createStoredTool = (payload: 'unknown' | 'malformed') => {
  // Synthetic old-client storage: it intentionally cannot be authored by the
  // current new-message parser. Import it into an independent current client.
  const oldClient = new LoroDoc();
  const sessionId = 'permission-writer-test' as SessionId;
  const turn = oldClient.getList('history').pushContainer(new LoroMap());
  turn.set('id', 'assistant-turn');
  turn.set('role', 'assistant');
  turn.set('timestamp', '2026-09-08T00:00:00.000Z');
  const items = turn.setContainer('items', new LoroList());
  const tool = items.pushContainer(new LoroMap());
  tool.set('type', 'tool_call');
  tool.set('toolCallId', 'call');
  tool.set('status', 'pending');
  const content = tool.setContainer('content', new LoroList());
  const storedPayload = content.pushContainer(new LoroMap());
  if (payload === 'unknown') {
    storedPayload.set('type', 'future_tool_content');
    storedPayload.setContainer('payload', new LoroMap()).set('version', 1);
  } else {
    storedPayload.set('type', 'terminal_output');
    storedPayload.set('output', 42);
  }
  oldClient.commit();
  // The old client is a composed session document too, so its doc carries the
  // same control-plane roots as the current client and the convergence export
  // below compares identical root sets.
  const oldClientDoc = new SessionDocument(
    {} as LoroRepo,
    sessionId,
    async () => {},
    createLogger()
  );
  composeTestSessionDoc(oldClientDoc, { doc: oldClient });
  if (oldClientDoc.mirror) mirrors.push(oldClientDoc.mirror);

  const currentClient = new LoroDoc();
  currentClient.import(oldClient.export({ mode: 'snapshot' }));
  const doc = new SessionDocument({} as LoroRepo, sessionId, async () => {}, createLogger());
  // Compose the production storage entry (control-plane Mirror + shared writer
  // + session-data seam) over the imported current client.
  composeTestSessionDoc(doc, { doc: currentClient });
  if (doc.mirror) mirrors.push(doc.mirror);

  const readStored = () => {
    const storedTurn = currentClient.getList('history').get(0) as LoroMap;
    const storedItems = storedTurn.get('items') as LoroList;
    const storedTool = storedItems.get(0) as LoroMap;
    const storedContent = storedTool.get('content') as LoroList;
    const item = storedContent.get(0) as LoroMap;
    return {
      tool: storedTool.toJSON(),
      content: storedContent.toJSON(),
      ids: [storedTurn.id, storedItems.id, storedTool.id, storedContent.id, item.id],
      payloadId: payload === 'unknown' ? (item.get('payload') as LoroMap).id : undefined,
    };
  };
  return { doc, currentClient, oldClient, readStored };
};

const permissionRequest = (): RequestPermissionRequest => ({
  sessionId: 'synthetic-acp-session',
  toolCall: {
    toolCallId: 'call',
    kind: 'execute',
    title: 'Run synthetic tool',
    locations: [{ path: '/synthetic/task.ts', line: 7 }],
  },
  options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
});

it("finalizes only the owning turn's unanswered requests through durable history", async () => {
  const { doc, readStored } = createStoredTool('unknown');
  const request = permissionRequest();
  await ensurePermissionRequestOnToolCall(doc, 'request', request, {
    backend: doc.sessionData.commands,
  });
  const before = readStored();
  await updateTestHistory(doc, (history) => {
    history[0]?.items.push({ type: 'tool_call', toolCallId: 'late-call', status: 'pending' });
    history[0]?.items.push({
      type: 'tool_call',
      toolCallId: 'answered',
      status: 'completed',
      permissionRequest: {
        requestId: 'answered-request',
        options: request.options,
        outcome: { outcome: 'selected', optionId: 'allow' },
      },
    });
    history.push({
      id: 'next-turn',
      role: 'assistant',
      timestamp: '2026-09-12T00:00:00.000Z',
      items: [
        {
          type: 'tool_call',
          toolCallId: 'next-call',
          status: 'pending',
          permissionRequest: { requestId: 'next-request', options: request.options },
        },
      ],
      fileDiff: [],
    });
    return history;
  });
  // The permission waiter uses this same history subscription to release the ACP request.
  const observed: unknown[] = [];
  const unsubscribe = doc.subscribeAll(() => {
    observed.push(findPermissionOutcomeInHistory(doc.sessionData.history.readAll(), 'request'));
  });
  try {
    await doc.sessionData.commands.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'assistant-turn',
      endedAt: 1000,
    });
    const history = await doc.sessionData.history.readAll();
    expect(findPermissionOutcomeInHistory(history, 'request')).toEqual({ outcome: 'cancelled' });
    expect(observed).toContainEqual({ outcome: 'cancelled' });
    expect(findPermissionOutcomeInHistory(history, 'answered-request')).toEqual({
      outcome: 'selected',
      optionId: 'allow',
    });
    expect(findPermissionOutcomeInHistory(history, 'next-request')).toBeUndefined();
    expect(history[1]?.finished).toBeUndefined();
    expect(readStored().content).toEqual(before.content);
    expect(readStored().ids).toEqual(before.ids);
    // Finished turns never absorb new permission requests; when a newer active
    // assistant turn exists and reuses the same toolCallId, the permission
    // request attaches to the active turn without mutating the finished turn.
    await expect(
      ensurePermissionRequestOnToolCall(
        doc,
        'reused-request',
        {
          ...request,
          toolCall: { ...request.toolCall, toolCallId: 'late-call' },
        },
        { backend: doc.sessionData.commands }
      )
    ).resolves.toBe(true);
    const afterReused = await doc.sessionData.history.readAll();
    expect(afterReused[0]).toEqual(history[0]);
    expect(afterReused[1]?.items).toContainEqual(
      expect.objectContaining({
        type: 'tool_call',
        toolCallId: 'late-call',
        permissionRequest: expect.objectContaining({ requestId: 'reused-request' }),
      })
    );

    // Once the newer assistant turn also finishes, delayed requests no longer attach.
    await doc.sessionData.commands.applyHistoryAction({
      kind: 'finish-assistant',
      turnId: 'next-turn',
      endedAt: 2000,
    });
    const afterAllFinished = await doc.sessionData.history.readAll();
    await expect(
      ensurePermissionRequestOnToolCall(
        doc,
        'after-finish-request',
        {
          ...request,
          toolCall: { ...request.toolCall, toolCallId: 'late-call' },
        },
        { backend: doc.sessionData.commands }
      )
    ).resolves.toBe(false);
    expect(await doc.sessionData.history.readAll()).toEqual(afterAllFinished);
  } finally {
    unsubscribe?.();
  }
});

it('preserves unanswered async AskUserQuestion requests on finish-assistant when requested', async () => {
  const { doc } = createStoredTool('unknown');
  await updateTestHistory(doc, (history) => {
    history[0]?.items.push(
      {
        type: 'tool_call',
        toolCallId: 'async-question',
        status: 'pending',
        permissionRequest: {
          requestId: 'async-req',
          options: [
            { kind: 'allow_once', name: 'Submit answers', optionId: 'answer' },
            { kind: 'reject_once', name: 'Cancel', optionId: 'cancel' },
          ],
          _meta: {
            codex: { delivery: 'async' },
            lody: {
              elicitation: {
                version: 1,
                questions: [
                  {
                    id: 'next',
                    header: 'Next',
                    question: 'Which way?',
                    options: [{ label: 'Left' }, { label: 'Right' }],
                    multiSelect: false,
                  },
                ],
              },
            },
          },
        },
      },
      {
        type: 'tool_call',
        toolCallId: 'blocking-perm',
        status: 'pending',
        permissionRequest: {
          requestId: 'blocking-req',
          options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }],
        },
      }
    );
    return history;
  });

  await doc.sessionData.commands.applyHistoryAction({
    kind: 'finish-assistant',
    turnId: 'assistant-turn',
    endedAt: 1000,
    preserveAsyncQuestions: true,
  });

  const history = await doc.sessionData.history.readAll();
  expect(findPermissionOutcomeInHistory(history, 'async-req')).toBeUndefined();
  expect(findPermissionOutcomeInHistory(history, 'blocking-req')).toEqual({
    outcome: 'cancelled',
  });
});

describe.each(['unknown', 'malformed'] as const)(
  'permission enrichment over %s content',
  (payload) => {
    it('persists metadata and the request through SessionDocument without rewriting old payloads', async () => {
      const { doc, currentClient, oldClient, readStored } = createStoredTool(payload);
      const before = readStored();
      const request = permissionRequest();

      await expect(
        ensurePermissionRequestOnToolCall(doc, 'request', request, {
          backend: doc.sessionData.commands,
        })
      ).resolves.toBe(true);

      const after = readStored();
      expect(after.ids).toEqual(before.ids);
      expect(after.payloadId).toEqual(before.payloadId);
      expect(after.content).toEqual(before.content);
      expect(after.tool).toMatchObject({
        title: request.toolCall.title,
        kind: request.toolCall.kind,
        locations: request.toolCall.locations,
        permissionRequest: { requestId: 'request', options: request.options },
      });
      // Exercise the production read boundary, not a raw-mirror getHistory stub.
      expect((await doc.sessionData.history.readAll())[0]?.items[0]).toMatchObject({
        type: 'tool_call',
        content: before.content,
        permissionRequest: { requestId: 'request' },
      });
      oldClient.import(currentClient.export({ mode: 'update', from: oldClient.version() }));
      expect(oldClient.toJSON()).toEqual(currentClient.toJSON());
    });
  }
);
