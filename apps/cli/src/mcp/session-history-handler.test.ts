import { describe, expect, it } from 'vitest';
import { Loro } from 'loro-crdt';
import { createLoroSessionData, type SessionId, type SessionTurn } from '@lody/shared/session-data';
import { assistantOutputPreview, assistantOutputText } from '@/orchestration/coordinator-model';
import {
  HISTORY_OUTPUT_PREVIEW_MAX_BYTES,
  historyOperationCompletion,
} from '@/orchestration/output-preview';
import { buildSessionHistoryForReader, readSessionHistoryTurn } from './session-history-handler';

// The production composition (`pageVisibleTranscript` + the real transcript
// formatter + `buildSessionHistoryPage`) over a real Loro page reader. Only the
// MCP auth/workspace/manager wiring is not exercised here.

const sessionId = 'synthetic-mcp-session' as SessionId;
const TURN_TEXT = 'x'.repeat(60_000);

const turn = (id: string): SessionTurn => ({
  id,
  role: 'assistant',
  timestamp: '2026-01-01T00:00:00.000Z',
  items: [{ type: 'text', text: TURN_TEXT }],
  fileDiff: [],
});

const indicesOf = (items: Array<Record<string, unknown>>): number[] =>
  items.map((item) => item.index as number);

describe('MCP session_history production composition', () => {
  it('keeps byte-cap-trimmed entries reachable through nextCursor', async () => {
    const doc = new Loro();
    const data = createLoroSessionData({ sessionId, doc });
    for (let index = 0; index < 3; index += 1) {
      await data.commands.appendTurn(turn(`a${index}`));
    }

    const page = await buildSessionHistoryForReader({
      sessionId,
      history: data.history,
      limit: 10,
      maxBytes: 128 * 1024,
    });
    // Three 60,000-char turns cannot fit the byte cap; the oldest is dropped
    // from the page and must still be advertised.
    expect(indicesOf(page.items)).toEqual([1, 2]);
    expect(typeof page.nextCursor).toBe('string');

    const older = await buildSessionHistoryForReader({
      sessionId,
      history: data.history,
      limit: 10,
      cursor: page.nextCursor,
      maxBytes: 128 * 1024,
    });
    expect(indicesOf(older.items)).toEqual([0]);
  });

  it('resumes a byte-cap-trimmed forward page at the first dropped entry', async () => {
    const doc = new Loro();
    const data = createLoroSessionData({ sessionId, doc });
    for (let index = 0; index < 3; index += 1) {
      await data.commands.appendTurn(turn(`f${index}`));
    }
    const page = await buildSessionHistoryForReader({
      sessionId,
      history: data.history,
      limit: 10,
      direction: 'forward',
      maxBytes: 128 * 1024,
    });
    expect(indicesOf(page.items)).toEqual([0, 1]);
    const next = await buildSessionHistoryForReader({
      sessionId,
      history: data.history,
      limit: 10,
      direction: 'forward',
      cursor: page.nextCursor,
      maxBytes: 128 * 1024,
    });
    expect(indicesOf(next.items)).toEqual([2]);
  });

  it('returns the newest displayable page without a cursor when everything fits', async () => {
    const doc = new Loro();
    const data = createLoroSessionData({ sessionId, doc });
    for (let index = 0; index < 2; index += 1) {
      await data.commands.appendTurn(turn(`b${index}`));
    }
    const page = await buildSessionHistoryForReader({
      sessionId,
      history: data.history,
      limit: 10,
      maxBytes: 128 * 1024,
    });
    expect(indicesOf(page.items)).toEqual([0, 1]);
    expect(page.nextCursor).toBeUndefined();
  });

  const conversation = async () => {
    const doc = new Loro();
    const data = createLoroSessionData({ sessionId, doc });
    const append = (id: string, role: 'user' | 'assistant', minute: number, text: string) =>
      data.commands.appendTurn({
        id,
        role,
        timestamp: `2026-01-01T00:0${minute}:00.000Z`,
        items: [{ type: 'text', text }],
        fileDiff: [],
      });
    await append('u0', 'user', 0, 'first instruction');
    await append('a0', 'assistant', 1, 'first summary');
    await append('u1', 'user', 2, 'second instruction');
    await append('a1', 'assistant', 3, 'second summary');
    return { data, append };
  };
  const read = (
    data: Awaited<ReturnType<typeof conversation>>['data'],
    options: Partial<Parameters<typeof buildSessionHistoryForReader>[0]> = {}
  ) =>
    buildSessionHistoryForReader({
      sessionId,
      history: data.history,
      limit: 10,
      maxBytes: 128 * 1024,
      ...options,
    });
  const texts = (items: Array<Record<string, unknown>>) => items.map((item) => item.text);

  it('reads forward and resumes from its cursor after later turns are appended', async () => {
    const { data, append } = await conversation();
    const first = await read(data, { direction: 'forward', limit: 3 });
    expect(texts(first.items)).toEqual([
      'first instruction',
      'first summary',
      'second instruction',
    ]);

    const second = await read(data, { direction: 'forward', cursor: first.nextCursor });
    expect(texts(second.items)).toEqual(['second summary']);

    await append('u2', 'user', 4, 'third instruction');
    const resumed = await read(data, { direction: 'forward', cursor: second.nextCursor });
    expect(texts(resumed.items)).toEqual(['third instruction']);
  });

  it('marks a failed turn and its notice reason without matching text', async () => {
    const doc = new Loro();
    const data = createLoroSessionData({ sessionId, doc });
    await data.commands.appendTurn({
      id: 'u-failed',
      role: 'user',
      timestamp: '2026-01-01T00:00:00.000Z',
      status: 'failed',
      items: [{ type: 'text', text: 'do the work' }],
      fileDiff: [],
    });
    await data.commands.appendTurn({
      id: 'notice-failed',
      role: 'system',
      timestamp: '2026-01-01T00:00:01.000Z',
      items: [
        {
          type: 'system_notice',
          name: 'chat_failed',
          meta: {
            reason: 'acp_upstream_api_error',
            message: "You've hit your 5-hour limit · resets 6am (UTC)",
          },
        },
      ],
      fileDiff: [],
    });
    await data.commands.appendTurn({
      id: 'u-next',
      role: 'user',
      timestamp: '2026-01-01T00:01:00.000Z',
      items: [{ type: 'text', text: 'next instruction' }],
      fileDiff: [],
    });

    const page = await buildSessionHistoryForReader({
      sessionId,
      history: data.history,
      limit: 10,
      maxBytes: 128 * 1024,
    });
    expect(page.items).toContainEqual(
      expect.objectContaining({
        id: 'u-failed',
        text: 'do the work',
        isError: true,
        errorReason: 'usage_limit',
      })
    );
    expect(page.items).toContainEqual(expect.objectContaining({ id: 'u-next' }));
    expect(page.items.find((item) => item.id === 'u-next')).not.toHaveProperty('isError');
  });

  it('rejects a cursor issued for the other direction', async () => {
    const { data } = await conversation();
    const backward = await read(data, { limit: 1 });
    await expect(
      read(data, { direction: 'forward', cursor: backward.nextCursor })
    ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
  });

  it('filters by role and time, and truncates text without dropping entries', async () => {
    const { data } = await conversation();
    expect(texts((await read(data, { role: 'assistant', limit: 1 })).items)).toEqual([
      'second summary',
    ]);
    expect(
      texts(
        (
          await read(data, {
            role: 'user',
            since: '2026-01-01T00:02:00.000Z',
            direction: 'forward',
          })
        ).items
      )
    ).toEqual(['second instruction']);
    expect((await read(data, { role: 'user', maxChars: 5 })).items).toEqual([
      expect.objectContaining({ text: 'first', truncated: true, originalChars: 17 }),
      expect.objectContaining({ text: 'secon', truncated: true, originalChars: 18 }),
    ]);
  });

  it('pages a real Roost backend backward and forward with cursor v2, byte-cap trim, and failure notices', async () => {
    const [
      { mkdtemp, rm },
      { tmpdir },
      { join },
      { installRoostNodeSessionBackend },
      { createSessionBackend },
      { SessionDocument },
      { LoroRepo },
      { getSessionRoomId, SessionStatusFactory },
    ] = await Promise.all([
      import('node:fs/promises'),
      import('node:os'),
      import('node:path'),
      import('../session/roost-node-session'),
      import('../session/session-backend'),
      import('../lib/loro/doc'),
      import('loro-repo'),
      import('@lody/shared'),
    ]);
    const directory = await mkdtemp(join(tmpdir(), 'lody-mcp-roost-cursor-v2-'));
    const roostSessionId = 'synthetic-roost-mcp' as SessionId;
    installRoostNodeSessionBackend({ dbPath: join(directory, 'history.db') });
    const repo = await LoroRepo.create({});
    try {
      await repo.upsertDocMeta(getSessionRoomId(roostSessionId), {
        id: roostSessionId,
        historyBackend: 'roost',
        userId: 'test-user',
        machineId: 'test-machine',
        status: SessionStatusFactory.idle(),
      });
      const doc = new SessionDocument(repo, roostSessionId, async () => {});
      doc.handle = await repo.openPersistedDoc(getSessionRoomId(roostSessionId));
      doc.composeSessionData(doc.handle.doc, undefined, { historyBackend: 'roost' });
      const backend = await createSessionBackend(doc, { historyBackend: 'roost' });

      await backend.appendHistoryTurn({
        id: 'ru-0',
        role: 'user',
        status: 'failed',
        timestamp: '2026-01-01T00:00:00.000Z',
        items: [{ type: 'text', text: TURN_TEXT }],
        fileDiff: [],
      });
      await backend.appendHistoryTurn({
        id: 'rn-0',
        role: 'system',
        timestamp: '2026-01-01T00:00:01.000Z',
        items: [
          {
            type: 'system_notice',
            name: 'chat_failed',
            meta: {
              reason: 'acp_upstream_api_error',
              message: "You've hit your 5-hour limit · resets 6am (UTC)",
            },
          },
        ],
        fileDiff: [],
      });
      await backend.appendHistoryTurn({
        id: 'ra-1',
        role: 'assistant',
        timestamp: '2026-01-01T00:00:02.000Z',
        items: [{ type: 'text', text: TURN_TEXT }],
        fileDiff: [],
      });
      await backend.appendHistoryTurn({
        id: 'ra-2',
        role: 'assistant',
        timestamp: '2026-01-01T00:00:03.000Z',
        items: [{ type: 'text', text: TURN_TEXT }],
        fileDiff: [],
      });
      await backend.flushLocalWrites();

      const back1 = await buildSessionHistoryForReader({
        sessionId: roostSessionId,
        history: backend.history,
        limit: 10,
        maxBytes: 128 * 1024,
      });
      expect(back1.items.map((item) => item.id)).toEqual(['ra-1', 'ra-2']);
      expect(typeof back1.nextCursor).toBe('string');

      const back2 = await buildSessionHistoryForReader({
        sessionId: roostSessionId,
        history: backend.history,
        limit: 10,
        cursor: back1.nextCursor,
        maxBytes: 128 * 1024,
      });
      expect(back2.items).toEqual([
        expect.objectContaining({
          id: 'ru-0',
          isError: true,
          errorReason: 'usage_limit',
        }),
      ]);
      expect(back2.nextCursor).toBeUndefined();

      const fwd1 = await buildSessionHistoryForReader({
        sessionId: roostSessionId,
        history: backend.history,
        limit: 2,
        direction: 'forward',
        maxBytes: 128 * 1024,
      });
      expect(fwd1.items.map((item) => item.id)).toEqual(['ru-0', 'ra-1']);
      expect(fwd1.items[0]).toMatchObject({ isError: true, errorReason: 'usage_limit' });
      expect(typeof fwd1.nextCursor).toBe('string');

      const fwd2 = await buildSessionHistoryForReader({
        sessionId: roostSessionId,
        history: backend.history,
        limit: 2,
        direction: 'forward',
        cursor: fwd1.nextCursor,
        maxBytes: 128 * 1024,
      });
      expect(fwd2.items.map((item) => item.id)).toEqual(['ra-2']);

      await doc.destroy({ preserveStatus: true });
    } finally {
      await repo.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('MCP session_history by turnId', () => {
  const agentAuthor = (source: string) => ({
    v: 1 as const,
    kind: 'agent' as const,
    sessionId: source,
    turnId: 'turn-1',
    agentConfigId: 'config-1',
    cliType: 'builtin' as const,
    agentType: 'claude',
    name: 'Claude Code',
    role: { id: 'role-1', revision: 1, name: 'Reviewer', emoji: 'R' },
    model: { id: 'model-1', name: 'Synthetic Model', source: 'runtime' as const },
    reasoningEffort: 'high',
  });

  const reviewTurn = (text: string): SessionTurn => ({
    id: 'assistant:turn-1',
    role: 'assistant',
    timestamp: '2026-01-01T00:00:00.000Z',
    author: agentAuthor(sessionId),
    items: [
      { type: 'text', text: Array.from(text).slice(0, 9_000).join('') },
      {
        type: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read file',
        kind: 'read',
        status: 'completed',
      },
      { type: 'text', text: Array.from(text).slice(9_000).join('') },
    ],
    fileDiff: [],
  });

  it('continues an Operation output preview with exactly the omitted text', async () => {
    const data = createLoroSessionData({ sessionId, doc: new Loro() });
    const review = Array.from({ length: 1_500 }, (_, index) => `P${index} finding 🚀 detail.`).join(
      '\n'
    );
    await data.commands.appendTurn(reviewTurn(review));
    const read = await data.history.readTurn('assistant:turn-1');
    if (read.state !== 'ready') throw new Error('turn not readable');
    const full = Array.from(assistantOutputText(read.turn) ?? '');
    const preview = assistantOutputPreview(read.turn, { sessionId, turnId: 'assistant:turn-1' });
    if (!preview?.omitted || !preview.continue) throw new Error('expected a truncated preview');
    expect(Object.keys(preview)).toEqual([
      'truncated',
      'totalChars',
      'omitted',
      'continue',
      'text',
    ]);
    expect(preview).toMatchObject({
      totalChars: full.length,
      continue: { sessionId, turnId: 'assistant:turn-1', offset: preview.omitted.from },
    });

    const missing = preview.omitted.to - preview.omitted.from;
    const chunks: string[] = [];
    let offset: number | undefined = preview.continue.offset;
    while (offset !== undefined && offset < preview.omitted.to) {
      const reply = await readSessionHistoryTurn({
        sessionId,
        history: data.history,
        turnId: preview.continue.turnId,
        offset,
        maxChars: Math.min(4_000, preview.omitted.to - offset),
        maxBytes: 128 * 1024,
      });
      expect(reply.item).toMatchObject({ totalChars: full.length, offset });
      chunks.push(reply.item.text as string);
      offset = reply.item.nextOffset as number | undefined;
    }
    const restored = chunks.join('');
    expect(Array.from(restored)).toHaveLength(missing);
    const [head, tail] = preview.text.split('\n…\n');
    expect(`${head}${restored}${tail}`).toBe(full.join(''));
  });

  it('bounds one entry by bytes, compacts its author and rejects unknown ids', async () => {
    const data = createLoroSessionData({ sessionId, doc: new Loro() });
    await data.commands.appendTurn(reviewTurn('🚀'.repeat(60_000)));
    await data.commands.appendTurn({
      id: 'user-2',
      role: 'user',
      timestamp: '2026-01-01T00:01:00.000Z',
      author: agentAuthor('source-session'),
      items: [{ type: 'text', text: 'follow up' }],
      fileDiff: [],
    });
    const wide = await readSessionHistoryTurn({
      sessionId,
      history: data.history,
      turnId: 'assistant:turn-1',
      maxChars: 60_000,
      maxBytes: 128 * 1024,
    });
    expect(Buffer.byteLength(JSON.stringify(wide), 'utf8')).toBeLessThanOrEqual(128 * 1024);
    expect(wide.item).toMatchObject({ offset: 0, totalChars: 60_002 });
    expect(wide.item.nextOffset).toBe(Array.from(wide.item.text as string).length);
    expect(wide.item.author).toEqual({
      kind: 'agent',
      name: 'Claude Code',
      role: 'Reviewer',
      model: 'Synthetic Model',
    });
    const relayed = await readSessionHistoryTurn({
      sessionId,
      history: data.history,
      turnId: 'user-2',
      maxBytes: 128 * 1024,
    });
    expect(relayed.item).toMatchObject({
      text: 'follow up',
      totalChars: 9,
      author: { kind: 'agent', sessionId: 'source-session', turnId: 'turn-1' },
    });
    expect(relayed.item).not.toHaveProperty('nextOffset');
    const verbose = await readSessionHistoryTurn({
      sessionId,
      history: data.history,
      turnId: 'user-2',
      maxBytes: 128 * 1024,
      verbose: true,
    });
    expect(verbose.item.author).toEqual(agentAuthor('source-session'));
    const page = await buildSessionHistoryForReader({
      sessionId,
      history: data.history,
      limit: 1,
      maxBytes: 128 * 1024,
    });
    expect(page.items[0]?.author).toEqual({
      kind: 'agent',
      name: 'Claude Code',
      role: 'Reviewer',
      model: 'Synthetic Model',
      sessionId: 'source-session',
      turnId: 'turn-1',
    });
    await expect(
      readSessionHistoryTurn({
        sessionId,
        history: data.history,
        turnId: 'assistant:missing',
        maxBytes: 128 * 1024,
      })
    ).rejects.toMatchObject({ code: 'TURN_NOT_FOUND', retryable: false });
  });

  it('keeps an ~11k-char mixed Chinese/code review untruncated in 8K-token preview while bounding its Loro history copy', async () => {
    const chineseReview = Array.from(
      { length: 220 },
      (_, i) => `第${i}条评估：检查 \`deviceId\` 边界与 RCE 隔离策略，保持 local-first 可用性。`
    ).join('\n');
    expect(chineseReview.length).toBeGreaterThan(9_000);
    expect(Buffer.byteLength(chineseReview, 'utf8')).toBeGreaterThan(16 * 1024);

    const preview = assistantOutputPreview(
      { items: [{ type: 'text', text: chineseReview }] },
      { sessionId, turnId: 'assistant:cn-review' }
    );
    expect(preview).toEqual({ text: chineseReview });
    expect(preview?.truncated).toBeUndefined();

    const historyCopy = historyOperationCompletion({
      type: 'result',
      value: {
        items: [
          {
            status: 'succeeded',
            target: { sessionId, userTurnId: 'turn-cn' },
            assistantTurnId: 'assistant:cn-review',
            output: preview,
          },
        ],
      },
    });
    if (historyCopy.type !== 'result') throw new Error('expected result');
    const item = historyCopy.value.items[0];
    if (item?.status !== 'succeeded' || !item.output) throw new Error('expected succeeded output');
    expect(item.output.truncated).toBe(true);
    expect(Buffer.byteLength(item.output.text, 'utf8')).toBeLessThanOrEqual(
      HISTORY_OUTPUT_PREVIEW_MAX_BYTES
    );
  });

  it('summarizes system operation_completion rows, trims by maxTokens, and formats compact text', async () => {
    const doc = new Loro();
    const data = createLoroSessionData({ sessionId, doc });
    await data.commands.appendTurn({
      id: 'sys-completion',
      role: 'system',
      timestamp: '2026-01-01T00:00:00.000Z',
      items: [
        {
          type: 'operation_completion',
          deliveryId: 'op:1',
          operationId: 'op-review-1',
          operationKind: 'session_create_many',
          completion: {
            type: 'result',
            value: {
              items: [
                {
                  status: 'succeeded',
                  label: 'opus',
                  target: { sessionId: 'child-1' as SessionId, userTurnId: 't1' },
                  assistantTurnId: 'a1',
                  output: { text: 'huge payload '.repeat(2_000) },
                },
              ],
            },
          },
        },
      ],
      fileDiff: [],
    });
    await data.commands.appendTurn({
      id: 'a-long-1',
      role: 'assistant',
      timestamp: '2026-01-01T00:01:00.000Z',
      items: [{ type: 'text', text: '架构结论一：'.repeat(300) }],
      fileDiff: [],
    });
    await data.commands.appendTurn({
      id: 'a-long-2',
      role: 'assistant',
      timestamp: '2026-01-01T00:02:00.000Z',
      items: [{ type: 'text', text: '架构结论二：'.repeat(300) }],
      fileDiff: [],
    });

    const fullPage = await buildSessionHistoryForReader({
      sessionId,
      history: data.history,
      limit: 10,
      maxBytes: 128 * 1024,
    });
    const sysEntry = fullPage.items.find((item) => item.id === 'sys-completion');
    expect(String(sysEntry?.text)).toContain('[operation_completion op-review-1');
    expect(String(sysEntry?.text)).toContain('1 succeeded');
    expect(String(sysEntry?.text)).not.toContain('huge payload');

    const tokenCapped = await buildSessionHistoryForReader({
      sessionId,
      history: data.history,
      limit: 10,
      maxBytes: 128 * 1024,
      maxTokens: 2_500,
    });
    expect(tokenCapped.items.map((item) => item.id)).toEqual(['a-long-2']);
    expect(typeof tokenCapped.nextCursor).toBe('string');
  });

  it('extracts coordinator_message bodies, card fallback, and attachments for Operation completion previews', () => {
    const turn = {
      items: [
        {
          type: 'coordinator_message' as const,
          id: 'bubble-1',
          body: 'Release v2.4.0 tagged and verified.',
          images: [
            {
              imageId: 'img-rel-1',
              mimeType: 'image/png',
              fileName: 'release-check.png',
              sizeBytes: 2048,
            },
          ],
          files: [
            {
              fileId: 'file-rel-1',
              mimeType: 'text/markdown',
              fileName: 'CHANGELOG.md',
              sizeBytes: 512,
            },
          ],
        },
        {
          type: 'coordinator_message' as const,
          id: 'bubble-card',
          body: '',
          card: {
            kind: 'handoff' as const,
            title: 'Ready to publish',
            summary: 'Confirm npm publish on tag v2.4.0.',
            actions: [],
          },
        },
      ],
    };

    expect(assistantOutputText(turn)).toBe(
      'Release v2.4.0 tagged and verified.\n\nReady to publish\nConfirm npm publish on tag v2.4.0.'
    );
    const preview = assistantOutputPreview(turn, { sessionId, turnId: 'assistant:bot-1' });
    expect(preview).toMatchObject({
      text: 'Release v2.4.0 tagged and verified.\n\nReady to publish\nConfirm npm publish on tag v2.4.0.',
      attachments: [
        { kind: 'image', ref: 'image:img-rel-1', fileName: 'release-check.png' },
        { kind: 'file', ref: 'file:file-rel-1', fileName: 'CHANGELOG.md' },
      ],
    });
  });
});
