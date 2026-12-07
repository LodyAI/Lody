import { LoroDoc } from 'loro-crdt';
import { describe, expect, it } from 'vitest';
import { openTodayOutline } from '../src/today-outline';
import {
  addTodayOutlineNodes,
  editTodayOutlineNode,
  formatTodayMentionMarkdown,
  hydrateTodayText,
  moveTodayOutlineNodesWithinPage,
  readTodayOutlineNodes,
  removeTodayOutlineNodes,
  resolveTodayDateInput,
  resolveTodayDateRange,
  searchTodayOutlineNodes,
  serializeTodayOutlineMarkdown,
  updateTodayOutlineTodos,
  createTodayMentionHydrator,
} from '../src/today-outline-ops';

describe('today-outline-ops', () => {
  it('resolves calendar dates accurately across IANA time zones', () => {
    // 2026-12-07T00:30:00+08:00 is still 2026-12-06T16:30:00Z in UTC.
    const instant = new Date('2026-12-06T16:30:00.000Z');
    expect(resolveTodayDateInput('today', { now: instant, timeZone: 'Asia/Shanghai' })).toEqual({
      date: '2026-12-07',
      timeZone: 'Asia/Shanghai',
    });
    expect(resolveTodayDateInput('today', { now: instant, timeZone: 'UTC' })).toEqual({
      date: '2026-12-06',
      timeZone: 'UTC',
    });
    expect(resolveTodayDateInput('yesterday', { now: instant, timeZone: 'Asia/Shanghai' }).date).toBe(
      '2026-12-06'
    );
    expect(
      resolveTodayDateRange({ last: '7d', now: instant, timeZone: 'Asia/Shanghai' })
    ).toEqual({
      from: '2026-12-01',
      to: '2026-12-07',
      timeZone: 'Asia/Shanghai',
    });
  });

  it('hydrates lody:// session, member, and unknown mentions outside fenced code blocks only', () => {
    const hydrate = createTodayMentionHydrator('ws_1');
    const rich = hydrateTodayText(
      [
        'Check [@Fix login](lody://session/s_1?workspace=ws_1) with [@Alice](lody://member/local%3Au1) and [X](lody://mention/custom/k9)',
        '```md',
        'Example: lody://session/s_code?workspace=ws_1',
        '```',
        'Foreign: lody://session/s_other?workspace=ws_2',
      ].join('\n'),
      hydrate
    );

    expect(rich.mentions).toHaveLength(3);
    expect(rich.mentions.map((m) => [m.kind, m.id])).toEqual([
      ['session', 's_1'],
      ['member', 'local:u1'],
      ['custom', 'k9'],
    ]);
    expect(rich.text).toContain('Example: lody://session/s_code?workspace=ws_1');
    expect(rich.text).toContain('Foreign: lody://session/s_other?workspace=ws_2');
  });

  it('keeps multiline text in one node by default and splits subtrees only with outline: true', () => {
    const doc = new LoroDoc();
    const outline = openTodayOutline(doc);

    const [singleId] = addTodayOutlineNodes(outline, {
      workspaceId: 'ws_1',
      text: 'Line 1\n  indented line 2\n  - not a child',
    });
    expect(outline.getAllNodes()).toHaveLength(1);
    expect(outline.getNode(singleId!)?.text).toBe('Line 1\n  indented line 2\n  - not a child');

    const roots = addTodayOutlineNodes(outline, {
      workspaceId: 'ws_1',
      outline: true,
      text: '- [ ] Parent\n  - [x] Child 1\n  - Child 2',
    });
    expect(roots).toHaveLength(1);
    expect(outline.getAllNodes()).toHaveLength(4);
    expect(outline.getNode(roots[0]!)?.todo).toBe('todo');
  });

  it('traverses folded subtrees in read, search, export, and recursive delete guard', () => {
    const doc = new LoroDoc();
    const outline = openTodayOutline(doc);

    const [parentId] = addTodayOutlineNodes(outline, {
      workspaceId: 'ws_1',
      outline: true,
      text: '- [ ] Release plan\n  - [ ] Hidden child [@OAuth](lody://session/s_1?workspace=ws_1)',
    });
    outline.setCollapsed(parentId!, true);

    // Visible snapshot hides the child, but headless ops see the full tree.
    expect(outline.getSnapshot().visible).toHaveLength(1);

    const bounded = readTodayOutlineNodes(outline, { depth: 1 });
    expect(bounded.nodes).toHaveLength(1);
    expect(bounded.nodes[0]!.descendantCount).toBe(1);
    expect(bounded.truncated).toBe(true);

    const hits = searchTodayOutlineNodes(outline, { todo: 'open' });
    expect(hits).toHaveLength(2);
    expect(hits[1]!.ancestors.map((a) => a.id)).toEqual([parentId!]);

    const md = serializeTodayOutlineMarkdown(outline.extract(outline.childIds(null)), (mention) =>
      formatTodayMentionMarkdown(mention, {
        workspaceId: 'ws_1',
        unavailable: mention.kind === 'session',
      })
    );
    expect(md).toContain('[Unavailable session](lody://session/s_1?workspace=ws_1)');

    expect(() => removeTodayOutlineNodes(outline, [parentId!], { recursive: false })).toThrow(
      /without -r\/--recursive/
    );
    const removed = removeTodayOutlineNodes(outline, [parentId!], { recursive: true });
    expect(removed.removed).toEqual([parentId!]);
    expect(outline.getAllNodes()).toHaveLength(0);
  });

  it('protects existing mentions during edit and deduplicates parent+child on move', () => {
    const doc = new LoroDoc();
    const outline = openTodayOutline(doc);

    const [rootA] = addTodayOutlineNodes(outline, {
      workspaceId: 'ws_1',
      text: 'Review [@OAuth](lody://session/s_1?workspace=ws_1)',
    });
    const [childA] = addTodayOutlineNodes(outline, {
      workspaceId: 'ws_1',
      under: rootA,
      text: 'Subtask',
    });
    const [rootB] = addTodayOutlineNodes(outline, {
      workspaceId: 'ws_1',
      text: 'Target bucket',
    });

    expect(() =>
      editTodayOutlineNode(outline, {
        id: rootA!,
        workspaceId: 'ws_1',
        text: 'Review without mention',
      })
    ).toThrow(/drop existing mention/);

    const edited = editTodayOutlineNode(outline, {
      id: rootA!,
      workspaceId: 'ws_1',
      text: 'Updated [@New label](lody://session/s_1?workspace=ws_1)\nSecond line',
    });
    expect(edited.mentions).toHaveLength(1);
    expect(edited.text).toContain('\nSecond line');

    // Conflicting before + after on move is rejected.
    expect(() =>
      moveTodayOutlineNodesWithinPage(outline, [rootA!], { before: rootB!, after: rootB! })
    ).toThrow(/at most one/);

    // Moving [rootA, childA] under rootB must move rootA once without duplicating childA.
    const moved = moveTodayOutlineNodesWithinPage(outline, [rootA!, childA!], { under: rootB! });
    expect(moved).toEqual([rootA!]);
    expect(outline.childIds(rootB!)).toEqual([rootA!]);
    expect(outline.childIds(rootA!)).toEqual([childA!]);

    // Todo update & toggle.
    updateTodayOutlineTodos(outline, [childA!], 'open');
    expect(outline.getNode(childA!)?.todo).toBe('todo');
    updateTodayOutlineTodos(outline, [childA!], 'toggle');
    expect(outline.getNode(childA!)?.todo).toBe('done');
    updateTodayOutlineTodos(outline, [childA!], 'clear');
    expect(outline.getNode(childA!)?.todo).toBeUndefined();
  });
});
