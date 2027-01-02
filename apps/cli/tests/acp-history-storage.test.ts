import { updateTestHistory } from './history-port-fixture';
import { describe, expect, it } from 'vitest';

import { LoroRepo } from 'loro-repo';
import { v4 as uuidv4 } from 'uuid';

import type {
  AcpSessionNotification,
  MessageContent,
  SessionHistoryInput,
  SessionId,
} from '@lody/shared';
import type { LodySubagentEvent, LodySubagentSnapshot } from 'acp-extension-core';
import { AgentClient } from '../src/agent/agent-client';
import type { SessionNotification } from '@agentclientprotocol/sdk';

import { SessionDocument } from '../src/lib/loro/doc';
import {
  appendAutonomousACPNotifications,
  appendACPNotificationsToAssistantEntry,
  type AcpAgentEditEvidence,
  type AcpStandardDiffBlockEvidence,
} from '../src/lib/acp/history';
import type { Logger } from '../src/utils/logger';
import terminalUpdates from './fixtures/acp/terminal-notifications.json';
import e2eUpdates from './fixtures/acp/e2e-notifications.json';
import kimiShellUpdates from './fixtures/acp/kimi-shell-notifications.sample.json';

const parseContents = (entry: SessionHistoryInput): MessageContent[] => {
  const rawItems = entry.items;
  return Array.isArray(rawItems) ? (rawItems as unknown as MessageContent[]) : [];
};

const findToolCall = (
  history: SessionHistoryInput[],
  toolCallId: string
): Extract<MessageContent, { type: 'tool_call' }> | null => {
  for (const entry of history) {
    for (const item of parseContents(entry)) {
      if (item.type === 'tool_call' && item.toolCallId === toolCallId) {
        return item;
      }
    }
  }
  return null;
};

const createTestLogger = (warnings: string[]): Logger => ({
  info: () => {},
  warn: (message) => {
    warnings.push(String(message));
  },
  error: () => {},
  success: () => {},
  debug: (message) => {
    warnings.push(String(message));
  },
  setLevel: () => {},
  child: () => createTestLogger(warnings),
  close: async () => {},
});

describe('session history storage (integration)', () => {
  it('keeps child edit tools independent across batches and excludes permission mirrors from edit evidence', async () => {
    const repo = await LoroRepo.create({});
    const doc = new SessionDocument(repo, uuidv4() as SessionId);
    await doc.initOffline();
    const editsSeen: AcpAgentEditEvidence[] = [];
    const ownedEdits: Array<{ owner: string | undefined; paths: string[] }> = [];
    const ownedDiffs: Array<{ owner: string | undefined; paths: string[] }> = [];
    const callbacks = {
      editCallback: (edits: readonly AcpAgentEditEvidence[], owner?: string) => {
        editsSeen.push(...edits);
        ownedEdits.push({ owner, paths: edits.map((edit) => edit.path) });
      },
      standardDiffCallback: (diffs: readonly AcpStandardDiffBlockEvidence[], owner?: string) => {
        ownedDiffs.push({ owner, paths: diffs.map((diff) => diff.path) });
      },
    };
    const snapshot: LodySubagentSnapshot = {
      state: 'running',
      parentRunId: null,
      support: { stream: ['tool'], progress: false, outputRead: 'none', cancel: false },
    };
    const child = (
      runId: string,
      payload:
        | { type: 'snapshot'; snapshot: LodySubagentSnapshot }
        | { type: 'output'; update: Extract<LodySubagentEvent, { type: 'output' }>['update'] }
    ): AcpSessionNotification => ({
      sessionId: 'root-acp',
      update: {
        sessionUpdate: 'subagent_event',
        event: { version: 1, sessionId: 'root-acp', runId, ...payload },
      },
    });
    const diffA = {
      type: 'diff' as const,
      path: '/synthetic/a.ts',
      oldText: 'before A',
      newText: 'after A',
    };
    const diffB = {
      type: 'diff' as const,
      path: '/synthetic/b.ts',
      oldText: 'before B',
      newText: 'after B',
    };
    try {
      await updateTestHistory(doc, () => [
        {
          id: 'parent-turn',
          role: 'assistant',
          items: [],
          timestamp: '2026-09-26T00:00:00.000Z',
          fileDiff: [],
        },
      ]);
      await appendACPNotificationsToAssistantEntry(
        doc,
        [
          child('run-a', { type: 'snapshot', snapshot }),
          child('run-b', { type: 'snapshot', snapshot }),
          child('run-a', {
            type: 'output',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'shared-native-id',
              title: 'Edit A',
              kind: 'edit',
              status: 'in_progress',
              content: [diffA],
            },
          }),
          child('run-b', {
            type: 'output',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'shared-native-id',
              title: 'Edit B',
              kind: 'edit',
              status: 'in_progress',
              content: [diffB],
            },
          }),
        ],
        'parent-turn',
        callbacks
      );
      expect(editsSeen).toEqual([]);
      await updateTestHistory(doc, (history) => [
        ...history,
        {
          id: 'later-turn',
          role: 'assistant',
          items: [],
          timestamp: '2026-09-26T00:00:01.000Z',
          fileDiff: [],
        },
      ]);
      // Terminal updates omit the diff/kind: each run must recover only its own
      // earlier evidence. The root consent mirror must not publish it again.
      await appendACPNotificationsToAssistantEntry(
        doc,
        [
          child('run-a', {
            type: 'output',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'shared-native-id',
              status: 'completed',
            },
          }),
          {
            sessionId: 'root-acp',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'permission-mirror-a',
              status: 'completed',
              kind: 'edit',
              content: [diffA],
              _meta: { lody: { subagentRunId: 'run-a' } },
            },
          },
        ],
        'later-turn',
        callbacks
      );
      const intermediate = await doc.sessionData.history.readAll();
      const intermediateTasks = intermediate
        .flatMap(parseContents)
        .filter((item) => item.type === 'subagent_task');
      expect(
        intermediateTasks.map((item) => ({ id: item.taskId, items: item.run?.items }))
      ).toMatchObject([
        {
          id: 'run-a',
          items: [{ type: 'tool_call', status: 'completed', locations: [{ path: diffA.path }] }],
        },
        {
          id: 'run-b',
          items: [{ type: 'tool_call', status: 'in_progress', locations: [{ path: diffB.path }] }],
        },
      ]);
      await appendACPNotificationsToAssistantEntry(
        doc,
        [
          child('run-b', {
            type: 'output',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'shared-native-id',
              status: 'completed',
            },
          }),
          child('orphan', {
            type: 'output',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'orphan-edit',
              title: 'Unowned edit',
              kind: 'edit',
              status: 'completed',
              content: [{ ...diffA, path: '/synthetic/orphan.ts' }],
            },
          }),
        ],
        'later-turn',
        callbacks
      );
      const history = await doc.sessionData.history.readAll();
      const tasks = history.flatMap(parseContents).filter((item) => item.type === 'subagent_task');
      expect(tasks.map((item) => ({ id: item.taskId, items: item.run?.items }))).toMatchObject([
        {
          id: 'run-a',
          items: [
            {
              type: 'tool_call',
              toolCallId: 'shared-native-id',
              status: 'completed',
              title: 'Edit A',
              locations: [{ path: diffA.path }],
            },
          ],
        },
        {
          id: 'run-b',
          items: [
            {
              type: 'tool_call',
              toolCallId: 'shared-native-id',
              status: 'completed',
              title: 'Edit B',
              locations: [{ path: diffB.path }],
            },
          ],
        },
      ]);
      expect(JSON.stringify(history)).not.toContain(diffA.oldText);
      expect(JSON.stringify(history)).not.toContain(diffB.newText);
      expect(editsSeen).toEqual([
        {
          path: diffA.path,
          changeType: 'update',
          contentDiff: { oldText: diffA.oldText, newText: diffA.newText },
        },
        {
          path: diffB.path,
          changeType: 'update',
          contentDiff: { oldText: diffB.oldText, newText: diffB.newText },
        },
      ]);
      expect(ownedEdits).toEqual([
        { owner: 'parent-turn', paths: [diffA.path] },
        { owner: 'parent-turn', paths: [diffB.path] },
      ]);
      expect(ownedDiffs).toEqual([
        { owner: 'parent-turn', paths: [diffA.path] },
        { owner: 'parent-turn', paths: [diffB.path] },
        { owner: 'parent-turn', paths: [diffA.path] },
        { owner: 'parent-turn', paths: [diffB.path] },
      ]);
      expect(history[0]?.items?.filter((item) => item.type === 'subagent_task')).toHaveLength(2);
      expect(history[1]?.items?.filter((item) => item.type === 'subagent_task')).toEqual([]);
    } finally {
      await repo.destroy();
    }
  });
  it('keeps every diff block for one path in a completed tool update', async () => {
    const repo = await LoroRepo.create({});
    const doc = new SessionDocument(repo, uuidv4() as SessionId);
    await doc.initOffline();
    const diffs: AcpStandardDiffBlockEvidence[][] = [];
    try {
      await updateTestHistory(doc, () => [
        {
          id: 'parent-turn',
          role: 'assistant',
          items: [],
          timestamp: '2026-12-06T00:00:00.000Z',
          fileDiff: [],
        },
      ]);
      await appendACPNotificationsToAssistantEntry(
        doc,
        [
          {
            sessionId: 'root-acp',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'multi-hunk-edit',
              title: 'Edit file',
              kind: 'edit',
              status: 'completed',
              content: [
                {
                  type: 'diff',
                  path: '/synthetic/a.ts',
                  oldText: 'first old',
                  newText: 'first new',
                },
                {
                  type: 'diff',
                  path: '/synthetic/a.ts',
                  oldText: 'second old',
                  newText: 'second new',
                },
              ],
            },
          },
        ],
        'parent-turn',
        {
          standardDiffCallback: (captured) => {
            diffs.push([...captured]);
          },
        }
      );
      expect(diffs).toEqual([
        [
          { path: '/synthetic/a.ts', oldText: 'first old', newText: 'first new' },
          { path: '/synthetic/a.ts', oldText: 'second old', newText: 'second new' },
        ],
      ]);
    } finally {
      await repo.destroy();
    }
  });
  it('persists negotiated child output through ingress and filtering without polluting the root', async () => {
    const repo = await LoroRepo.create({});
    const doc = new SessionDocument(repo, uuidv4() as SessionId);
    await doc.initOffline();
    const warnings: string[] = [];
    const queued: AcpSessionNotification[] = [];
    const client = new AgentClient({
      sessionId: doc.sessionId,
      logger: createTestLogger(warnings),
      terminalManager: {} as never,
      onUpdateMessage: (event) => queued.push(event),
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    Object.assign(client, {
      acpSessionId: 'root-acp',
      transport: {
        kind: 'v1',
        lodyCapabilities: { subagentEvents: { version: 1 } },
      },
    });
    const snapshot: LodySubagentSnapshot = {
      state: 'running',
      parentRunId: null,
      name: 'Explorer',
      support: {
        stream: ['text', 'thought', 'tool'],
        progress: true,
        outputRead: 'none',
        cancel: false,
      },
    };
    const send = (event: LodySubagentEvent) =>
      client.extNotification?.('_lody/subagents/event', event);
    const base = { version: 1 as const, sessionId: 'root-acp', runId: 'run-1' };
    const flush = async (owner: string) => {
      await appendACPNotificationsToAssistantEntry(doc, queued.splice(0), owner);
    };
    try {
      await updateTestHistory(doc, () => [
        {
          id: 'parent-turn',
          role: 'assistant',
          items: [],
          timestamp: '2026-09-26T00:00:00.000Z',
          fileDiff: [],
        },
      ]);
      await send({ ...base, type: 'snapshot', snapshot });
      await send({
        ...base,
        type: 'output',
        nativeTurnId: 'child-turn',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Inspecting ' },
        },
      });
      await flush('parent-turn');
      await updateTestHistory(doc, (history) => [
        ...history,
        {
          id: 'later-turn',
          role: 'assistant',
          items: [],
          timestamp: '2026-09-26T00:00:01.000Z',
          fileDiff: [],
        },
      ]);
      await send({
        ...base,
        type: 'output',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'files' },
        },
        nativeTurnId: 'child-turn',
      });
      await send({
        ...base,
        type: 'progress',
        progress: { lastToolName: 'Read', toolCallCount: 1 },
      });
      await send({
        ...base,
        sessionId: 'foreign',
        type: 'output',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'wrong session' },
        },
      });
      await client.extNotification?.('_lody/subagents/event', {
        ...base,
        type: 'output',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 42 } },
      });
      await send({ ...base, type: 'snapshot', snapshot: { ...snapshot, state: 'completed' } });
      await send({
        ...base,
        type: 'output',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'late output' },
        },
      });
      await flush('later-turn');
      const history = await doc.sessionData.history.readAll();
      expect(history[1]?.items).toEqual([]);
      expect(history[0]?.acpTurnId).toBeUndefined();
      expect(history[0]?.items).toEqual([
        expect.objectContaining({
          type: 'subagent_task',
          taskId: 'run-1',
          run: expect.objectContaining({
            snapshot: expect.objectContaining({ state: 'completed' }),
            progress: { lastToolName: 'Read', toolCallCount: 1 },
            items: [expect.objectContaining({ type: 'text', text: 'Inspecting files' })],
          }),
        }),
      ]);
      Object.assign(client, {
        transport: {
          kind: 'v1',
          lodyCapabilities: {},
        },
      });
      await send({ ...base, runId: 'unnegotiated', type: 'snapshot', snapshot });
      expect(queued).toEqual([]);
    } finally {
      await repo.destroy();
    }
  });
  it('allows undefined optional history fields without pre-stripping', async () => {
    const repo = await LoroRepo.create({});
    const sessionId = uuidv4() as SessionId;
    const doc = new SessionDocument(repo, sessionId);
    await doc.initOffline();

    const initialToolCall = {
      type: 'tool_call',
      toolCallId: 'call_with_undefined',
      title: 'Echo ok',
      kind: 'execute',
      status: 'pending',
      content: [
        {
          type: 'terminal_command',
          command: 'echo ok',
          args: ['ok'],
          cwd: '/tmp',
        },
      ],
      locations: [{ path: '/tmp/file.txt' }],
    } as unknown as MessageContent;

    await updateTestHistory(doc, (history) => [
      ...history,
      {
        id: 'assistant-1',
        role: 'assistant',
        items: [initialToolCall] as unknown as SessionHistoryInput['items'],
        timestamp: new Date().toISOString(),
        fileDiff: [],
      },
    ]);
    await updateTestHistory(doc, (history) => {
      const existing = findToolCall(history, 'call_with_undefined');
      if (existing) {
        existing.title = undefined;
        existing.kind = undefined;
        existing.locations = undefined;
        const command = existing.content?.[0];
        if (command?.type === 'terminal_command') {
          command.args = undefined;
          command.cwd = undefined;
        }
      }
      return history;
    });

    const history = await doc.sessionData.history.readAll();
    const toolCall = findToolCall(history, 'call_with_undefined');
    expect(toolCall).not.toBeNull();
    expect(toolCall?.locations).toBeUndefined();
    expect(toolCall?.title).toBeUndefined();

    expect(toolCall?.content).toHaveLength(1);
    const command = toolCall?.content?.[0];
    expect(command?.type).toBe('terminal_command');
    expect(command?.type === 'terminal_command' ? command.args : null).toBeUndefined();
    expect(command?.type === 'terminal_command' ? command.cwd : null).toBeUndefined();
  });

  it('should contain only one of the terminal output and record them by delta', async () => {
    const repo = await LoroRepo.create({});
    const sessionId = uuidv4() as SessionId;
    const doc = new SessionDocument(repo, sessionId);
    await doc.initOffline();
    await appendAutonomousACPNotifications(doc, terminalUpdates as SessionNotification[]);
    const history = await doc.sessionData.history.readAll();
    expect(history).toMatchObject([
      {
        id: expect.any(String),
        role: 'assistant',
        items: [
          {
            type: 'tool_call',
            toolCallId: 'call_47hqFYHbdWfeKgUeoNGnhleM',
            title:
              'Run for i in $(seq 1 200); do echo "line-$i-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; sleep 0.02; done',
            kind: 'execute',
            status: 'in_progress',
            content: [
              {
                type: 'terminal_command',
                command: '/bin/zsh',
                args: [
                  '-lc',
                  'for i in $(seq 1 200); do echo "line-$i-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; sleep 0.02; done',
                ],
                cwd: '/var/folders/x9/v95xfgsd7q77l65gphtc4vdw0000gn/T/lody-acp-history-e2e-compact',
              },
            ],
          },
        ],
        timestamp: expect.any(String),
      },
    ]);
    expect(doc.handle?.doc.export({ mode: 'snapshot' }).length).toBeLessThan(2500);
  });

  it('summarizes silent shell successes but keeps interrupted and conflicting exit diagnostics', async () => {
    const repo = await LoroRepo.create({});
    const doc = new SessionDocument(repo, uuidv4() as SessionId);
    await doc.initOffline();
    const command = 'export VAR=1; git status';
    try {
      for (const [toolCallId, rawOutput] of Object.entries({
        silent: { exit_code: 0, output: '' },
        interrupted: { exit_code: 0, signal: 'SIGTERM', output: 'interrupted' },
        conflict: { exit_code: 0, exitCode: 1, output: 'conflict' },
      })) {
        await appendAutonomousACPNotifications(doc, {
          sessionId: 'agent',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId,
            title: command,
            kind: 'execute',
            status: 'in_progress',
            _meta: { lody: { toolName: 'exec_command' } },
            rawInput: { command },
          },
        });
        await appendAutonomousACPNotifications(doc, {
          sessionId: 'agent',
          update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput },
        });
      }
      const history = await doc.sessionData.history.readAll();
      const silent = findToolCall(history, 'silent');
      expect(silent?.title).toBe('… git status');
      expect(silent?.content).toBeUndefined();
      for (const id of ['interrupted', 'conflict']) {
        expect(findToolCall(history, id)?.content).toMatchObject([
          { type: 'terminal_command', command },
          { type: 'terminal_output', output: id },
        ]);
      }
    } finally {
      await repo.destroy();
    }
  });

  describe('running tool snapshots do not accumulate in the document', () => {
    // A 32 KiB window over a build log whose start moves every update, as a
    // carriage-return progress screen or tail window does. The prefix/suffix
    // text diff cannot reuse it, so each stored snapshot would stay in the oplog.
    // Deterministic pseudo-random lines keep snapshot compression from hiding that.
    const screen = (step: number) => {
      let seed = step + 1;
      const word = () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return seed.toString(36);
      };
      return Array.from(
        { length: 512 },
        (_, line) => `[${step}:${line}] cc ${word()} ${word()} ${word()} ${word()}\r`
      )
        .join('\n')
        .padEnd(32 * 1024, '.')
        .slice(0, 32 * 1024);
    };
    const textContent = (text: string) => [
      { type: 'content' as const, content: { type: 'text' as const, text } },
    ];
    const run = async (kind: 'execute' | 'other', completion: Record<string, unknown>) => {
      const repo = await LoroRepo.create({});
      const doc = new SessionDocument(repo, uuidv4() as SessionId);
      await doc.initOffline();
      const toolCallId = `running-${kind}`;
      const updates: SessionNotification[] = [
        {
          sessionId: 'agent',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId,
            title: 'make build-pro',
            kind,
            status: 'in_progress',
          },
        },
        ...Array.from({ length: 60 }, (_, step) => ({
          sessionId: 'agent',
          update: {
            sessionUpdate: 'tool_call_update' as const,
            toolCallId,
            status: 'in_progress' as const,
            content: textContent(screen(step)),
          },
        })),
        {
          sessionId: 'agent',
          update: { sessionUpdate: 'tool_call_update', toolCallId, ...completion },
        },
      ];
      try {
        for (const update of updates) await appendAutonomousACPNotifications(doc, update);
        return {
          tool: findToolCall(await doc.sessionData.history.readAll(), toolCallId),
          snapshotBytes: doc.handle?.doc.export({ mode: 'snapshot' }).length ?? Infinity,
        };
      } finally {
        await repo.destroy();
      }
    };

    it('keeps only the bounded tail of unfenced execute output', async () => {
      const { tool, snapshotBytes } = await run('execute', { status: 'completed' });
      const output = tool?.content?.find((block) => block.type === 'terminal_output');
      expect(tool?.status).toBe('completed');
      expect(output?.type === 'terminal_output' && screen(59).endsWith(output.output)).toBe(true);
      expect(output?.type === 'terminal_output' && output.output.length).toBeLessThanOrEqual(1024);
      expect(snapshotBytes).toBeLessThan(16 * 1024);
    });

    it('bounds a failed execute call the same way', async () => {
      const { tool, snapshotBytes } = await run('execute', { status: 'failed' });
      expect(tool?.status).toBe('failed');
      expect(tool?.content?.some((block) => block.type === 'terminal_output')).toBe(true);
      expect(snapshotBytes).toBeLessThan(16 * 1024);
    });

    it('stores the last snapshot of another tool once it outgrows the running budget', async () => {
      const { tool, snapshotBytes } = await run('other', { status: 'completed' });
      expect(tool?.status).toBe('completed');
      expect(tool?.content).toEqual(textContent(screen(59)));
      expect(snapshotBytes).toBeLessThan(256 * 1024);
    });

    it('lets the completion content of another tool supersede deferred snapshots', async () => {
      const { tool, snapshotBytes } = await run('other', {
        status: 'completed',
        content: textContent('done'),
      });
      expect(tool?.content).toEqual(textContent('done'));
      expect(snapshotBytes).toBeLessThan(160 * 1024);
    });
  });

  it('should record notifications', async () => {
    const repo = await LoroRepo.create({});
    const sessionId = uuidv4() as SessionId;
    const doc = new SessionDocument(repo, sessionId);
    await doc.initOffline();
    for (const u of e2eUpdates as SessionNotification[]) {
      await appendAutonomousACPNotifications(doc, u);
    }
    const history = await doc.sessionData.history.readAll();
    console.log(JSON.stringify(history, null, 2));
    console.log(JSON.stringify(history).length);
    expect(doc.handle?.doc.export({ mode: 'snapshot' }).length).toBeLessThan(6500);
  });

  it('does not persist file contents for read/edit but still triggers editCallback', async () => {
    const repo = await LoroRepo.create({});
    const sessionId = uuidv4() as SessionId;
    const doc = new SessionDocument(repo, sessionId);
    await doc.initOffline();

    try {
      const oldSentinel = 'E2E_SENTINEL_OLD_29d01d79';
      const newSentinel = 'E2E_SENTINEL_NEW_2d5d9a7a';
      const oldText = `${oldSentinel}\nalpha\nbeta\n`;
      const newText = `${newSentinel}\nalpha\nbeta\ngamma\n`;

      const execId = 'call_exec_1';
      const readId = 'call_read_1';
      const editId = 'call_edit_1';

      const makeNotification = (update: SessionNotification['update']): SessionNotification => ({
        sessionId,
        update,
      });

      const execSnapshots = [
        'tick:1',
        ['tick:1', 'tick:2'].join('\n'),
        ['tick:1', 'tick:2', 'tick:3'].join('\n'),
      ];
      const execFinalSnapshot = execSnapshots.at(-1);
      if (!execFinalSnapshot) {
        throw new Error('Expected execSnapshots to be non-empty');
      }

      // Stream execute output using snapshot-style fenced blocks (like Codex).
      await appendAutonomousACPNotifications(doc, [
        makeNotification({
          sessionUpdate: 'tool_call',
          toolCallId: execId,
          title: 'Run streaming command',
          status: 'in_progress',
          kind: 'execute',
          rawInput: {
            command: ['/bin/bash', '-lc', 'for i in 1 2 3; do echo tick:$i; done'],
            cwd: '/tmp',
          },
        }),
      ]);

      for (const snapshot of execSnapshots) {
        await appendAutonomousACPNotifications(doc, [
          makeNotification({
            sessionUpdate: 'tool_call_update',
            toolCallId: execId,
            status: 'in_progress',
            kind: 'execute',
            content: [
              {
                type: 'content',
                content: { type: 'text', text: `\`\`\`sh\n${snapshot}\n\`\`\`\n` },
              },
            ],
          }),
        ]);
      }

      // Intermediate streaming output should not be persisted into the Loro history.
      let history = await doc.sessionData.history.readAll();
      const execToolBeforeComplete = findToolCall(history, execId);
      if (!execToolBeforeComplete) {
        throw new Error(`Expected tool_call ${execId} to exist`);
      }
      expect((execToolBeforeComplete.content ?? []).some((b) => b.type === 'terminal_output')).toBe(
        false
      );

      await appendAutonomousACPNotifications(doc, [
        makeNotification({
          sessionUpdate: 'tool_call_update',
          toolCallId: execId,
          status: 'completed',
          kind: 'execute',
          rawOutput: {
            exit_code: 0,
            aggregated_output: `${execFinalSnapshot}\n`,
            stdout: `${execFinalSnapshot}\n`,
            stderr: '',
          },
        }),
      ]);

      history = await doc.sessionData.history.readAll();
      const execTool = findToolCall(history, execId);
      if (!execTool) {
        throw new Error(`Expected tool_call ${execId} to exist`);
      }
      expect(execTool.kind).toBe('execute');

      const execBlocks = execTool.content ?? [];
      expect(execBlocks.some((b) => b.type === 'content')).toBe(false);

      const execTerminalOutputs = execBlocks.filter((b) => b.type === 'terminal_output') as Array<{
        type: 'terminal_output';
        output: string;
      }>;
      expect(execTerminalOutputs).toHaveLength(1);
      const execTerminalOutput = execTerminalOutputs[0];
      if (!execTerminalOutput) {
        throw new Error(`Expected a terminal_output block for ${execId}`);
      }
      expect(execTerminalOutput.output).toBe(`${execFinalSnapshot}\n`);

      // Read should not persist file contents.
      await appendAutonomousACPNotifications(doc, [
        makeNotification({
          sessionUpdate: 'tool_call',
          toolCallId: readId,
          title: 'Read file',
          status: 'in_progress',
          kind: 'read',
          rawInput: {
            command: ['/bin/bash', '-lc', "sed -n '1,20p' acp-history-storage.txt"],
            cwd: '/tmp',
          },
          locations: [{ path: '/tmp/acp-history-storage.txt' }],
        }),
        makeNotification({
          sessionUpdate: 'tool_call_update',
          toolCallId: readId,
          status: 'completed',
          kind: 'read',
          rawOutput: {
            exit_code: 0,
            aggregated_output: oldText,
            stdout: oldText,
            stderr: '',
          },
          content: [
            { type: 'content', content: { type: 'text', text: oldText } },
            { type: 'content', content: { type: 'text', text: oldText } },
          ],
        }),
      ]);

      history = await doc.sessionData.history.readAll();
      const readTool = findToolCall(history, readId);
      if (!readTool) {
        throw new Error(`Expected tool_call ${readId} to exist`);
      }
      expect(readTool.kind).toBe('read');
      expect(readTool.locations?.[0]?.path).toBe('/tmp/acp-history-storage.txt');

      const readTypes = new Set((readTool.content ?? []).map((b) => b.type));
      expect(readTypes.has('terminal_output')).toBe(false);
      expect(readTypes.has('content')).toBe(false);
      expect(readTypes.has('diff')).toBe(false);

      // Edit should not persist diffs, but should still trigger the callback.
      const editsSeen: Array<{ path: string; oldText: string | null; newText: string }> = [];
      await appendAutonomousACPNotifications(
        doc,
        [
          makeNotification({
            sessionUpdate: 'tool_call',
            toolCallId: editId,
            title: 'Edit file',
            status: 'in_progress',
            kind: 'edit',
          }),
          makeNotification({
            sessionUpdate: 'tool_call_update',
            toolCallId: editId,
            status: 'completed',
            kind: 'edit',
            content: [
              {
                type: 'diff',
                path: '/tmp/acp-history-storage.txt',
                oldText,
                newText,
              },
              {
                type: 'content',
                content: { type: 'text', text: 'Success. Updated the following files:\nM ...\n' },
              },
            ],
          }),
        ],
        {
          editCallback: (edits) => {
            editsSeen.push(...edits);
          },
        },
        undefined
      );

      // Hunk-level old/new text is not forwarded as file content; the edit still reports the
      // path as an update so per-turn membership survives.
      expect(editsSeen).toEqual([
        {
          path: '/tmp/acp-history-storage.txt',
          changeType: 'update',
          contentDiff: { oldText, newText },
        },
      ]);

      const newFileEditsSeen: Array<unknown> = [];
      await appendAutonomousACPNotifications(
        doc,
        [
          makeNotification({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'edit-new-file',
            status: 'completed',
            kind: 'edit',
            content: [
              {
                type: 'diff',
                path: '/tmp/new-file.txt',
                oldText: null,
                newText: 'created\n',
              },
            ],
          }),
        ],
        {
          editCallback: (edits) => {
            newFileEditsSeen.push(...edits);
          },
        },
        undefined
      );

      // A created-file diff block (oldText: null) reports an add edit; new text is read from disk.
      expect(newFileEditsSeen).toEqual([{ path: '/tmp/new-file.txt', changeType: 'add' }]);

      history = await doc.sessionData.history.readAll();
      const editTool = findToolCall(history, editId);
      if (!editTool) {
        throw new Error(`Expected tool_call ${editId} to exist`);
      }
      expect(editTool.kind).toBe('edit');
      // Even when diffs are stripped, we should keep the edited path for follow-along.
      expect(editTool.locations?.[0]?.path).toBe('/tmp/acp-history-storage.txt');

      const editTypes = new Set((editTool.content ?? []).map((b) => b.type));
      expect(editTypes.has('diff')).toBe(false);
      expect(editTypes.has('content')).toBe(false);

      // Ensure sentinels are not persisted anywhere in history payloads.
      const historyJson = JSON.stringify(history);
      expect(historyJson.includes(oldSentinel)).toBe(false);
      expect(historyJson.includes(newSentinel)).toBe(false);
    } finally {
      await repo.destroy();
    }
  });

  it('extracts terminal_command and terminal_output from Kimi shell notifications', async () => {
    const repo = await LoroRepo.create({});
    const sessionId = uuidv4() as SessionId;
    const doc = new SessionDocument(repo, sessionId);
    await doc.initOffline();
    await appendAutonomousACPNotifications(doc, kimiShellUpdates as SessionNotification[]);
    const history = await doc.sessionData.history.readAll();

    // First tool call: successful shell command
    const tool1 = findToolCall(history, 'kimi-session-sample/tool_shell_1');
    expect(tool1).not.toBeNull();
    expect(tool1!.title).toBe('Shell: echo hello');
    expect(tool1!.status).toBe('completed');

    const tool1Blocks = tool1!.content ?? [];
    const tool1Types = tool1Blocks.map((b) => b.type);
    expect(tool1Types).toContain('terminal_command');
    expect(tool1Types).toContain('terminal_output');

    const cmdBlock = tool1Blocks.find((b) => b.type === 'terminal_command');
    expect(cmdBlock).toBeDefined();
    if (cmdBlock?.type === 'terminal_command') {
      expect(cmdBlock.command).toBe('echo hello world');
    }

    const outBlock = tool1Blocks.find((b) => b.type === 'terminal_output');
    expect(outBlock).toBeDefined();
    if (outBlock?.type === 'terminal_output') {
      expect(outBlock.output).toContain('hello world');
    }

    // The plain text content block that duplicates the terminal output should be deduped.
    const contentBlocks = tool1Blocks.filter(
      (b) =>
        b.type === 'content' &&
        'content' in b &&
        b.content.type === 'text' &&
        b.content.text.trim().length > 0
    );
    expect(contentBlocks).toHaveLength(0);

    // Second tool call: failed shell command
    const tool2 = findToolCall(history, 'kimi-session-sample/tool_shell_2');
    expect(tool2).not.toBeNull();
    expect(tool2!.title).toBe('Shell: ls -la');
    expect(tool2!.status).toBe('failed');

    const tool2Blocks = tool2!.content ?? [];
    const tool2Types = tool2Blocks.map((b) => b.type);
    expect(tool2Types).toContain('terminal_command');
    expect(tool2Types).toContain('terminal_output');

    const cmd2Block = tool2Blocks.find((b) => b.type === 'terminal_command');
    if (cmd2Block?.type === 'terminal_command') {
      expect(cmd2Block.command).toBe('ls -la /tmp');
    }

    const out2Block = tool2Blocks.find((b) => b.type === 'terminal_output');
    if (out2Block?.type === 'terminal_output') {
      expect(out2Block.output).toContain('Permission denied');
    }

    // Agent message chunk should also be in history
    const textItems = history.flatMap((h) => parseContents(h).filter((c) => c.type === 'text'));
    expect(textItems.some((t) => t.type === 'text' && t.text.includes('successfully'))).toBe(true);

    // === ReadFile: kind="read", locations with path, file contents stripped ===
    const readTool = findToolCall(history, 'kimi-session-sample/tool_read_1');
    expect(readTool).not.toBeNull();
    expect(readTool!.title).toBe('ReadFile: test.txt');
    expect(readTool!.kind).toBe('read');
    expect(readTool!.status).toBe('completed');
    expect(readTool!.locations).toBeDefined();
    expect(readTool!.locations![0]!.path).toBe('test.txt');
    // File contents should be stripped for read tools (no content/terminal_output blocks)
    const readBlocks = readTool!.content ?? [];
    const readBlockTypes = readBlocks.map((b) => b.type);
    expect(readBlockTypes).not.toContain('terminal_output');
    // No content block with full file text should survive
    const readContentBlocks = readBlocks.filter(
      (b) =>
        b.type === 'content' &&
        'content' in b &&
        b.content.type === 'text' &&
        b.content.text.includes('Hello World')
    );
    expect(readContentBlocks).toHaveLength(0);

    // === StrReplaceFile: kind="edit", locations from diff, diff stripped ===
    const editTool = findToolCall(history, 'kimi-session-sample/tool_edit_1');
    expect(editTool).not.toBeNull();
    expect(editTool!.title).toBe('StrReplaceFile: test.txt');
    expect(editTool!.kind).toBe('edit');
    expect(editTool!.status).toBe('completed');
    expect(editTool!.locations).toBeDefined();
    expect(editTool!.locations![0]!.path).toBe('/project/test.txt');
    // Diff blocks should be stripped for edit tools
    const editBlocks = editTool!.content ?? [];
    const editBlockTypes = editBlocks.map((b) => b.type);
    expect(editBlockTypes).not.toContain('diff');
    expect(editBlockTypes).not.toContain('content');
  });

  it('logs diagnostics and drops invalid agent text chunks', async () => {
    const repo = await LoroRepo.create({});
    const sessionId = uuidv4() as SessionId;
    const doc = new SessionDocument(repo, sessionId);
    await doc.initOffline();

    const warnings: string[] = [];
    const logger = createTestLogger(warnings);

    const invalidNotification = {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: undefined },
      },
    } as unknown as SessionNotification;

    await appendAutonomousACPNotifications(doc, [invalidNotification], { logger }, undefined);

    const history = await doc.sessionData.history.readAll();
    expect(history.length).toBe(0);
    expect(warnings.length).toBe(1);
  });
  it('compacts subagent_event execute terminal snapshots and isolates state from colliding root toolCallIds', async () => {
    const repo = await LoroRepo.create({});
    const doc = new SessionDocument(repo, uuidv4() as SessionId);
    await doc.initOffline();

    const snapshot: LodySubagentSnapshot = {
      state: 'running',
      parentRunId: null,
      support: { stream: ['tool'], progress: false, outputRead: 'none', cancel: false },
    };
    const subagentUpdate = (
      runId: string,
      payload:
        | { type: 'snapshot'; snapshot: LodySubagentSnapshot }
        | { type: 'output'; update: Extract<LodySubagentEvent, { type: 'output' }>['update'] }
    ): AcpSessionNotification => ({
      sessionId: 'agent',
      update: {
        sessionUpdate: 'subagent_event',
        event: { version: 1, sessionId: 'agent', runId, ...payload },
      },
    });
    const screen = (step: number) => `sub-step-${step}:${'z'.repeat(64 * 1024)}`;

    try {
      await updateTestHistory(doc, () => [
        {
          id: 'parent-turn',
          role: 'assistant',
          items: [],
          timestamp: '2026-09-26T00:00:00.000Z',
          fileDiff: [],
        },
      ]);
      await appendACPNotificationsToAssistantEntry(
        doc,
        [
          {
            sessionId: 'agent',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'shared-exec',
              title: 'Root shell',
              kind: 'execute',
              status: 'in_progress',
            },
          },
          {
            sessionId: 'agent',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'shared-exec',
              status: 'in_progress',
              content: [{ type: 'content', content: { type: 'text', text: 'ROOT_ONLY_OUTPUT' } }],
            },
          },
          subagentUpdate('run-exec', { type: 'snapshot', snapshot }),
          subagentUpdate('run-exec', {
            type: 'output',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'shared-exec',
              title: 'Child shell',
              kind: 'execute',
              status: 'in_progress',
              content: [{ type: 'content', content: { type: 'text', text: screen(0) } }],
            },
          }),
        ],
        'parent-turn'
      );

      for (let step = 1; step < 30; step += 1) {
        await appendACPNotificationsToAssistantEntry(
          doc,
          subagentUpdate('run-exec', {
            type: 'output',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'shared-exec',
              status: 'in_progress',
              content: [{ type: 'content', content: { type: 'text', text: screen(step) } }],
            },
          }),
          'parent-turn'
        );
      }

      await appendACPNotificationsToAssistantEntry(
        doc,
        [
          subagentUpdate('run-exec', {
            type: 'output',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'shared-exec',
              status: 'completed',
              rawOutput: { exit_code: 0, output: `${screen(29)}\nSUBAGENT_FINAL` },
            },
          }),
          {
            sessionId: 'agent',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'shared-exec',
              status: 'completed',
            },
          },
        ],
        'parent-turn'
      );

      const history = await doc.sessionData.history.readAll();
      const rootTool = findToolCall(history, 'shared-exec');
      const rootOutput = rootTool?.content?.find((block) => block.type === 'terminal_output');
      expect(rootOutput?.type === 'terminal_output' && rootOutput.output).toBe('ROOT_ONLY_OUTPUT');

      const subagentItem = history
        .flatMap((entry) => parseContents(entry))
        .find(
          (item): item is Extract<MessageContent, { type: 'subagent_task' }> =>
            item.type === 'subagent_task' && item.taskId === 'run-exec'
        );
      const childTool = subagentItem?.run?.items.find(
        (item): item is Extract<typeof item, { type: 'tool_call' }> =>
          item.type === 'tool_call' && item.toolCallId === 'shared-exec'
      );
      const childOutput = childTool?.content?.find((block) => block.type === 'terminal_output');
      expect(childTool?.status).toBe('completed');
      expect(
        childOutput?.type === 'terminal_output' && childOutput.output.endsWith('SUBAGENT_FINAL')
      ).toBe(true);
      expect(childOutput?.type === 'terminal_output' && childOutput.output).not.toContain(
        'ROOT_ONLY_OUTPUT'
      );
      expect(
        childOutput?.type === 'terminal_output' && childOutput.output.length
      ).toBeLessThanOrEqual(1024);
      expect(doc.handle?.doc.export({ mode: 'snapshot' }).length).toBeLessThan(16 * 1024);
    } finally {
      await repo.destroy();
    }
  });

  it('defers and caps oversized running other-kind content inside subagent_event and initial tool_call', async () => {
    const repo = await LoroRepo.create({});
    const doc = new SessionDocument(repo, uuidv4() as SessionId);
    await doc.initOffline();

    const snapshot: LodySubagentSnapshot = {
      state: 'running',
      parentRunId: null,
      support: { stream: ['tool'], progress: false, outputRead: 'none', cancel: false },
    };
    const subagentUpdate = (
      payload:
        | { type: 'snapshot'; snapshot: LodySubagentSnapshot }
        | { type: 'output'; update: Extract<LodySubagentEvent, { type: 'output' }>['update'] }
    ): AcpSessionNotification => ({
      sessionId: 'agent',
      update: {
        sessionUpdate: 'subagent_event',
        event: { version: 1, sessionId: 'agent', runId: 'run-other', ...payload },
      },
    });
    const hugeChunk = (label: string) => `${label}:${'m'.repeat(400 * 1024)}:end`;

    try {
      await updateTestHistory(doc, () => [
        {
          id: 'parent-turn',
          role: 'assistant',
          items: [],
          timestamp: '2026-09-26T00:00:00.000Z',
          fileDiff: [],
        },
      ]);
      // Root initial tool_call carrying >256 KiB text while running.
      await appendACPNotificationsToAssistantEntry(
        doc,
        [
          {
            sessionId: 'agent',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'root-initial-huge',
              title: 'Huge initial',
              kind: 'other',
              status: 'in_progress',
              content: [{ type: 'content', content: { type: 'text', text: hugeChunk('root') } }],
            },
          },
          subagentUpdate({ type: 'snapshot', snapshot }),
          subagentUpdate({
            type: 'output',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'sub-other',
              title: 'Sub other',
              kind: 'other',
              status: 'in_progress',
            },
          }),
        ],
        'parent-turn'
      );

      for (let i = 0; i < 15; i += 1) {
        await appendACPNotificationsToAssistantEntry(
          doc,
          subagentUpdate({
            type: 'output',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'sub-other',
              status: 'in_progress',
              content: [
                { type: 'content', content: { type: 'text', text: hugeChunk(`sub-${i}`) } },
                {
                  type: 'content',
                  content: { type: 'image', data: 'iVBOR', mimeType: 'image/png' },
                },
              ],
            },
          }),
          'parent-turn'
        );
      }

      await appendACPNotificationsToAssistantEntry(
        doc,
        [
          {
            sessionId: 'agent',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'root-initial-huge',
              status: 'completed',
            },
          },
          subagentUpdate({
            type: 'output',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'sub-other',
              status: 'completed',
            },
          }),
        ],
        'parent-turn'
      );

      const history = await doc.sessionData.history.readAll();
      const rootTool = findToolCall(history, 'root-initial-huge');
      const rootBlock = rootTool?.content?.[0];
      expect(rootBlock?.type).toBe('content');
      if (
        rootBlock?.type === 'content' &&
        'content' in rootBlock &&
        rootBlock.content.type === 'text'
      ) {
        expect(rootBlock.content.text).toContain('[truncated');
        expect(Buffer.byteLength(rootBlock.content.text, 'utf8')).toBeLessThanOrEqual(256 * 1024);
      }

      const subagentItem = history
        .flatMap((entry) => parseContents(entry))
        .find(
          (item): item is Extract<MessageContent, { type: 'subagent_task' }> =>
            item.type === 'subagent_task' && item.taskId === 'run-other'
        );
      const subTool = subagentItem?.run?.items.find(
        (item): item is Extract<typeof item, { type: 'tool_call' }> =>
          item.type === 'tool_call' && item.toolCallId === 'sub-other'
      );
      // The image's bytes never reach history; only its "not saved" marker remains.
      expect(subTool?.content).toHaveLength(2);
      expect(subTool?.content?.[1]).toEqual({
        type: 'content',
        content: {
          type: 'image',
          data: '',
          mimeType: 'image/png',
          _meta: { lody: { imageOmitted: true } },
        },
      });
      const subBlock = subTool?.content?.[0];
      if (
        subBlock?.type === 'content' &&
        'content' in subBlock &&
        subBlock.content.type === 'text'
      ) {
        expect(subBlock.content.text.startsWith('sub-14:')).toBe(true);
        expect(Buffer.byteLength(subBlock.content.text, 'utf8')).toBeLessThanOrEqual(256 * 1024);
      }

      expect(doc.handle?.doc.export({ mode: 'snapshot' }).length).toBeLessThan(600 * 1024);
    } finally {
      await repo.destroy();
    }
  });
});
