import { buildAssistantTurnRenderLayout } from '../src/components/ai-gui/assistant-turn-render-blocks';
import { LoroDoc, LoroText, type LoroList, LoroMap } from 'loro-crdt';
import { createLoroSessionData } from '@lody/shared/session-data';
import { createHistoryWriter } from '@lody/shared/history-writer';
import { summarizeTurn } from '../src/lib/conversation-view/turn-summary';
import { fenceOrdinal } from '../src/plugins/transcript-surfaces';
import { describe, expect, it, vi } from 'vitest';
import type { MessageContent, SessionHistoryParsed, SessionId } from '@lody/shared';
import {
  collectReplyText,
  getTextContentFromMessageItems,
} from '../src/components/ai-gui/message-copy';
import {
  extractSearchBlocksForMessage,
  getMessageItemPrefix,
} from '../src/lib/session-chat-search';
import { buildChatVirtualRows, type ChatStreamItem } from '../src/components/ai-gui/view';
import {
  collectStickyWorkGroups,
  resolveActiveStickyWorkGroup,
  resolveStickyCollapseTargetScreenY,
} from '../src/components/ai-gui/sticky-work-group';

// Guards the per-turn row cache behind view.tsx `buildChatVirtualRows`: rows for
// unchanged turns must be reference-stable across rebuilds, or the shallow-compare
// memo on AssistantChatItem fails for every mounted row on every streaming delta
// and long sessions saturate the renderer event loop (the v0.70–v0.72 macOS
// "Lody is not responding" regression).

const sessionId = 'session-identity' as SessionId;

const text = (value: string): MessageContent => ({ type: 'text', text: value }) as MessageContent;

let toolSeq = 0;
const toolCall = (): MessageContent =>
  ({
    type: 'tool_call',
    toolCallId: `tool-${(toolSeq += 1)}`,
    status: 'completed',
    title: 'ran a tool',
  }) as unknown as MessageContent;

const makeMessage = (
  id: string,
  role: 'user' | 'assistant',
  items: MessageContent[],
  finished?: boolean
): SessionHistoryParsed =>
  ({
    id,
    items,
    role,
    read: true,
    timestamp: 1,
    finished,
  }) as unknown as SessionHistoryParsed;

let nextTurnIndex = 0;
const wrap = (message: SessionHistoryParsed): ChatStreamItem => ({
  type: 'message',
  sessionId,
  message,
  turnIndex: (nextTurnIndex += 1),
});

const build = (
  items: ChatStreamItem[],
  overrides?: { expansionVersion?: number; copyContextAvailable?: boolean }
) =>
  buildChatVirtualRows({
    items,
    lastAssistantMessageId:
      [...items]
        .reverse()
        .find(
          (item): item is ChatStreamItem & { type: 'message' } =>
            item.type === 'message' && item.message.role === 'assistant'
        )?.message.id ?? null,
    expansionVersion: overrides?.expansionVersion ?? 0,
    ...(overrides?.copyContextAvailable === undefined
      ? {}
      : { copyContextAvailable: overrides.copyContextAvailable }),
  });

const makeConversation = () => {
  const finishedTurn = wrap(
    makeMessage('turn-a', 'assistant', [toolCall(), toolCall(), text('done')], true)
  );
  const streamingTurn = wrap(
    makeMessage('turn-b', 'assistant', [toolCall(), text('streaming…')], false)
  );
  return { finishedTurn, streamingTurn, items: [finishedTurn, streamingTurn] };
};

describe('Thought visibility', () => {
  const thought: MessageContent = { type: 'thought', text: 'Synthetic reasoning.' };
  const nextThought: MessageContent = { type: 'thought', text: 'Continue after the command.' };
  const fixture = (id: string, content: MessageContent[], finished = false) => ({
    items: [wrap(makeMessage(id, 'assistant', content, finished))],
    lastAssistantMessageId: id,
    expansionVersion: 0,
  });
  const visibleContents = (rows: ReturnType<typeof buildChatVirtualRows>) =>
    rows.flatMap((row) => {
      if (row.type !== 'assistant') return [];
      if (row.content.kind === 'activity_detail') return [row.content.entry.content];
      if (row.content.kind === 'content') return [row.content.block.entry.content];
      return [];
    });
  const headers = (rows: ReturnType<typeof buildChatVirtualRows>) =>
    rows.flatMap((row) =>
      row.type === 'assistant' && row.content.kind === 'activity_group_header' ? [row.content] : []
    );
  const expansion = (
    id: string,
    expandedGroups: Record<string, boolean>,
    expandedWorkedGroups: Record<string, boolean> = {}
  ) =>
    new Map([
      [
        id,
        {
          finished: true,
          activeSearchBlockId: null,
          expandState: {
            expandedWorkedGroups,
            expandedGroups,
            expandedByIndex: {},
            planOpen: false,
          },
        },
      ],
    ]);

  it('keeps streamed groups, item positions and outline identical to reopening after edits and completion', async () => {
    const doc = new LoroDoc();
    const writer = createHistoryWriter(doc);
    const id = 'streamed';
    writer.append({
      id,
      role: 'assistant',
      timestamp: 'synthetic',
      finished: false,
      items: Array.from({ length: 150 }, (_, i) => text('step ' + i)),
    });
    doc.commit();
    const data = createLoroSessionData({ doc, sessionId, writer });
    const stored = (doc.getList('history').get(0) as LoroMap).get('items') as LoroList;
    const check = async (finished = false) => {
      doc.commit();
      const result = await data.history.readTurnForDisplay(id);
      if (result.state !== 'ready') throw new Error('missing streamed turn');
      const items = result.turn.items as MessageContent[];
      const reopened = stored.toJSON() as MessageContent[];
      const render = (content: MessageContent[]) =>
        buildChatVirtualRows({
          items: [
            {
              type: 'message',
              sessionId,
              turnIndex: 0,
              message: makeMessage(id, 'assistant', content, finished),
            },
          ],
          lastAssistantMessageId: id,
          expansionVersion: 0,
        });
      expect(render(items)).toEqual(render(reopened));
      expect(summarizeTurn({ items })).toEqual(summarizeTurn({ items: reopened }));
      expect(buildAssistantTurnRenderLayout(id, items, finished)).toEqual(
        buildAssistantTurnRenderLayout(id, reopened, finished)
      );
    };
    try {
      await check();
      const command = {
        type: 'tool_call',
        kind: 'execute',
        status: 'completed',
        toolCallId: 'one',
      };
      stored.push(command);
      await check();
      stored.push({ type: 'available_commands', commands: [] });
      stored.push({ ...command, toolCallId: 'two' });
      await check();
      const tail = stored.pushContainer(new LoroMap());
      tail.set('type', 'thought');
      const prose = tail.setContainer('text', new LoroText());
      await check();
      prose.insert(0, 'thinking');
      await check();
      tail.set('type', 'text');
      tail.set('messagePhase', 'commentary');
      await check();
      prose.insert(prose.length, ' more');
      await check();
      tail.delete('messagePhase');
      await check();
      prose.insert(prose.length, ' answer');
      await check();
      stored.push({ type: 'text', text: 'new last paragraph' });
      await check();
      (stored.get(0) as LoroMap).set('text', 'corrected');
      await check();
      stored.delete(2, 1);
      await check();
      await check(true);
    } finally {
      data.dispose();
      doc.free();
    }
  });

  it('keeps changed tools, child progress and code block positions aligned with a fresh reply', async () => {
    const doc = new LoroDoc();
    const writer = createHistoryWriter(doc);
    const id = 'activities';
    const items = Array.from({ length: 260 }, (_, i) => text('line ' + i));
    items[4] = text('~~~ts\nfirst\n~~~');
    items[259] = text('~~~report\nlast');
    for (const index of [93, 94, 180])
      items[index] = {
        type: 'tool_call',
        toolCallId: String(index),
        kind: 'execute',
        status: 'in_progress',
        title: 'running',
      };
    items[111] = {
      type: 'subagent_task',
      taskId: 'child',
      description: 'checking',
      status: 'in_progress',
      actor: 'agent',
    };
    writer.append({ id, role: 'assistant', timestamp: 'synthetic', finished: false, items });
    doc.commit();
    const data = createLoroSessionData({ doc, sessionId, writer });
    const stored = (doc.getList('history').get(0) as LoroMap).get('items') as LoroList;
    const at = (i: number) => stored.get(i) as LoroMap;
    const render = (content: MessageContent[]) =>
      buildChatVirtualRows({
        items: [
          {
            type: 'message',
            turnIndex: 0,
            sessionId,
            message: makeMessage(id, 'assistant', content, false),
          },
        ],
        lastAssistantMessageId: id,
        expansionVersion: 0,
        copyContextAvailable: true,
      });
    const check = async (ordinal: number) => {
      doc.commit();
      const result = await data.history.readTurnForDisplay(id);
      if (result.state !== 'ready') throw new Error('missing reply');
      const projected = result.turn.items as MessageContent[];
      const fresh = stored.toJSON() as MessageContent[];
      expect(fenceOrdinal(projected, 259)).toBe(ordinal);
      expect(render(projected)).toEqual(render(fresh));
      expect(summarizeTurn({ items: projected })).toEqual(summarizeTurn({ items: fresh }));
    };
    try {
      await check(1);
      at(93).set('status', 'completed');
      at(94).set('title', 'next');
      at(180).set('status', 'failed');
      await check(1);
      at(111).set('description', 'checked');
      await check(1);
      at(111).set('skipTranscript', true);
      await check(1);
      (at(259).get('text') as LoroText).insert(0, 'progress\n');
      await check(1);
      (at(4).get('text') as LoroText).update('removed');
      await check(0);
      at(93).set('kind', 'read');
      await check(0);
    } finally {
      data.dispose();
      doc.free();
    }
  });

  it('loads offscreen prose only on demand and keeps search, copy and fence ids aligned after scrolling and edits', async () => {
    const doc = new LoroDoc();
    const writer = createHistoryWriter(doc);
    const id = 'virtual-prose';
    const prose = Array.from({ length: 260 }, (_, i) => ({
      type: 'text' as const,
      text: i === 76 ? '~~~js\nfirst\n~~~\n```ts\nsecond\n```' : `step ${i} 🙂`,
    }));
    const command = {
      type: 'tool_call' as const,
      toolCallId: 'cmd',
      kind: 'execute' as const,
      status: 'completed' as const,
      content: [{ type: 'terminal_output' as const, output: 'private tool output' }],
    };
    const items = [...prose, command, { type: 'text' as const, text: '```report\nlast\n```' }];
    writer.append({ id, role: 'assistant', timestamp: 'synthetic', finished: true, items });
    doc.commit();
    const data = createLoroSessionData({ doc, sessionId, writer });
    const stored = (doc.getList('history').get(0) as LoroMap).get('items') as LoroList;
    const hidden = (stored.get(76) as LoroMap).get('text') as LoroText;
    const original = LoroText.prototype.toJSON;
    let allowHidden = false;
    const guard = vi
      .spyOn(LoroText.prototype, 'toJSON')
      .mockImplementation(function (this: LoroText) {
        if (!allowHidden && this.id === hidden.id)
          throw new Error('Loaded offscreen text before demand');
        return original.call(this);
      });
    const read = async () => {
      const result = await data.history.readTurnForDisplay(id);
      if (result.state !== 'ready' || !result.turn.items) throw new Error('missing long reply');
      return result.turn.items as MessageContent[];
    };
    try {
      const projected = await read();
      expect(summarizeTurn({ items: projected })).toEqual(summarizeTurn({ items }));
      const args = fixture(id, projected, true);
      expect(visibleContents(buildChatVirtualRows(args))).toEqual(items.slice(-1));
      const expanded = buildChatVirtualRows({
        ...args,
        selectionLayouts: expansion(id, {}, { [`segment:${id}:0`]: true }),
      });
      expect(visibleContents(expanded).at(-1)).toEqual(items.at(-1));
      allowHidden = true;
      expect(projected[76]).toEqual(items[76]);
      const asTurn = (values: MessageContent[]) => ({
        id,
        role: 'assistant' as const,
        timestamp: 'synthetic',
        items: values,
      });
      expect(extractSearchBlocksForMessage(asTurn(projected), 3)).toEqual(
        extractSearchBlocksForMessage(asTurn(items), 3)
      );
      expect(await collectReplyText(projected)).toBe(getTextContentFromMessageItems(items));
      expect(fenceOrdinal(projected, 261)).toBe(2);
      expect(fenceOrdinal(projected, 76)).toBe(0);
      expect(projected[76]).toEqual(items[76]);
      hidden.update('replaced');
      doc.commit();
      const changed = await read();
      expect(fenceOrdinal(changed, 261)).toBe(0);
      expect(extractSearchBlocksForMessage(asTurn(changed), 3)[76]).toMatchObject({
        text: 'replaced',
        itemIndex: 76,
      });
      expect(getTextContentFromMessageItems(changed)).toContain('replaced');
    } finally {
      guard.mockRestore();
      data.dispose();
      doc.free();
    }
  });

  it('keeps folded prose searchable and copyable without opening command output', () => {
    const id = 'deferred';
    const command: MessageContent = {
      type: 'tool_call',
      kind: 'execute',
      status: 'completed',
      toolCallId: 'shell',
      title: 'command',
    };
    Object.defineProperty(command, 'content', {
      enumerable: true,
      get() {
        throw new Error('read hidden output');
      },
    });
    const items = [text('Progress'), command, text('Answer'), text('More')];
    const args = fixture(id, items, true);
    expect(visibleContents(buildChatVirtualRows(args))).toEqual(items.slice(2));
    const expanded = buildChatVirtualRows({
      ...args,
      selectionLayouts: expansion(id, {}, { [`segment:${id}:0`]: true }),
    });
    expect(visibleContents(expanded)).toEqual([items[0], ...items.slice(2)]);
    expect(
      extractSearchBlocksForMessage(
        { id, role: 'assistant', items, timestamp: 'synthetic' },
        0
      ).map((b) => b.itemIndex)
    ).toEqual([0, 2, 3]);
    expect(getTextContentFromMessageItems(items)).toBe('Progress\n\nAnswer\n\nMore');
  });

  it('keeps one collapsed group and its key when tools and thoughts stream into the turn', () => {
    const id = 'dsh-streaming';
    const before = buildChatVirtualRows(fixture(id, [thought]));
    const tool = toolCall();
    const after = buildChatVirtualRows(fixture(id, [thought, tool, nextThought]));
    expect(visibleContents(after)).toEqual([]);
    expect(headers(after).map((header) => header.expanded)).toEqual([false]);
    expect(after.slice(0, before.length).map((row) => row.key)).toEqual(
      before.map((row) => row.key)
    );
    expect(headers(after).map((header) => header.isThinking)).toEqual([true]);
  });

  it('folds the process on completion and restores ordered prose when expanded', () => {
    const id = 'dsh-prose';
    const tool = toolCall();
    const progress = text('I will inspect the result.');
    const answer = text('Answer');
    const contents = [thought, tool, progress, nextThought, answer];
    const live = buildChatVirtualRows(fixture(id, contents));
    expect(visibleContents(live)).toEqual([progress, answer]);
    expect(headers(live).map((header) => header.expanded)).toEqual([false, false]);

    const args = fixture(id, contents, true);
    const rows = buildChatVirtualRows(args);
    // Completion folds progress with the thought and tool steps, leaving the answer.
    expect(visibleContents(rows)).toEqual([answer]);
    const header = rows.find(
      (row) => row.type === 'assistant' && row.content.kind === 'worked_group_header'
    );
    expect(header).toMatchObject({ content: { expanded: false } });
    expect(buildChatVirtualRows(args).every((row, index) => row === rows[index])).toBe(true);

    const expanded = buildChatVirtualRows({
      ...args,
      selectionLayouts: expansion(id, {}, { [`segment:${id}:0`]: true }),
    });
    expect(visibleContents(expanded)).toEqual([progress, answer]);
    expect(headers(expanded).map((group) => group.expanded)).toEqual([false, false]);
    expect(
      visibleContents(
        buildChatVirtualRows({
          ...args,
          selectionLayouts: expansion(id, {}, { [`segment:${id}:0`]: false }),
        })
      )
    ).toEqual([answer]);

    // Search opens both the outer process and a manually collapsed thought group.
    const firstThoughtKey = headers(live)[0]!.block.key;
    const selected = expansion(id, { [firstThoughtKey]: false });
    const searched = new Map([
      [id, { ...selected.get(id)!, activeSearchBlockId: getMessageItemPrefix(id, 0) }],
    ]);
    expect(visibleContents(buildChatVirtualRows({ ...args, selectionLayouts: searched }))).toEqual([
      thought,
      tool,
      progress,
      answer,
    ]);
  });

  it('toggles adjacent thoughts and tools together and reveals the whole group for search', () => {
    const id = 'mixed-toggles';
    const tool = toolCall();
    const contents = [thought, tool, nextThought];
    const args = fixture(id, contents, true);
    const defaults = buildChatVirtualRows(args);
    expect(headers(defaults)).toHaveLength(1);
    const key = headers(defaults)[0]!.block.key;
    const selected = expansion(id, { [key]: true });
    expect(visibleContents(buildChatVirtualRows({ ...args, selectionLayouts: selected }))).toEqual(
      contents
    );
    const collapsed = expansion(id, { [key]: false });
    expect(visibleContents(buildChatVirtualRows({ ...args, selectionLayouts: collapsed }))).toEqual(
      []
    );
    // Search retains original item indexes, including thoughts after a tool call.
    const search = new Map([
      [id, { ...collapsed.get(id)!, activeSearchBlockId: getMessageItemPrefix(id, 2) }],
    ]);
    expect(visibleContents(buildChatVirtualRows({ ...args, selectionLayouts: search }))).toEqual(
      contents
    );
  });

  it('preserves an expanded group when another tool and thought arrive', () => {
    const id = 'mixed-streaming-toggle';
    const before = buildChatVirtualRows(fixture(id, [thought]));
    const key = headers(before)[0]!.block.key;
    const contents = [thought, toolCall(), nextThought, toolCall()];
    const selected = expansion(id, { [key]: true });
    const after = buildChatVirtualRows({ ...fixture(id, contents), selectionLayouts: selected });
    expect(headers(after)).toHaveLength(1);
    expect(headers(after)[0]).toMatchObject({
      expanded: true,
      isThinking: false,
      block: { key },
    });
    expect(visibleContents(after)).toEqual(contents);
  });

  it('keeps interrupted thoughts and tools in one closed group', () => {
    const args = fixture('interrupted', [thought, toolCall(), nextThought], true);
    expect(visibleContents(buildChatVirtualRows(args))).toEqual([]);
    expect(headers(buildChatVirtualRows(args))).toHaveLength(1);
  });
});

describe('Sticky work-group summary resolution', () => {
  const layoutGeometry = (heights: number[]) => {
    const offsets: number[] = [];
    let cursor = 0;
    for (const height of heights) {
      offsets.push(cursor);
      cursor += height;
    }
    return {
      getItemOffset: (index: number) => offsets[index] ?? cursor,
      getItemSize: (index: number) => heights[index] ?? 0,
    };
  };

  it('omits collapsed groups and bounds expanded worked groups before final answer prose', () => {
    const id = 'sticky-finished';
    const message = makeMessage(
      id,
      'assistant',
      [
        { type: 'thought', text: 'Inspecting files.' } as MessageContent,
        toolCall(),
        {
          type: 'text',
          text: 'Intermediate commentary',
          messagePhase: 'commentary',
        } as MessageContent,
        toolCall(),
        { type: 'text', text: 'Final answer body', messagePhase: 'final_answer' } as MessageContent,
        {
          type: 'subagent_task',
          taskId: 'sub-1',
          description: 'Done task',
          status: 'completed',
        } as unknown as MessageContent,
      ],
      true
    );
    const items = [wrap(message)];

    // Default finished turn is collapsed: zero sticky work groups.
    const collapsedRows = buildChatVirtualRows({
      items,
      lastAssistantMessageId: id,
      expansionVersion: 0,
    });
    expect(collectStickyWorkGroups(collapsedRows)).toEqual([]);

    // Expanding the worked group includes work rows only and stops before the final answer
    // (even though a finished subagent_tasks row trails after the final answer).
    const expandedRows = buildChatVirtualRows({
      items,
      lastAssistantMessageId: id,
      expansionVersion: 1,
      selectionLayouts: new Map([
        [
          id,
          {
            finished: true,
            activeSearchBlockId: null,
            expandState: {
              expandedWorkedGroups: { [`segment:${id}:0`]: true },
              expandedGroups: {},
              expandedByIndex: {},
              planOpen: false,
            },
          },
        ],
      ]),
    });
    const groups = collectStickyWorkGroups(expandedRows);
    expect(groups).toHaveLength(1);
    const worked = groups[0]!;
    expect(worked.depth).toBe(0);
    expect(worked.parentHeaderRowIndex).toBeNull();
    const finalAnswerRowIndex = expandedRows.findIndex(
      (row) =>
        row.type === 'assistant' && row.content.kind === 'content' && row.isWorkedDetail !== true
    );
    expect(finalAnswerRowIndex).toBeGreaterThan(worked.lastBodyRowIndex);
  });

  it('tracks nested expanded activity groups, push-up handover, exit, and collapse screenY', () => {
    const id = 'sticky-nested';
    const message = makeMessage(
      id,
      'assistant',
      [
        { type: 'text', text: 'Commentary 1', messagePhase: 'commentary' } as MessageContent,
        toolCall(),
        toolCall(),
        { type: 'text', text: 'Commentary 2', messagePhase: 'commentary' } as MessageContent,
        { type: 'text', text: 'Final answer', messagePhase: 'final_answer' } as MessageContent,
      ],
      false
    );
    const items = [wrap(message)];
    const initialRows = buildChatVirtualRows({
      items,
      lastAssistantMessageId: id,
      expansionVersion: 0,
    });
    const activityRow = initialRows.find(
      (row) => row.type === 'assistant' && row.content.kind === 'activity_group_header'
    );
    expect(activityRow).toBeDefined();
    const activityBlockKey =
      activityRow?.type === 'assistant' && activityRow.content.kind === 'activity_group_header'
        ? activityRow.content.block.key
        : '';

    const rows = buildChatVirtualRows({
      items,
      lastAssistantMessageId: id,
      expansionVersion: 1,
      selectionLayouts: new Map([
        [
          id,
          {
            finished: false,
            activeSearchBlockId: null,
            expandState: {
              expandedWorkedGroups: { [`segment:${id}:0`]: true },
              expandedGroups: { [activityBlockKey]: true },
              expandedByIndex: {},
              planOpen: false,
            },
          },
        ],
      ]),
    });

    const groups = collectStickyWorkGroups(rows);
    expect(groups).toHaveLength(2);
    const [workedGroup, activityGroup] = groups as [
      (typeof groups)[number],
      (typeof groups)[number],
    ];
    expect(workedGroup.depth).toBe(0);
    expect(activityGroup.depth).toBe(1);
    expect(activityGroup.parentHeaderRowIndex).toBe(workedGroup.headerRowIndex);

    // Row heights: workedHeader(32), commentary1(168), activityHeader(32), tool1(200), tool2(200), commentary2(200), finalAnswer(300), footer(40)
    const heights = rows.map((row) => {
      if (row.type !== 'assistant') return 40;
      if (
        row.content.kind === 'worked_group_header' ||
        row.content.kind === 'activity_group_header'
      )
        return 32;
      if (row.content.kind === 'activity_detail') return 200;
      if (row.content.kind === 'footer') return 40;
      return row.isWorkedDetail ? 168 : 300;
    });
    const geom = layoutGeometry(heights);
    const contentOffset = 24;
    const stickyBarHeight = 36;
    const at = (scrollOffset: number, topInsetPx = 0) =>
      resolveActiveStickyWorkGroup({
        groups,
        leadingRowCount: 0,
        scrollOffset,
        contentOffset,
        topInsetPx,
        stickyBarHeight,
        ...geom,
      });

    // At rest (scrollOffset <= contentOffset): nothing sticks.
    expect(at(0)).toBeNull();
    expect(at(24)).toBeNull();

    // Scrolled past workedGroup header (top=0), before activityGroup header (top=200): workedGroup sticks.
    expect(at(24 + 50)).toEqual({ group: workedGroup, pushOffsetPx: 0 });

    // Approaching nested activityGroup header (top=200): workedGroup pushes upward smoothly.
    expect(at(24 + 180)).toEqual({ group: workedGroup, pushOffsetPx: -16 });

    // Scrolled past nested activityGroup header (top=200): nested activityGroup takes over.
    expect(at(24 + 300)).toEqual({ group: activityGroup, pushOffsetPx: 0 });

    // Approaching end of activityGroup (bottom=200+32+400=632): pushes up before returning to outer workedGroup.
    expect(at(24 + 612)).toEqual({ group: activityGroup, pushOffsetPx: -16 });

    // Inside commentary 2 (632..800), still within workedGroup: outer workedGroup resumes.
    expect(at(24 + 660)).toEqual({ group: workedGroup, pushOffsetPx: 0 });

    // Approaching final answer (workedGroup bottom=800): workedGroup pushes out before final answer.
    expect(at(24 + 780)).toEqual({ group: workedGroup, pushOffsetPx: -16 });

    // In final answer (>= 800): nothing sticks, prose is unobstructed.
    expect(at(24 + 800)).toBeNull();
    expect(at(24 + 920)).toBeNull();

    // Top inset (e.g. mobile frosted header of 48px, contentOffset = 72) shifts activation cleanly.
    expect(
      resolveActiveStickyWorkGroup({
        groups,
        leadingRowCount: 0,
        scrollOffset: 24,
        contentOffset: 72,
        topInsetPx: 48,
        stickyBarHeight,
        ...geom,
      })
    ).toBeNull();
    expect(
      resolveActiveStickyWorkGroup({
        groups,
        leadingRowCount: 0,
        scrollOffset: 24 + 50,
        contentOffset: 72,
        topInsetPx: 48,
        stickyBarHeight,
        ...geom,
      })
    ).toEqual({ group: workedGroup, pushOffsetPx: 0 });

    // Collapse target screenY: top-level lands at topInsetPx; nested lands below parent sticky bar.
    expect(
      resolveStickyCollapseTargetScreenY({
        group: workedGroup,
        leadingRowCount: 0,
        topInsetPx: 0,
        stickyBarHeight,
        getItemOffset: geom.getItemOffset,
      })
    ).toBe(0);
    expect(
      resolveStickyCollapseTargetScreenY({
        group: activityGroup,
        leadingRowCount: 0,
        topInsetPx: 0,
        stickyBarHeight,
        getItemOffset: geom.getItemOffset,
      })
    ).toBe(36);
  });
});
