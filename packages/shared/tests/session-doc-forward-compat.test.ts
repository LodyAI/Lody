import { afterEach, describe, expect, it } from 'vitest';

import { Loro, LoroDoc, LoroList, LoroMap, LoroText } from 'loro-crdt';
import { Mirror, schema } from 'loro-mirror';

import {
  formatBotTriggerWakePrompt,
  getLoroStreamIdForDocId,
  getSessionIdFromRoomId,
  isSessionDocRoomId,
  parseBotTriggerWakePrompt,
  type WorkspaceId,
} from '../src';
import { sessionDocSchema } from '../src/session-doc-schemas';
import type { MessageQueueItem } from '../src/schema';
import { createSessionControlPlaneMirror } from '../src/session-control-plane';
import { createSessionMirror as createProductionSessionMirror } from '../src/session-mirror';
import { resolveEditableTail } from '../src/session-data';

import type { SessionId } from '../src/ids';

/**
 * Session docs are shared between clients built against different schema
 * versions. A peer on a newer build writes root keys this build does not
 * declare (`forkOperation` was the first one to reach production), so every
 * Mirror over a session doc must be constructed with
 * `ignoreUnknownProperties`. Without it, loro-mirror rejects the whole state
 * with `State validation failed: Unknown property: <key>` and the older client
 * can never write to that session again.
 */

const sessionId = 'session-forward-compat' as SessionId;

const disposables: Array<{ dispose(): void }> = [];
const track = <T extends { dispose(): void }>(item: T): T => {
  disposables.push(item);
  return item;
};
afterEach(() => {
  while (disposables.length > 0) disposables.pop()!.dispose();
});

function cloneSnapshot(doc: LoroDoc): LoroDoc {
  const peer = new LoroDoc();
  peer.import(doc.export({ mode: 'snapshot' }));
  return peer;
}

/** A future build's schema: today's schema plus one undeclared root container. */
const futureDocSchema = schema({
  ...sessionDocSchema.definition,
  futureFeature: schema.LoroMap({
    id: schema.String(),
    state: schema.String(),
  }),
});

function createFutureDocSnapshot(): Uint8Array {
  const doc = new Loro();
  const mirror = track(new Mirror({ doc, schema: futureDocSchema }));
  mirror.setState((state) => ({
    ...state,
    session: { id: sessionId },
    history: [],
    futureFeature: { id: 'op-1', state: 'preparing' },
  }));
  return doc.export({ mode: 'snapshot' });
}

function createSessionMirror(doc: Loro) {
  return track(
    createProductionSessionMirror({
      doc,
      initialState: { session: { id: sessionId }, history: [] },
    })
  );
}

// Synthetic future peer: raw Loro writes model a type this reader was built
// before. No cast makes that type part of the application's MessageContent.
function createFutureHistoryDoc(kind: 'future' | 'future-object-text' | 'malformed-known') {
  const doc = new Loro();
  doc.setPeerId('100');
  const mirror = createSessionMirror(doc);
  mirror.dispose();
  const turn = doc.getList('history').pushContainer(new LoroMap());
  turn.set('id', 'future-turn');
  turn.set('role', 'system');
  turn.set('timestamp', '2026-01-01T00:00:00.000Z');
  const items = turn.setContainer('items', new LoroList());
  const future = items.pushContainer(new LoroMap());
  future.set('type', kind === 'malformed-known' ? 'text' : 'future_operation_progress');
  if (kind !== 'future') {
    future.setContainer('text', new LoroMap()).set('futureValue', 42);
  }
  const payload = future.setContainer('payload', new LoroMap());
  const label = payload.setContainer('label', new LoroText());
  label.insert(0, 'created');
  const text = items.pushContainer(new LoroMap());
  text.set('type', 'text');
  text.setContainer('text', new LoroText()).insert(0, 'before');
  doc.commit();
  return { doc, future, label };
}

describe('session doc forward compatibility', () => {
  it.each(
    (['live import', 'snapshot reopen'] as const).flatMap((mode) =>
      (['future', 'future-object-text', 'malformed-known'] as const).map((kind) => ({ mode, kind }))
    )
  )('keeps sending and editing around $kind history after $mode', ({ mode, kind }) => {
    const peer = createFutureHistoryDoc(kind);
    const snapshot = peer.doc.export({ mode: 'snapshot' });
    const doc = new Loro();
    doc.setPeerId('200');
    if (mode === 'snapshot reopen') doc.import(snapshot);
    const beforeOpen = doc.version().toJSON();
    const mirror = createSessionMirror(doc);
    if (mode === 'snapshot reopen') expect(doc.version().toJSON()).toEqual(beforeOpen);
    if (mode === 'live import') doc.import(snapshot);
    const version = doc.version().toJSON();
    const original = doc.toJSON().history[0];
    expect(mirror.getState().history[0]?.items?.[0]?.type).toBe(original.items[0].type);
    expect(doc.version().toJSON()).toEqual(version);

    mirror.setState((state) => ({
      ...state,
      history: [
        ...state.history,
        {
          id: 'new-user-turn',
          role: 'user',
          timestamp: '2026-01-01T00:00:01.000Z',
          items: [{ type: 'text', text: 'hello' }],
        },
      ],
    }));
    expect(doc.toJSON().history[0]).toEqual(original);
    mirror.setState({ externalHistoryCursor: { importedTurnHashes: ['still-writable'] } });
    mirror.setState((state) => {
      state.history[0]!.items![1]!.text = 'after';
    });
    // Concurrent future-field edits must survive this reader's local writes.
    peer.label.update('running');
    peer.doc.commit();
    doc.import(peer.doc.export({ mode: 'update', from: doc.version() }));
    peer.doc.import(doc.export({ mode: 'update', from: peer.doc.version() }));

    expect(doc.toJSON()).toEqual(peer.doc.toJSON());
    expect(doc.toJSON().history).toHaveLength(2);
    expect(doc.toJSON().externalHistoryCursor.importedTurnHashes).toEqual(['still-writable']);
    expect(doc.toJSON().history[0].items[1].text).toBe('after');
    expect(doc.getContainerById(peer.future.id)?.toJSON()).toEqual({
      ...original.items[0],
      payload: { label: 'running' },
    });
    expect(doc.getContainerById(peer.label.id)?.toJSON()).toBe('running');
    mirror.dispose();
  });

  it('preserves the undeclared root key through a full-state update', () => {
    const doc = new Loro();
    const mirror = createSessionMirror(doc);
    doc.import(createFutureDocSnapshot());

    mirror.setState((state) => ({
      ...state,
      externalHistoryCursor: { importedTurnHashes: ['rebuilt'] },
    }));

    expect(doc.toJSON().futureFeature).toEqual({ id: 'op-1', state: 'preparing' });
  });

  it('does not lose concurrent edits made by the newer peer', () => {
    const snapshot = createFutureDocSnapshot();

    const olderDoc = new Loro();
    const olderMirror = createSessionMirror(olderDoc);
    olderDoc.import(snapshot);

    const newerDoc = new Loro();
    newerDoc.import(snapshot);
    const newerMirror = track(new Mirror({ doc: newerDoc, schema: futureDocSchema }));

    olderMirror.setState({ externalHistoryCursor: { importedTurnHashes: ['older-client'] } });
    newerMirror.setState((state) => {
      state.futureFeature.state = 'failed';
    });

    olderDoc.import(newerDoc.export({ mode: 'update', from: olderDoc.version() }));
    newerDoc.import(olderDoc.export({ mode: 'update', from: newerDoc.version() }));

    expect(newerMirror.getState().futureFeature).toEqual({ id: 'op-1', state: 'failed' });
    expect(newerMirror.getState().externalHistoryCursor?.importedTurnHashes).toEqual([
      'older-client',
    ]);
    expect(olderDoc.toJSON().futureFeature).toEqual({ id: 'op-1', state: 'failed' });
  });
});

it('preserves a newer cancellation policy when a pre-policy client edits control state', () => {
  const prePolicyDocSchema = schema({
    ...sessionDocSchema.definition,
    cancelRequest: schema.LoroMap(
      { id: schema.String(), turnId: schema.String() },
      { required: false }
    ),
  });
  const newer = new LoroDoc();
  const current = createSessionControlPlaneMirror({
    doc: newer,
    initialState: { session: { id: sessionId }, mq: [] },
  });
  current.setState((draft) => {
    draft.cancelRequest = { id: 'cancel-1', turnId: 'turn-1', pauseInbox: false };
  });

  const older = cloneSnapshot(newer);
  const oldMirror = track(
    new Mirror({
      doc: older,
      schema: prePolicyDocSchema,
      ignoreUnknownProperties: true,
    })
  );
  oldMirror.setState((state) => ({
    ...state,
    externalHistoryCursor: { importedTurnHashes: ['legacy-write'] },
  }));

  expect(older.toJSON().cancelRequest).toEqual({
    id: 'cancel-1',
    turnId: 'turn-1',
    pauseInbox: false,
  });
  current.dispose();
});

it('preserves a terminal projection when a pre-notification client edits the session', () => {
  const { notification: _notification, ...oldDefinition } = sessionDocSchema.definition;
  const newer = new Loro();
  const current = createSessionMirror(newer);
  const notification = {
    id: 'a42f1111-1111-4111-8111-111111111111',
    recipientId: 'user',
    turnId: 'turn',
    outcome: 'failed',
    presentation: {
      kind: 'conversation' as const,
      conversationTitle: 'Fix notifications',
      projectName: 'lody',
      replyPreview: 'Aligned desktop notification content with mobile.',
    },
    createdAt: 100,
  };
  current.setState({ notification });
  const older = cloneSnapshot(newer);
  const oldMirror = track(
    new Mirror({
      doc: older,
      schema: schema(oldDefinition),
      ignoreUnknownProperties: true,
    })
  );
  oldMirror.setState((state) => ({
    ...state,
    externalHistoryCursor: { importedTurnHashes: ['legacy-write'] },
  }));
  newer.import(older.export({ mode: 'update', from: newer.version() }));
  expect(current.getState().notification).toEqual(notification);
  expect(current.getState().externalHistoryCursor?.importedTurnHashes).toEqual(['legacy-write']);
});

describe('Session room ids', () => {
  it('keeps removed Session comment rooms out of the Session namespace', () => {
    expect(isSessionDocRoomId('session-comment-abc')).toBe(false);
    expect(getSessionIdFromRoomId('session-comment-abc')).toBeNull();
    expect(getLoroStreamIdForDocId('workspace' as WorkspaceId, 'session-comment-abc')).toBe(
      'session-comment-abc'
    );
  });
});

describe('createSessionControlPlaneMirror', () => {
  const controlPlaneSessionId = 'session-control-plane-mirror' as SessionId;
  const createMirror = () =>
    track(
      createSessionControlPlaneMirror({
        doc: new LoroDoc(),
        initialState: { session: { id: controlPlaneSessionId } },
      })
    );
  const queueItem = (task: string): MessageQueueItem =>
    ({
      task,
      userId: 'user-1',
      timestamp: '2026-09-09',
      acpSessionConfig: { prompt: task, cliType: 'builtin', agentType: 'codex' },
    }) as MessageQueueItem;

  it('removing one queued message preserves the other message', () => {
    const mirror = createMirror();
    mirror.setState((draft) => {
      draft.mq = [queueItem('first'), queueItem('second')];
    });

    const items = mirror.getState().mq ?? [];
    expect(items).toHaveLength(2);

    const removedCid = items[0]!.$cid;
    mirror.setState((draft) => {
      draft.mq = (draft.mq ?? []).filter((item) => item.$cid !== removedCid);
    });

    const remaining = mirror.getState().mq ?? [];
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.task).toBe('second');
  });

  it('round-trips coordinator workItems across control-plane snapshots without hydrating history', () => {
    const sourceDoc = new LoroDoc();
    const fullMirror = createSessionMirror(sourceDoc);
    fullMirror.setState((draft) => ({
      ...draft,
      history: [
        {
          id: 'heavy-turn-1',
          role: 'user',
          timestamp: '2026-11-24T00:00:00.000Z',
          items: [{ type: 'text', text: 'large conversation body' }],
        },
      ],
      workItems: {
        'child-impl-1': {
          id: 'child-impl-1',
          title: 'ACP submodule auth sync',
          mode: 'direct',
          externalRefs: [
            {
              kind: 'linear_issue',
              label: 'ENG-204',
              uri: 'https://linear.app/lody/issue/ENG-204',
            },
          ],
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_005_000,
        },
      },
    }));

    const controlMirror = track(
      createSessionControlPlaneMirror({
        doc: cloneSnapshot(sourceDoc),
        initialState: { session: { id: sessionId } },
      })
    );

    expect((controlMirror.getState() as Record<string, unknown>).history).toBeUndefined();
    expect(controlMirror.getState().workItems).toMatchObject({
      'child-impl-1': {
        id: 'child-impl-1',
        title: 'ACP submodule auth sync',
        mode: 'direct',
        externalRefs: [
          {
            kind: 'linear_issue',
            label: 'ENG-204',
            uri: 'https://linear.app/lody/issue/ENG-204',
          },
        ],
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_005_000,
      },
    });
  });

  it('round-trips coordinator trigger wake envelopes', () => {
    const prompt = formatBotTriggerWakePrompt({
      triggerId: 'trg_gh_1',
      pluginId: 'github',
      title: 'GitHub · LodyAI/Lody',
      summary: 'LodyAI/Lody · issue.opened',
      policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      instruction: 'Summarize new issues concisely.',
      events: [
        {
          dedupKey: 'github:LodyAI/Lody:issue.opened:42',
          eventKind: 'issue.opened',
          occurredAt: 1_700_000_020_000,
          actor: 'alice',
          title: 'Fix coordinator header spacing',
          url: 'https://github.com/LodyAI/Lody/issues/42',
          externalRefLabel: '#42',
        },
      ],
    });
    const header = parseBotTriggerWakePrompt(prompt);
    expect(header).toMatchObject({
      v: 1,
      triggerId: 'trg_gh_1',
      pluginId: 'github',
      title: 'GitHub · LodyAI/Lody',
      policyMode: 'summarize_and_notify',
      eventCount: 1,
      events: [
        {
          eventKind: 'issue.opened',
          title: 'Fix coordinator header spacing',
          label: '#42',
        },
      ],
    });
    expect(prompt).toContain('trigger.grant_delegate');
  });

  it('bounds editable tails at agent_switched notices', () => {
    const switchBoundary = [
      { id: 'u-1', role: 'user' as const },
      { id: 'a-1', role: 'assistant' as const, finished: true, acpTurnId: 'acp-turn-1' },
      {
        id: 'notice-1',
        role: 'system' as const,
        items: [
          {
            type: 'system_notice',
            name: 'agent_switched',
            meta: { toCliType: 'builtin', toAgentType: 'claude' },
          },
        ],
      },
      { id: 'u-2', role: 'user' as const },
    ];
    expect(resolveEditableTail(switchBoundary, 'u-2')).toBeNull();
    expect(
      resolveEditableTail(
        [
          { id: 'u-1', role: 'user' as const },
          { id: 'a-1', role: 'assistant' as const, finished: true, acpTurnId: 'acp-turn-1' },
          { id: 'agent-switched:u-2', role: 'system' as const },
          { id: 'u-2', role: 'user' as const },
        ],
        'u-2'
      )
    ).toBeNull();

    const postSwitchEditable = [
      ...switchBoundary,
      { id: 'a-2', role: 'assistant' as const, finished: true, acpTurnId: 'acp-turn-2' },
      { id: 'u-3', role: 'user' as const },
    ];
    expect(resolveEditableTail(postSwitchEditable, 'u-3')).toMatchObject({
      forkTurnId: 'acp-turn-2',
    });
  });

  it('validates and persists session_settled system notices through HistoryWriter', () => {
    const doc = new Loro();
    const mirror = createSessionMirror(doc);
    mirror.setState((state) => ({
      ...state,
      history: [
        {
          id: 'session-settled:parent:turn-1',
          role: 'system',
          timestamp: '2026-12-17T04:00:00.000Z',
          read: true,
          fileDiff: [],
          finished: true,
          items: [
            {
              type: 'system_notice',
              name: 'session_settled',
              meta: {
                targets: [
                  {
                    sessionId: 'child-1' as SessionId,
                    title: 'Audit PR #2799',
                    settledAt: 1797480200000,
                    deferred: true,
                  },
                ],
                sourceSession: {
                  sessionId: 'parent-1' as SessionId,
                  title: 'Orchestrator',
                },
                sourceTurnId: 'turn-1',
              },
            },
          ],
        },
      ],
    }));

    const reopened = new Loro();
    reopened.import(doc.export({ mode: 'snapshot' }));
    const reopenedMirror = createSessionMirror(reopened);
    expect(reopenedMirror.getState().history[0]?.items?.[0]).toEqual({
      type: 'system_notice',
      name: 'session_settled',
      meta: {
        targets: [
          {
            sessionId: 'child-1',
            title: 'Audit PR #2799',
            settledAt: 1797480200000,
            deferred: true,
          },
        ],
        sourceSession: {
          sessionId: 'parent-1',
          title: 'Orchestrator',
        },
        sourceTurnId: 'turn-1',
      },
    });

    expect(() =>
      reopenedMirror.setState((state) => ({
        ...state,
        history: [
          ...state.history,
          {
            id: 'session-settled:bad',
            role: 'system',
            timestamp: '2026-12-17T04:01:00.000Z',
            items: [
              {
                type: 'system_notice',
                name: 'session_settled',
                meta: { targets: [] },
              } as never,
            ],
          },
        ],
      }))
    ).toThrow();
    expect(reopenedMirror.getState().history).toHaveLength(1);
    reopenedMirror.dispose();
    mirror.dispose();
  });
});
