import { LoroDoc } from 'loro-crdt';
import { describe, expect, it } from 'vitest';
import {
  TODAY_MENTION_CHAR,
  openTodayOutline,
  parseTodayPasteText,
  type TodayNodeView,
} from '@lody/shared';
import {
  blockRange,
  parseTodayClipboard,
  resolveBlockKey,
  serializeTodayFragments,
  todayMentionMarkdown,
  topLevelSelection,
} from '../src/components/today/editor/block-selection';
import {
  isTodayImageOnlyCopy,
  readTodayCopyHtmlPayload,
  serializeTodayCopyHtml,
  todayCopyImages,
  todayCopyNodes,
} from '../src/components/today/editor/today-clipboard-html';
import { createTodayAssetId, type TodayFragment, type TodayImageRef } from '@lody/shared';

function outline(text: string) {
  const model = openTodayOutline(new LoroDoc());
  model.paste({ kind: 'page-start' }, parseTodayPasteText(text));
  const visible = model.getSnapshot().visible;
  const id = (label: string) => visible.find((node) => node.text === label)!.id;
  return { model, visible: visible as TodayNodeView[], id };
}

describe('Today block selection', () => {
  it('selects the swept rows in document order, either direction', () => {
    const { visible, id } = outline('a\n  a1\n  a2\nb\nc');
    expect(blockRange(visible, id('c'), id('a2'))).toEqual([id('a2'), id('b'), id('c')]);
  });

  it('keeps only top-level roots so a selected parent carries its children once', () => {
    const { visible, id } = outline('a\n  a1\nb');
    expect(topLevelSelection(visible, [id('a'), id('a1'), id('b')])).toEqual([id('a'), id('b')]);
  });

  it('maps block keys: Backspace deletes, Enter edits, plain characters do nothing', () => {
    const key = (k: string, mods: Partial<KeyboardEvent> = {}) => ({
      key: k,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      ctrlKey: false,
      isComposing: false,
      keyCode: 0,
      ...mods,
    });
    expect(resolveBlockKey(key('Backspace'), 'mac')).toEqual({ type: 'delete' });
    expect(resolveBlockKey(key('Enter'), 'mac')).toEqual({ type: 'edit' });
    expect(resolveBlockKey(key('x'), 'mac')).toBeNull();
    expect(resolveBlockKey(key('ArrowDown', { shiftKey: true }), 'mac')).toEqual({
      type: 'extend',
      step: 1,
    });
    expect(resolveBlockKey(key('c', { metaKey: true }), 'mac')).toBeNull();
    expect(resolveBlockKey(key('Escape'), 'mac')).toEqual({ type: 'clear' });
    expect(resolveBlockKey(key('z', { metaKey: true }), 'mac')).toEqual({ type: 'undo' });
    expect(resolveBlockKey(key('z', { metaKey: true, shiftKey: true }), 'mac')).toEqual({
      type: 'redo',
    });
    expect(resolveBlockKey(key('y', { ctrlKey: true }), 'other')).toEqual({ type: 'redo' });
    expect(resolveBlockKey(key('y', { metaKey: true }), 'mac')).toBeNull();
  });

  it('copies blocks as indented text with mention links plus a payload that pastes back exactly', () => {
    const { model, id } = outline('a\n  b\nc');
    model.insertMention(id('c'), 1, 0, { kind: 'session', id: 'sess-1' });
    const fragments = model.extract([id('a'), id('c')]);
    const plain = serializeTodayFragments(fragments, (mention) =>
      todayMentionMarkdown(mention, { workspaceId: 'ws1', title: 'Fix [login]' })
    );
    expect(plain).toBe('- a\n  - b\n- c[@Fix \\[login\\]](lody://session/sess-1?workspace=ws1)');
    const parsed = parseTodayClipboard({ json: JSON.stringify({ v: 2, fragments }), text: plain });
    expect(parsed).toEqual(fragments);
    const target = openTodayOutline(new LoroDoc());
    target.paste({ kind: 'page-start' }, parsed!);
    expect(target.getAllNodes()[2]!.mentions).toEqual([
      { start: 1, kind: 'session', id: 'sess-1' },
    ]);
  });

  it('turns pasted same-workspace conversation links into mentions, bare or Markdown', async () => {
    const { linkifyTodayText } = await import('../src/components/today/editor/block-selection');
    const { readPastedWorkspaceSessionLink } = await import('../src/lib/session-app-url');
    const resolve = (link: string) =>
      readPastedWorkspaceSessionLink(link, {
        workspaceId: 'ws1',
        workspaceSlug: 'acme',
        allowedOrigins: ['https://lody.ai'],
      })?.sessionId ?? null;
    expect(
      linkifyTodayText(
        'see [@Fix \\[x\\]](lody://session/s1?workspace=ws1), lody://session/s2, https://lody.ai/acme/sessions/s4, and [Child](https://lody.ai/acme/sessions/root?tab=session:s5). Not lody://session/s3?workspace=other or https://lody.ai/other/sessions/s6 or https://example.com/acme/sessions/s7',
        resolve
      )
    ).toEqual({
      text: `see ${TODAY_MENTION_CHAR}, ${TODAY_MENTION_CHAR}, ${TODAY_MENTION_CHAR}, and ${TODAY_MENTION_CHAR}. Not lody://session/s3?workspace=other or https://lody.ai/other/sessions/s6 or https://example.com/acme/sessions/s7`,
      mentions: [
        { start: 4, kind: 'session', id: 's1' },
        { start: 7, kind: 'session', id: 's2' },
        { start: 10, kind: 'session', id: 's4' },
        { start: 17, kind: 'session', id: 's5' },
      ],
    });
  });
});

describe('Today node links and blocks in the clipboard', () => {
  it('turns pasted Today links into Today mentions labelled with their link text', async () => {
    const { linkifyTodayText } = await import('../src/components/today/editor/block-selection');
    const lody = 'lody://today/u1/2026-12-17?workspace=ws1&focus=3%401';
    const resolve = (link: string, label?: string) =>
      link.startsWith('lody://today/') || link.startsWith('https://lody.ai/acme/today')
        ? { kind: 'today', id: lody, ...(label ? { label } : {}) }
        : null;
    expect(
      linkifyTodayText(
        `a ${lody} b [Plan](https://lody.ai/acme/today?member=u1&date=2026-12-17&workspace=ws1&focus=3%401)`,
        resolve
      )
    ).toEqual({
      text: `a ${TODAY_MENTION_CHAR} b ${TODAY_MENTION_CHAR}`,
      mentions: [
        { start: 2, kind: 'today', id: lody },
        { start: 6, kind: 'today', id: lody, label: 'Plan' },
      ],
    });
  });

  it('keeps code blocks, tables and Today mention labels through the clipboard payload', () => {
    const { model, id } = outline('a');
    model.paste({ kind: 'after', nodeId: id('a') }, [
      { text: 'let x', block: { kind: 'code', lang: 'ts' }, children: [] },
    ]);
    model.insertMention(id('a'), 1, 0, {
      kind: 'today',
      id: 'lody://today/u/2026-12-17?workspace=w',
      label: 'Plan',
    });
    const fragments = model.extract(model.getAllNodes().map((node) => node.id));
    expect(parseTodayClipboard({ json: JSON.stringify({ v: 2, fragments }) })).toEqual(fragments);
    expect(fragments[1]).toMatchObject({ block: { kind: 'code', lang: 'ts' } });
    expect(fragments[0]!.mentions?.[0]).toMatchObject({ label: 'Plan' });
  });

  it('reads pasted Markdown with headings and fences as nested nodes and blocks', () => {
    expect(parseTodayClipboard({ text: '# Plan\n\n```sh\npnpm i\n```\n- step' })).toMatchObject([
      {
        text: 'Plan',
        children: [{ text: 'pnpm i', block: { kind: 'code', lang: 'sh' } }, { text: 'step' }],
      },
    ]);
  });
});

describe('Today to-dos in the clipboard and on block keys', () => {
  it('copies to-dos as Markdown tasks and pastes both forms back with their state', () => {
    const { model, id } = outline('- [ ] a\n  - [x] a1\nb');
    const fragments = model.extract([id('a'), id('b')]);
    const text = serializeTodayFragments(fragments, () => '');
    expect(text).toBe('- [ ] a\n  - [x] a1\n- b');
    const state = (parsed: ReturnType<typeof parseTodayClipboard>) =>
      parsed!.map((fragment) => [fragment.todo, fragment.children.map((child) => child.todo)]);
    expect(state(parseTodayClipboard({ text }))).toEqual([
      ['todo', ['done']],
      [undefined, []],
    ]);
    expect(state(parseTodayClipboard({ json: JSON.stringify({ v: 2, fragments }) }))).toEqual([
      ['todo', ['done']],
      [undefined, []],
    ]);
  });

  it('Mod+Enter cycles the to-do state; plain Enter still edits', () => {
    const key = (mods: Partial<KeyboardEvent>) => ({
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      metaKey: false,
      ctrlKey: false,
      isComposing: false,
      keyCode: 13,
      ...mods,
    });
    expect(resolveBlockKey(key({ metaKey: true }), 'mac')).toEqual({ type: 'cycle-todo' });
    expect(resolveBlockKey(key({ ctrlKey: true }), 'other')).toEqual({ type: 'cycle-todo' });
    expect(resolveBlockKey(key({ metaKey: true, isComposing: true }), 'mac')).toBeNull();
    expect(resolveBlockKey(key({}), 'mac')).toEqual({ type: 'edit' });
  });
});

describe('Today convert-to-task prompt', () => {
  it('is the node text followed by its children as an indented list, folded ones included', async () => {
    const { buildConvertPrompt } = await import('../src/components/today/editor/block-selection');
    const { model, id } = outline('Refactor sync\n  keep it deterministic\n    no sleeps\nother');
    model.setCollapsed(id('Refactor sync'), true);
    model.insertMentionNode(
      { parentId: id('Refactor sync'), index: 9 },
      { kind: 'session', id: 'sess-7' }
    );
    model.insertMention(id('Refactor sync'), 0, 0, { kind: 'session', id: 'sess-1' });
    const [fragment] = model.extract([id('Refactor sync')]);
    const link = (mention: { id: string }) => `[@${mention.id}](lody://session/${mention.id})`;
    expect(buildConvertPrompt(fragment!, link)).toBe(
      '[@sess-1](lody://session/sess-1)Refactor sync\n- keep it deterministic\n  - no sleeps\n- [@sess-7](lody://session/sess-7)'
    );
  });
});

describe('Today convert-to-task prompt with blocks and images', () => {
  const chart = (seed: number, alt?: string): TodayImageRef => ({
    assetId: createTodayAssetId(seed, (bytes) => bytes.fill(seed)),
    transport: 'cloud',
    mime: 'image/png',
    bytes: 10,
    width: 8,
    height: 4,
    ...(alt ? { alt } : {}),
  });

  it('keeps the node and its children whole: to-dos, code, tables and image links', async () => {
    const { buildConvertPrompt, TODAY_CONVERT_IMAGE_HINT } = await import(
      '../src/components/today/editor/block-selection'
    );
    const fragment: TodayFragment = {
      text: 'Fix [the] chart',
      todo: 'todo',
      image: chart(1, 'p95 [week]'),
      children: [
        { text: 'retry()\n  .run()', block: { kind: 'code', lang: 'ts' }, children: [] },
        {
          text: '| A | B |\n| --- | --- |\n| 1 | 2 |',
          block: { kind: 'table' },
          children: [],
        },
        { text: '', image: chart(2), children: [] },
      ],
    };
    const links = new Map([
      [chart(1).assetId, 'https://lody.ai/acme/today?member=u&date=2026-12-18&workspace=ws&focus=1%400'],
      [chart(2).assetId, 'lody://today/u/2026-12-18?workspace=ws&focus=3%400'],
    ]);
    const prompt = buildConvertPrompt(fragment, () => '', [], (image) => links.get(image.assetId) ?? null);
    expect(prompt).toBe(
      [
        '[ ] Fix [the] chart',
        '![p95 week](https://lody.ai/acme/today?member=u&date=2026-12-18&workspace=ws&focus=1%400)',
        '```ts',
        'retry()',
        '  .run()',
        '```',
        '| A | B |',
        '| --- | --- |',
        '| 1 | 2 |',
        '- ![](lody://today/u/2026-12-18?workspace=ws&focus=3%400)',
        '',
        TODAY_CONVERT_IMAGE_HINT,
      ].join('\n')
    );
    expect(TODAY_CONVERT_IMAGE_HINT).toContain('lody_today');
    expect(TODAY_CONVERT_IMAGE_HINT).toContain('getImage');
    expect(TODAY_CONVERT_IMAGE_HINT).toContain('lody today image get');
  });

  it('writes a code or table node itself as its block, and adds no hint without images', async () => {
    const { buildConvertPrompt } = await import('../src/components/today/editor/block-selection');
    const code: TodayFragment = {
      text: 'a < b',
      block: { kind: 'code', lang: 'sh' },
      children: [{ text: 'run it', children: [] }],
    };
    expect(buildConvertPrompt(code, () => '')).toBe('```sh\na < b\n```\n- run it');
  });
});

describe('Today Mod+A on a block selection', () => {
  it('climbs one ancestor per press, to the common ancestor of several, then the whole day, then stops', async () => {
    const { escalateSelection } = await import('../src/components/today/editor/block-selection');
    const { visible, id } = outline('a\n  b\n    c\n    d\n  e\nf');
    expect(escalateSelection(visible, [id('c')])).toEqual([id('b')]);
    expect(escalateSelection(visible, [id('b')])).toEqual([id('a')]);
    expect(escalateSelection(visible, [id('c'), id('e')])).toEqual([id('a')]);
    expect(escalateSelection(visible, [id('a')])).toEqual([id('a'), id('f')]);
    expect(escalateSelection(visible, [id('c'), id('f')])).toEqual([id('a'), id('f')]);
    expect(escalateSelection(visible, [id('a'), id('f')])).toBeNull();
  });
});

describe('Today convert-to-task prompt with ancestors', () => {
  it('nests the node and its subtree under its parents, outermost first', async () => {
    const { buildConvertPrompt } = await import('../src/components/today/editor/block-selection');
    const { model, id } = outline(
      'Launch\n  Docs\n    Write the guide\n      cover install\n    other'
    );
    const [fragment] = model.extract([id('Write the guide')]);
    const ancestors = [id('Launch'), id('Docs')].map((nodeId) => {
      const node = model.getNode(nodeId)!;
      return { text: node.text, mentions: [...node.mentions] };
    });
    expect(buildConvertPrompt(fragment!, () => '', ancestors)).toBe(
      '- Launch\n  - Docs\n    - Write the guide\n      - cover install'
    );
    expect(buildConvertPrompt(fragment!, () => '')).toBe('Write the guide\n- cover install');
  });
});

describe('Today block selection covers subtrees', () => {
  it('shows every descendant of a selected parent as selected, since it is deleted with it', async () => {
    const { selectionCovers } = await import('../src/components/today/editor/block-selection');
    const { visible, id } = outline('p\n  c1\n  c2\n  c3\nq');
    const range = blockRange(visible, id('c2'), id('p'));
    expect(range).toEqual([id('p'), id('c1'), id('c2')]);
    const covered = selectionCovers(visible, range);
    expect([...covered].sort()).toEqual([id('p'), id('c1'), id('c2'), id('c3')].sort());
    expect(covered.has(id('q'))).toBe(false);
  });
});

describe('Today block selection keyboard extension', () => {
  it('extends past the children a selected parent already covers, and stops at the day edge', async () => {
    const { extendFocus } = await import('../src/components/today/editor/block-selection');
    const { visible, id } = outline('p\n  c1\n  c2\ns');
    expect(extendFocus(visible, id('p'), id('p'), 1)).toBe(id('s'));
    expect(extendFocus(visible, id('c2'), id('c2'), -1)).toBe(id('c1'));
    expect(extendFocus(visible, id('s'), id('p'), 1)).toBe(id('c1'));
    expect(extendFocus(visible, id('s'), id('s'), 1)).toBeNull();
    expect(extendFocus(visible, id('p'), id('p'), -1)).toBeNull();
  });
});

describe('Today copied blocks as HTML for other editors', () => {
  const chart: TodayImageRef = {
    assetId: createTodayAssetId(1, (bytes) => bytes.fill(1)),
    transport: 'cloud',
    mime: 'image/png',
    bytes: 10,
    width: 1200,
    height: 600,
    displayWidth: 320,
    alt: 'p95 <week>',
  };
  const fragments: TodayFragment[] = [
    {
      text: `Plan with ${TODAY_MENTION_CHAR}`,
      mentions: [{ start: 10, kind: 'session', id: 's1' }],
      children: [
        { text: 'Ship', todo: 'todo', children: [] },
        { text: 'Tests', todo: 'done', children: [] },
        { text: 'a < b && c', block: { kind: 'code', lang: 'ts' }, children: [] },
      ],
    },
    {
      text: '| Name | Value |\n| --- | ---: |\n| p95 | 42 ms |',
      block: { kind: 'table' },
      children: [],
    },
    { text: 'Chart', image: chart, children: [] },
    { text: '', image: { ...chart, alt: undefined }, children: [] },
  ];
  const nodes = todayCopyNodes({ childIds: () => [] }, [], fragments);
  const html = (image: 'data' | 'link') =>
    serializeTodayCopyHtml(nodes, {
      payload: '{"v":2,"x":"<&>"}',
      mention: (mention) => ({ label: `@Title ${mention.id}`, href: 'https://lody.ai/w/sessions/s1' }),
      image: (_node, ref) =>
        image === 'data'
          ? { kind: 'data', src: 'data:image/jpeg;base64,AAAA' }
          : { kind: 'link', label: `Image: ${ref.alt ?? 'Image'} (Open in Lody)`, href: 'lody://today/n' },
    });

  it('writes lists, to-dos, code, tables, mentions and inline images', () => {
    expect(html('data')).toBe(
      '<meta charset="utf-8"><div data-lody-today="{&quot;v&quot;:2,&quot;x&quot;:&quot;&lt;&amp;&gt;&quot;}">' +
        '<ul><li>Plan with <a href="https://lody.ai/w/sessions/s1">@Title s1</a>' +
        '<ul><li>☐ Ship</li><li>☑ Tests</li></ul>' +
        '<pre style="white-space:pre;font-family:monospace"><code class="language-ts">a &lt; b &amp;&amp; c</code></pre>' +
        '</li></ul>' +
        '<table style="border-collapse:collapse"><thead><tr>' +
        '<th style="border:1px solid #d0d7de;padding:4px 8px">Name</th>' +
        '<th style="border:1px solid #d0d7de;padding:4px 8px;text-align:right">Value</th>' +
        '</tr></thead><tbody><tr>' +
        '<td style="border:1px solid #d0d7de;padding:4px 8px">p95</td>' +
        '<td style="border:1px solid #d0d7de;padding:4px 8px;text-align:right">42 ms</td>' +
        '</tr></tbody></table>' +
        '<ul><li>Chart<br><img src="data:image/jpeg;base64,AAAA" alt="p95 &lt;week&gt;" width="320"></li>' +
        '<li><img src="data:image/jpeg;base64,AAAA" alt="" width="320"></li></ul></div>'
    );
  });

  it('writes an image that is not inline as a link line to its node', () => {
    expect(html('link')).toContain(
      '<li>Chart<br><a href="lody://today/n">Image: p95 &lt;week&gt; (Open in Lody)</a></li>'
    );
  });

  it('carries the structured payload so a Today paste of the HTML alone is exact', () => {
    expect(readTodayCopyHtmlPayload(html('link'))).toBe('{"v":2,"x":"<&>"}');
    expect(readTodayCopyHtmlPayload('<p>elsewhere</p>')).toBeNull();
  });

  it('finds images in document order and tells an image-only copy from one with text', () => {
    expect(todayCopyImages(nodes).map(({ node }) => node.fragment.text)).toEqual(['Chart', '']);
    expect(isTodayImageOnlyCopy(nodes)).toBe(false);
    expect(isTodayImageOnlyCopy(nodes.slice(3))).toBe(true);
    expect(isTodayImageOnlyCopy(nodes.slice(2, 3))).toBe(false);
  });

  it('pairs copied fragments with their node ids only when the shapes agree', () => {
    const { model, id } = outline('a\n  a1\nb');
    const ids = [id('a'), id('b')];
    const copied = todayCopyNodes(model, ids, model.extract(ids));
    expect(copied.map((node) => node.id)).toEqual(ids);
    expect(copied[0]!.children[0]!.id).toBe(id('a1'));
    const two = [
      { text: 'x', children: [] },
      { text: 'y', children: [] },
    ];
    const mismatched = todayCopyNodes(model, [id('a')], [{ text: 'a', children: two }]);
    expect(mismatched[0]!.children.map((node) => node.id)).toEqual([null, null]);
  });
});
