import { it, expect, vi } from 'vitest';
import { LoroDoc, LoroList, LoroMap, LoroText } from 'loro-crdt';
import { resolveLatestSessionGoalFromHistory } from '../src/goal';
import { createLoroSessionData, readSessionHistoryMetadata } from '../src/session-data';
import { createHistoryWriter } from '../src/history-writer';
import type { SessionId } from '../src/ids';
const sessionId = 'review-boundaries' as SessionId;
const turn = (id: string) => ({
  id,
  role: 'user' as const,
  timestamp: 'synthetic',
  items: [{ type: 'text' as const, text: id }],
  status: 'pending' as const,
});

it('yields inside a long reply without publishing partial items or losing streamed edits', async () => {
  const doc = new LoroDoc();
  const writer = createHistoryWriter(doc);
  writer.append({
    id: 'large',
    role: 'assistant',
    timestamp: 'synthetic',
    items: Array.from({ length: 512 }, (_, i) => ({ type: 'text' as const, text: String(i) })),
  });
  doc.commit();
  const data = createLoroSessionData({ doc, sessionId, writer });
  const items = (doc.getList('history').get(0) as LoroMap).get('items') as LoroList;
  let elapsed = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => (elapsed += 5));
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let paused = false;
  vi.stubGlobal('scheduler', {
    yield: () => {
      paused = true;
      return gate;
    },
  });
  try {
    const first = data.history.readTurnForDisplay('large');
    expect(paused).toBe(true);
    const concurrent = data.history.readTurnForDisplay('large');
    (items.get(0) as LoroMap).set('text', 'updated');
    items.push({ type: 'text', text: 'appended' });
    doc.commit();
    resume();
    const expected = data.history.readTurn('large');
    expect(await first).toEqual(expected);
    expect(await concurrent).toEqual(expected);
    expect(await data.history.readTurnForDisplay('large')).toEqual(expected);
  } finally {
    resume();
    clock.mockRestore();
    vi.unstubAllGlobals();
    data.dispose();
    doc.free();
  }
});

it('opens one finished command without reading its neighbors and refreshes edited output', async () => {
  const doc = new LoroDoc();
  const writer = createHistoryWriter(doc);
  const command = (toolCallId: string) => ({
    type: 'tool_call' as const,
    kind: 'execute' as const,
    status: 'completed' as const,
    toolCallId,
    title: 'Synthetic command',
    content: [{ type: 'content' as const, content: { type: 'text' as const, text: toolCallId } }],
  });
  writer.append({
    id: 'done',
    role: 'assistant',
    timestamp: 'synthetic',
    finished: true,
    items: [
      command('one'),
      command('two'),
      ...Array.from({ length: 128 }, () => ({ type: 'text' as const, text: 'answer' })),
    ],
  });
  doc.commit();
  const data = createLoroSessionData({ doc, sessionId, writer });
  const turn = doc.getList('history').get(0) as LoroMap;
  const items = turn.get('items') as LoroList;
  const first = (items.get(0) as LoroMap).get('content') as LoroList;
  const second = (items.get(1) as LoroMap).get('content') as LoroList;
  const reads: string[] = [];
  const range = LoroList.prototype.getRangeValue;
  const spy = vi
    .spyOn(LoroList.prototype, 'getRangeValue')
    .mockImplementation(function (this: LoroList, from, to) {
      if ((this.id === items.id && from < 2) || this.id === first.id || this.id === second.id)
        reads.push(this.id);
      return range.call(this, from, to);
    });
  try {
    const result = await data.history.readTurnForDisplay('done');
    if (result.state !== 'ready') throw new Error('missing reply');
    expect(result.turn.items?.at(-1)).toEqual({ type: 'text', text: 'answer' });
    expect(reads).toEqual([]);
    const item = result.turn.items?.[0];
    if (item?.type !== 'tool_call') throw new Error('missing command');
    expect(item.content).toEqual(command('one').content);
    expect(reads).toEqual([first.id]);
    const before = doc.frontiers();
    const block = first.get(0) as LoroMap;
    (block.get('content') as LoroMap).set('text', 'updated');
    doc.commit();
    expect(await data.history.readTurnForDisplay('done')).toEqual(data.history.readTurn('done'));
    expect(item.content).toEqual(command('one').content);
    doc.checkout(before);
    expect(await data.history.readTurnForDisplay('done')).toEqual(data.history.readTurn('done'));
    doc.checkoutToLatest();
    turn.set('finished', false);
    doc.commit();
    expect(await data.history.readTurnForDisplay('done')).toEqual(data.history.readTurn('done'));
  } finally {
    spy.mockRestore();
    data.dispose();
    doc.free();
  }
});

it('keeps unchanged display tool output through streaming and refreshes nested, pending and checkout edits', () => {
  const doc = new LoroDoc();
  const writer = createHistoryWriter(doc);
  writer.append({
    id: 'stream',
    role: 'assistant',
    timestamp: 'synthetic',
    items: [
      {
        type: 'tool_call',
        toolCallId: 'tool',
        status: 'completed',
        kind: 'execute',
        title: 'Synthetic command',
        content: [{ type: 'content', content: { type: 'text', text: 'output '.repeat(10000) } }],
      },
      { type: 'text', text: 'first' },
    ],
  });
  doc.commit();
  const data = createLoroSessionData({ doc, sessionId, writer });
  const read = () => {
    const result = data.history.readTurnForDisplay('stream');
    if (result instanceof Promise) throw new Error('Small replies should remain synchronous');
    if (result.state !== 'ready') throw new Error('Missing streamed turn');
    return result.turn;
  };
  try {
    const initial = read();
    const items = (doc.getList('history').get(0) as LoroMap).get('items') as LoroList;
    const text = (items.get(1) as LoroMap).get('text') as LoroText;
    text.insert(text.length, ' next');
    doc.commit();
    const streamed = read();
    expect(streamed.items?.[0]).toBe(initial.items?.[0]);
    expect(streamed.items?.[1]).toEqual({ type: 'text', text: 'first next' });
    const beforeEdit = doc.frontiers();
    const tool = items.get(0) as LoroMap;
    const block = (tool.get('content') as LoroList).get(0) as LoroMap;
    const body = block.get('content') as LoroMap;
    body.set('text', 'changed output');
    doc.commit();
    const changed = read();
    expect(changed.items?.[0]).not.toBe(streamed.items?.[0]);
    expect(changed).toEqual(
      data.history.readTurn('stream').state === 'ready' ? writer.read('stream') : undefined
    );
    doc.checkout(beforeEdit);
    expect(read().items?.[0]).toEqual(initial.items?.[0]);
    doc.checkoutToLatest();
    expect(read().items?.[0]).toEqual(changed.items?.[0]);
    body.set('text', 'pending output');
    const pending = doc.getPendingTxnLength();
    expect(JSON.stringify(read().items?.[0])).toContain('pending output');
    expect(doc.getPendingTxnLength()).toBe(pending);
    doc.commit();
    expect(JSON.stringify(read().items?.[0])).toContain('pending output');
    // A remote edit must invalidate the same display item, not just local writes.
    const remote = doc.fork();
    const remoteItems = (remote.getList('history').get(0) as LoroMap).get('items') as LoroList;
    (remoteItems.get(0) as LoroMap).set('title', 'remote title');
    remote.commit();
    doc.import(remote.export({ mode: 'update', from: doc.oplogVersion() }));
    expect(JSON.stringify(read().items?.[0])).toContain('remote title');
    remote.free();
    const beforeAppend = read();
    items.insert(items.length, { type: 'text', text: 'first append' });
    doc.commit();
    items.insert(items.length, { type: 'text', text: 'second append before reading' });
    doc.commit();
    const appended = read();
    expect(appended).toEqual(writer.read('stream'));
    expect(appended.items?.[0]).toBe(beforeAppend.items?.[0]);
    expect(beforeAppend.items).toHaveLength(2);
    tool.set('title', 'edited during append');
    items.insert(items.length, { type: 'text', text: 'mixed append' });
    doc.commit();
    expect(read()).toEqual(writer.read('stream'));
    expect(read().items?.[0]).not.toBe(appended.items?.[0]);
    items.delete(2, 3);
    doc.commit();
    expect(read()).toEqual(writer.read('stream'));
    const beforeInsert = read();
    items.insert(0, { type: 'text', text: 'inserted before tools' });
    doc.commit();
    const inserted = read();
    expect(inserted).toEqual(writer.read('stream'));
    expect(inserted.items?.[1]).toBe(beforeInsert.items?.[0]);
    expect(beforeInsert.items).toHaveLength(2);
    tool.set('title', 'edited while its position moves');
    items.insert(0, { type: 'text', text: 'moves edited tool again' });
    doc.commit();
    expect(read()).toEqual(writer.read('stream'));
    expect(read().items?.[2]).not.toBe(beforeInsert.items?.[0]);
    items.delete(1, 1);
    doc.commit();
    expect(read()).toEqual(writer.read('stream'));
    expect(read().items).toHaveLength(3);
  } finally {
    data.dispose();
    doc.free();
  }
});

it.each(['json', 'containers', 'text'] as const)(
  'goal inspection matches complete history for %s storage without changing it',
  (shape) => {
    const goal = (status = 'active') => ({
      type: 'goal',
      threadId: '',
      objective: 'Keep working',
      status,
      extension: { retained: ['opaque'] },
    });
    const fixtures = [
      [],
      [{ items: [goal()] }, ...Array.from({ length: 85 }, (_, i) => turn(`ordinary-${i}`))],
      [{ items: [goal()] }, { items: [goal('paused')] }],
      [{ items: [goal(), goal('cleared')] }],
      [{ items: [goal('future-status')] }],
      [{ items: [goal()] }, { items: [{ type: 'goal', threadId: 'bad', status: 'active' }] }],
      [{ items: [{ ...goal(), objective: 5 }] }],
      [{ items: [{ ...goal(), status: {} }] }],
      [null, [], 'invalid', { role: 'system', items: [goal()] }],
      [{ items: { goal: goal() } }],
      [{ items: [{ type: 'tool_call', output: goal() }] }],
      [
        { timestamp: 'later', items: [goal()] },
        { timestamp: 'earlier', items: [goal('complete')] },
      ],
    ];
    const fill = (map: LoroMap, value: Record<string, unknown>) => {
      for (const [key, field] of Object.entries(value)) {
        if (Array.isArray(field)) {
          const list = map.setContainer(key, new LoroList());
          for (const item of field) {
            if (item && typeof item === 'object' && !Array.isArray(item))
              fill(list.pushContainer(new LoroMap()), item);
            else list.push(item as never);
          }
        } else if (field && typeof field === 'object') {
          fill(map.setContainer(key, new LoroMap()), field as Record<string, unknown>);
        } else if (shape === 'text' && typeof field === 'string') {
          map.setContainer(key, new LoroText()).insert(0, field);
        } else map.set(key, field as never);
      }
    };
    for (const fixture of fixtures) {
      const doc = new LoroDoc();
      const list = doc.getList('history');
      for (const entry of fixture) {
        if (shape !== 'json' && entry && typeof entry === 'object' && !Array.isArray(entry))
          fill(list.pushContainer(new LoroMap()), entry);
        else list.push(entry as never);
      }
      doc.commit();
      const data = createLoroSessionData({ doc, sessionId });
      try {
        const reference = resolveLatestSessionGoalFromHistory(data.history.readAll());
        const version = doc.oplogVersion().encode();
        const actual = data.readLatestGoal();
        expect(actual).toEqual(reference);
        if (actual) actual.objective = 'caller mutation';
        expect(data.readLatestGoal()).toEqual(reference);
        expect(doc.oplogVersion().encode()).toEqual(version);
      } finally {
        data.dispose();
      }
    }
  }
);
it('inline legacy rows remain writable without changing their opaque data or siblings', async () => {
  const doc = new LoroDoc(),
    list = doc.getList('history');
  list.insert(0, {
    ...turn('old'),
    items: [{ type: 'future_item', payload: 'keep' }],
    future: { x: 1 },
  });
  list.insert(1, turn('other'));
  doc.commit();
  const writer = createHistoryWriter(doc),
    data = createLoroSessionData({ doc, sessionId, writer });
  const sibling = list.get(1);
  await data.commands.applyHistoryAction({
    kind: 'user-status',
    turnId: 'old',
    status: 'processing',
  });
  expect(list.get(0)).toMatchObject({
    status: 'processing',
    read: true,
    items: [{ type: 'future_item', payload: 'keep' }],
    future: { x: 1 },
  });
  writer.setField('old', 'read', undefined);
  expect(list.get(0)).not.toHaveProperty('read');
  writer.replace('old', { ...writer.read('old')!, status: 'handled' });
  expect(list.get(0)).toMatchObject({ status: 'handled' });
  writer.update((rows) => {
    rows[0]!.status = 'seen';
    return rows;
  });
  expect(list.get(0)).toMatchObject({ status: 'seen' });
  expect(list.get(1)).toEqual(sibling);
  const before = doc.toJSON();
  expect(() => writer.updateEntry('old', (row) => ({ ...row, status: 'bad' as never }))).toThrow();
  expect(doc.toJSON()).toEqual(before);
  const reopened = new LoroDoc();
  reopened.import(doc.export({ mode: 'snapshot' }));
  expect(reopened.toJSON()).toEqual(before);
});
it('unknown failure after tail replacement reaches the indeterminate phase', async () => {
  const doc = new LoroDoc(),
    writer = createHistoryWriter(doc);
  writer.append(turn('u'));
  const error = new Error('commit outcome unknown');
  const real = writer.updateSelectedWithRollback;
  writer.updateSelectedWithRollback = (select, update) => {
    real(select, update);
    throw error;
  };
  const data = createLoroSessionData({ doc, sessionId, writer });
  expect(
    await data.commands.replaceEditableTail({
      expectedUserTurnId: 'u',
      expectedForkTurnId: undefined,
      replacement: turn('replacement'),
    })
  ).toEqual({ status: 'indeterminate', cause: error });
  expect(writer.read('replacement')).toBeDefined();
});

it.each([0, 160])(
  'reads task previews without materializing child bodies with %i trailing items',
  async (padding) => {
    const doc = new LoroDoc();
    const writer = createHistoryWriter(doc);
    const body = 'SYNTHETIC_CHILD_BODY '.repeat(5000);
    writer.append({
      id: 'owner',
      role: 'assistant',
      timestamp: 'synthetic',
      items: ['a', 'b'].map((taskId) => ({
        type: 'subagent_task',
        taskId,
        status: 'in_progress',
        run: {
          sessionId: 'root',
          snapshot: {
            state: 'running',
            support: {
              stream: ['text', 'tool'],
              progress: false,
              cancel: false,
              outputRead: 'none',
            },
          },
          items: [
            {
              type: 'tool_call',
              toolCallId: taskId,
              status: 'completed',
              kind: 'edit',
              content: [{ type: 'diff', path: '/synthetic.txt', oldText: body, newText: body }],
            },
            { type: 'text', text: body + '\nLatest action' },
          ],
        },
      })),
    });
    doc.commit();
    const data = createLoroSessionData({ doc, sessionId, writer });
    const owner = doc.getList('history').get(0) as LoroMap;
    const tasks = owner.get('items') as LoroList;
    const taskA = tasks.get(0) as LoroMap;
    const runA = taskA.get('run') as LoroMap;
    const runB = (tasks.get(1) as LoroMap).get('run') as LoroMap;
    const childrenA = runA.get('items') as LoroList;
    const childrenB = runB.get('items') as LoroList;
    for (let i = 0; i < padding; i++) tasks.push({ type: 'text', text: String(i) });
    doc.commit();
    const beforeRead = doc.oplogVersion().encode();
    const forbidden = new Set([owner.id, taskA.id, runA.id, runB.id]);
    const json = LoroMap.prototype.toJSON;
    const guard = vi
      .spyOn(LoroMap.prototype, 'toJSON')
      .mockImplementation(function (this: LoroMap) {
        if (forbidden.has(this.id)) throw new Error('eager subtree read');
        return json.call(this);
      });
    const get = LoroList.prototype.get;
    const listGuard = vi
      .spyOn(LoroList.prototype, 'get')
      .mockImplementation(function (this: LoroList, index) {
        if ((this.id === childrenA.id || this.id === childrenB.id) && index === 0)
          throw new Error('offscreen child body was read');
        return get.call(this, index);
      });
    try {
      const read = await data.history.readTurnForDisplay('owner');
      expect(read.state).toBe('ready');
      if (read.state !== 'ready') throw new Error('missing display turn');
      expect(read.turn.items?.slice(0, 2)).toMatchObject([
        { taskId: 'a', run: { items: [{ type: 'text' }] } },
        { taskId: 'b', run: { items: [{ type: 'text' }] } },
      ]);
      const preview = JSON.stringify(read);
      expect(preview.length).toBeLessThan(3000 + padding * 40);
      expect(preview).toContain('Latest action');
      expect(preview).not.toContain(body);
      expect(data.history.readSubagentRun('owner', 'other-root', 'a')).toBeUndefined();
      expect(data.history.readSubagentRun('other-owner', 'root', 'a')).toBeUndefined();
      forbidden.delete(runA.id);
      const run = data.history.readSubagentRun('owner', 'root', 'a');
      expect(run?.items).toHaveLength(2);
      expect(run?.items[1]).toEqual({ type: 'text', text: body + '\nLatest action' });
    } finally {
      guard.mockRestore();
      listGuard.mockRestore();
    }
    expect(data.history.readAll()[0]?.items).toHaveLength(2 + padding);
    expect(JSON.stringify(data.history.readAll())).toContain(body);
    expect(doc.oplogVersion().encode()).toEqual(beforeRead);
    data.dispose();
  }
);

it('preserves stored extension keys that overlap Object prototype methods in display reads', async () => {
  const doc = new LoroDoc();
  const row = doc.getList('history').insertContainer(0, new LoroMap());
  row.set('id', 'owner');
  row.set('role', 'assistant');
  row.set('timestamp', 'synthetic');
  row.set('toString', 'opaque-future-field');
  row.set('constructor', 'opaque-constructor');
  doc.commit();
  const data = createLoroSessionData({ doc, sessionId });
  try {
    expect(await data.history.readTurnForDisplay('owner')).toEqual(data.history.readTurn('owner'));
  } finally {
    data.dispose();
  }
});

it.each(
  (['writer', 'inline'] as const).flatMap((storage) =>
    [false, true].map((emptyMcp) => ({ storage, emptyMcp }))
  )
)(
  'preserves every send-config field through $storage metadata (empty MCP: $emptyMcp)',
  async ({ storage, emptyMcp }) => {
    const doc = new LoroDoc(),
      writer = createHistoryWriter(doc);
    const config = {
      _lodyDeliveryKind: 'steer' as const,
      agentRoleId: 'synthetic-role',
      agentRoleRevision: 7,
      agentRoleSnapshot: {
        id: 'synthetic-role',
        revision: 7,
        name: 'Synthetic reviewer',
        emoji: '🔎',
      },
      modeId: 'plan',
      modelId: 'synthetic-model',
      cliType: 'builtin' as const,
      agentType: 'codex',
      memory: { providerId: 'synthetic-provider', memoryId: 'synthetic-memory' },
      mcpServerIds: emptyMcp ? [] : ['synthetic-mcp'],
      configOptionValues: { reasoning_effort: 'high', fast: false },
    };
    const entry = {
      ...turn('config-user'),
      inputConfig: {
        ...config,
        prompt: 'Synthetic stored prompt',
        inputBlocks: [{ type: 'text' as const, text: 'Synthetic input block' }],
      },
    };
    const list = doc.getList('history');
    if (storage === 'writer') writer.append(entry);
    else {
      list.push(entry);
      doc.commit();
    }
    const data = createLoroSessionData({ doc, sessionId, writer });
    const row = list.get(0);
    const forbidden = new Set<string>([list.id]);
    if (row instanceof LoroMap) {
      forbidden.add(row.id);
      for (const field of [row.get('items'), row.get('inputConfig')])
        if (field instanceof LoroMap || field instanceof LoroList) forbidden.add(field.id);
    }
    const mapJson = LoroMap.prototype.toJSON,
      listJson = LoroList.prototype.toJSON;
    const mapGuard = vi.spyOn(LoroMap.prototype, 'toJSON').mockImplementation(function () {
      if (forbidden.has(this.id)) throw new Error('Whole turn or input config materialized');
      return mapJson.call(this);
    });
    const listGuard = vi.spyOn(LoroList.prototype, 'toJSON').mockImplementation(function () {
      if (forbidden.has(this.id)) throw new Error('History or transcript body materialized');
      return listJson.call(this);
    });
    const version = doc.oplogVersion().encode();
    try {
      const metadata = await readSessionHistoryMetadata(data.history);
      expect(metadata[0]?.inputConfig).toEqual(config);
      expect(doc.oplogVersion().encode()).toEqual(version);
    } finally {
      mapGuard.mockRestore();
      listGuard.mockRestore();
      data.dispose();
      doc.free();
    }
  }
);

it('reads legacy text-container identities and configuration through metadata only', async () => {
  const doc = new LoroDoc(),
    row = doc.getList('history').pushContainer(new LoroMap());
  const text = (map: LoroMap, key: string, value: string) =>
    map.setContainer(key, new LoroText()).insert(0, value);
  text(row, 'id', 'legacy-user');
  text(row, 'role', 'user');
  text(row, 'timestamp', 'synthetic');
  text(row, 'userId', 'legacy-author');
  const config = row.setContainer('inputConfig', new LoroMap());
  text(config, 'modelId', 'legacy-model');
  text(config, 'modeId', 'legacy-mode');
  row
    .setContainer('items', new LoroList())
    .pushContainer(new LoroMap())
    .setContainer('text', new LoroText())
    .insert(0, 'old payload'.repeat(10000));
  doc.commit();
  const data = createLoroSessionData({ doc, sessionId });
  const full = vi.spyOn(data.history, 'readAll').mockImplementation(() => {
    throw new Error('whole history forbidden');
  });
  try {
    expect(await readSessionHistoryMetadata(data.history)).toMatchObject([
      {
        id: 'legacy-user',
        role: 'user',
        userId: 'legacy-author',
        inputConfig: { modelId: 'legacy-model', modeId: 'legacy-mode' },
      },
    ]);
  } finally {
    full.mockRestore();
    data.dispose();
  }
});
