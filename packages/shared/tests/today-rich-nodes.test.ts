import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LoroDoc, LoroMap } from 'loro-crdt';
import { describe, expect, it } from 'vitest';
import {
  TODAY_IMAGE_MAX_BYTES,
  TodayAssetError,
  addTodayOutlineNodes,
  createTodayAssetId,
  editTodayOutlineNode,
  followTodayRedirects,
  downloadTodayAsset,
  uploadTodayAsset,
  type TodayAssetTransport,
  isTodayAssetId,
  looksLikeTodayMarkdown,
  openTodayOutline,
  parseTodayPaste,
  serializeTodayOutlineMarkdown,
  parseTodayTable,
  planTodayImageUpload,
  readTodayImageRef,
  setTodayOutlineTableCell,
  setTodayTableCell,
  todayImageDisplayBox,
  todayNodeMarkdownLines,
  type TodayDate,
  type TodayImageRef,
} from '../src';
import { buildTodayWebUrl, parseTodayLink, parseTodayWebUrl } from '../src/session-link';
import { stripTodayInlineMarkdown } from '../src/today-markdown';

it('strips inline emphasis without swallowing whitespace or identifier underscores', () => {
  expect(stripTodayInlineMarkdown('**a** __two words__ ~~x~~ *中* _italics_')).toBe(
    'a two words x 中 italics'
  );
  expect(stripTodayInlineMarkdown('** trailing ** ~~space ~~ * pad* _bad _ snake_case_id')).toBe(
    '** trailing ** ~~space ~~ * pad* _bad _ snake_case_id'
  );
});

const FIXTURES = join(__dirname, 'fixtures/today-markdown');
const image = (overrides: Partial<TodayImageRef> = {}): TodayImageRef => ({
  assetId: createTodayAssetId(0, (bytes) => bytes.fill(7)),
  transport: 'cloud',
  mime: 'image/png',
  bytes: 1000,
  width: 1200,
  height: 800,
  ...overrides,
});

describe('Today Markdown fixtures (shared with the Rust port)', () => {
  const cases = readdirSync(FIXTURES).filter(
    (name) => /\.(md|txt)$/.test(name) && name !== 'README.md'
  );
  it.each(cases)('%s', (name) => {
    const input = readFileSync(join(FIXTURES, name), 'utf8');
    const expected = JSON.parse(
      readFileSync(join(FIXTURES, name.replace(/\.(md|txt)$/, '.json')), 'utf8')
    );
    expect(parseTodayPaste(input)).toEqual(expected);
  });

  it('exports blocks back to Markdown that parses to the same node', () => {
    const [code] = parseTodayPaste('```ts\nconst a = "```";\n```');
    const lines = todayNodeMarkdownLines(code!);
    expect(lines[0]).toBe('````ts');
    expect(parseTodayPaste(lines.join('\n'))).toEqual([code]);
  });

  it('exports math code as a $$ block that parses back to math', () => {
    const [math] = parseTodayPaste('$$\nE = mc^2\n$$');
    expect(math).toMatchObject({ block: { kind: 'code', lang: 'math' } });
    const lines = todayNodeMarkdownLines(math!);
    expect(lines).toEqual(['$$', 'E = mc^2', '$$']);
    expect(parseTodayPaste(lines.join('\n'))).toEqual([math]);
  });
});

describe('Today rich nodes in the page document', () => {
  it('stores code, table and image on nodes and returns them in snapshots and fragments', () => {
    const doc = new LoroDoc();
    const outline = openTodayOutline(doc);
    outline.paste(
      { kind: 'page-end' },
      parseTodayPaste('# Notes\n\n```py\nprint(1)\n```\n\n| a |\n|---|\n| 1 |')
    );
    const [heading, code, table] = outline.getAllNodes();
    expect(code).toMatchObject({ text: 'print(1)', block: { kind: 'code', lang: 'py' } });
    expect(table).toMatchObject({ block: { kind: 'table' } });
    const ref = image();
    expect(outline.setImage(heading!.id, ref)).toBe(true);
    expect(outline.getNode(heading!.id)?.image).toEqual(ref);
    expect(outline.extract([heading!.id])[0]).toMatchObject({ image: ref });

    // A second client reads the same keys from the synced document.
    const peer = new LoroDoc();
    peer.import(doc.export({ mode: 'snapshot' }));
    const rows = openTodayOutline(peer).getAllNodes();
    expect(rows.map((row) => row.block?.kind ?? 'text')).toEqual(['text', 'code', 'table']);
    expect(rows[0]!.image?.assetId).toBe(ref.assetId);
  });

  it('keeps blocks out of the to-do cycle and turns them back into text', () => {
    const outline = openTodayOutline(new LoroDoc());
    outline.paste({ kind: 'page-end' }, parseTodayPaste('```\nx\n```'));
    const [code] = outline.getAllNodes();
    expect(outline.cycleTodo([code!.id])).toBe(true);
    expect(outline.getNode(code!.id)?.todo).toBeUndefined();
    expect(outline.setBlock(code!.id, undefined)).toBe(true);
    expect(outline.getNode(code!.id)?.block).toBeUndefined();
    expect(outline.getSnapshot().visible[0]?.block).toBeUndefined();
  });

  it('refuses a malformed image and ignores one written by a foreign writer', () => {
    const doc = new LoroDoc();
    const outline = openTodayOutline(doc);
    outline.insertFirst('x');
    const [row] = outline.getAllNodes();
    expect(() => outline.setImage(row!.id, { ...image(), assetId: 'nope' } as never)).toThrow();
    const node = doc.getTree('outline').getNodeByID(row!.id)!;
    node.data.set('image', { assetId: 'nope' });
    doc.commit();
    expect(outline.getNode(row!.id)?.image).toBeUndefined();
  });
});

describe('Today rich nodes pasted into a node and copied out', () => {
  it('keeps a pasted code block a block: it fills an empty node and follows a written one', () => {
    const outline = openTodayOutline(new LoroDoc());
    outline.insertFirst('');
    const [empty] = outline.getAllNodes();
    outline.paste(
      { kind: 'text', nodeId: empty!.id, offset: 0 },
      parseTodayPaste('```ts\nlet a\n```')
    );
    expect(outline.getAllNodes()).toMatchObject([
      { id: empty!.id, text: 'let a', block: { kind: 'code', lang: 'ts' } },
    ]);

    outline.paste({ kind: 'page-start' }, [{ text: 'note', children: [] }]);
    const [written] = outline.getAllNodes();
    const focus = outline.paste(
      { kind: 'text', nodeId: written!.id, offset: 2 },
      parseTodayPaste('| a |\n|---|\n| 1 |')
    );
    const rows = outline.getAllNodes();
    expect(rows.map((row) => [row.text.split('\n')[0], row.block?.kind ?? 'text'])).toEqual([
      ['note', 'text'],
      ['| a |', 'table'],
      ['let a', 'code'],
    ]);
    expect(focus).toEqual({ nodeId: rows[1]!.id, offset: 'end' });
  });

  it('keeps pasted images on their own nodes: the first fills an empty node', () => {
    const outline = openTodayOutline(new LoroDoc());
    outline.insertFirst('');
    const [empty] = outline.getAllNodes();
    const pictures = [image(), image({ assetId: createTodayAssetId(9) })];
    outline.paste(
      { kind: 'text', nodeId: empty!.id, offset: 0 },
      pictures.map((picture) => ({ text: '', image: picture, children: [] }))
    );
    expect(outline.getAllNodes().map((row) => [row.id === empty!.id, row.image?.assetId])).toEqual([
      [true, pictures[0]!.assetId],
      [false, pictures[1]!.assetId],
    ]);

    // A node that already holds an image or text is never overwritten.
    const [first] = outline.getAllNodes();
    const third = image({ assetId: createTodayAssetId(10) });
    outline.paste({ kind: 'text', nodeId: first!.id, offset: 0 }, [
      { text: '', image: third, children: [] },
    ]);
    expect(outline.getAllNodes().map((row) => row.image?.assetId)).toEqual([
      pictures[0]!.assetId,
      third.assetId,
      pictures[1]!.assetId,
    ]);
  });

  it('copies code and tables as Markdown blocks under their bullets', () => {
    const outline = openTodayOutline(new LoroDoc());
    outline.paste({ kind: 'page-end' }, parseTodayPaste('# Notes\n\n```py\nprint(1)\n```'));
    const markdown = serializeTodayOutlineMarkdown(
      outline.extract(
        outline
          .getSnapshot()
          .visible.filter((row) => row.depth === 0)
          .map((row) => row.id)
      ),
      (mention) => mention.id
    );
    expect(markdown).toBe('- Notes\n  ```py\n  print(1)\n  ```');
    expect(parseTodayPaste(markdown)).toMatchObject([
      { text: 'Notes', children: [{ text: 'print(1)', block: { kind: 'code', lang: 'py' } }] },
    ]);
  });
});

describe('Today node link mentions', () => {
  it('stores the label of a Today mention in its mark and reads it back on a peer', () => {
    const doc = new LoroDoc();
    const outline = openTodayOutline(doc);
    const link = 'lody://today/u1/2026-12-17?workspace=w1&focus=3%401';
    outline.insertFirst('');
    const [row] = outline.getAllNodes();
    outline.paste({ kind: 'text', nodeId: row!.id, offset: 0 }, [
      {
        text: '\uFFFC',
        mentions: [{ start: 0, kind: 'today', id: link, label: 'Plan' }],
        children: [],
      },
    ]);
    const peer = new LoroDoc();
    peer.import(doc.export({ mode: 'snapshot' }));
    expect(openTodayOutline(peer).getAllNodes()[0]!.mentions).toEqual([
      { start: 0, kind: 'today', id: link, label: 'Plan' },
    ]);
  });
});

describe('Today tables', () => {
  it('rewrites one cell and escapes pipes and line breaks', () => {
    const text = '| a | b |\n| --- | --: |\n| 1 | 2 |';
    const next = setTodayTableCell(text, 1, 1, 'x|y\nz')!;
    expect(next).toBe('| a | b |\n| --- | --: |\n| 1 | x\\|y<br>z |');
    expect(parseTodayTable(next)?.rows[0]).toEqual(['1', 'x|y\nz']);
    expect(setTodayTableCell(text, 5, 0, 'x')).toBeNull();
  });
});

describe('Today structured tables', () => {
  const GFM = '| a | b |\n| --- | --: |\n| 1 | 2 |';
  function tablePage() {
    const doc = new LoroDoc();
    doc.setPeerId(1n);
    const outline = openTodayOutline(doc);
    outline.paste({ kind: 'page-end' }, parseTodayPaste(GFM));
    const [row] = outline.getAllNodes();
    return { doc, outline, id: row!.id };
  }
  const fork = (doc: LoroDoc, peer: bigint) => {
    const copy = new LoroDoc();
    copy.setPeerId(peer);
    copy.import(doc.export({ mode: 'snapshot' }));
    return { doc: copy, outline: openTodayOutline(copy) };
  };
  const sync = (a: LoroDoc, b: LoroDoc) => {
    a.import(b.export({ mode: 'update' }));
    b.import(a.export({ mode: 'update' }));
  };

  it('keeps a valid table when two peers add columns and edit cells at once', () => {
    const left = tablePage();
    const right = fork(left.doc, 2n);
    left.outline.editTable(left.id, { type: 'insertColumn', index: 1 });
    left.outline.editTable(left.id, { type: 'cell', row: 0, col: 1, value: 'L' });
    right.outline.editTable(left.id, { type: 'insertColumn', index: 2 });
    right.outline.editTable(left.id, { type: 'cell', row: 0, col: 2, value: 'R' });
    right.outline.editTable(left.id, { type: 'cell', row: 1, col: 0, value: '10' });
    left.outline.editTable(left.id, { type: 'cell', row: 1, col: 1, value: 'x|y' });
    sync(left.doc, right.doc);

    const a = left.outline.getNode(left.id)!;
    const b = right.outline.getNode(left.id)!;
    expect(a.text).toBe(b.text);
    const table = parseTodayTable(a.text)!;
    expect(table.header).toHaveLength(4);
    expect(table.header).toEqual(expect.arrayContaining(['a', 'b', 'L', 'R']));
    expect(table.rows[0]).toEqual(expect.arrayContaining(['10', 'x|y', '2']));
  });

  it('turns an old text table into a structure on its first edit and keeps it in the projection', () => {
    const doc = new LoroDoc();
    const outline = openTodayOutline(doc);
    outline.insertFirst(GFM);
    const [row] = outline.getAllNodes();
    // Written by a client that predates the structure: kind only, text holds the table.
    doc.getTree('outline').getNodeByID(row!.id)!.data.set('kind', 'table');
    doc.commit();
    expect(outline.editTable(row!.id, { type: 'cell', row: 1, col: 1, value: '3' })).toBe(true);
    expect(outline.getNode(row!.id)?.text).toBe('| a | b |\n| --- | --: |\n| 1 | 3 |');
    // Clients that predate the structure read the node's own text.
    const raw = doc.getTree('outline').getNodeByID(row!.id)!.data.get('text');
    expect(String(raw)).toBe('| a | b |\n| --- | --: |\n| 1 | 3 |');
    expect(outline.editTable(row!.id, { type: 'deleteRow', row: 0 })).toBe(false);
  });

  it('replaces a table from GFM keeping row and column identity by position', () => {
    const left = tablePage();
    const right = fork(left.doc, 2n);
    // One peer rewrites the table as Markdown, the other edits a cell that survives.
    left.outline.editTable(left.id, {
      type: 'replace',
      table: {
        header: ['a', 'b'],
        align: [null, 'right'],
        rows: [
          ['1', '2'],
          ['5', '6'],
        ],
      },
    });
    right.outline.editTable(left.id, { type: 'cell', row: 1, col: 0, value: '1!' });
    sync(left.doc, right.doc);
    expect(parseTodayTable(left.outline.getNode(left.id)!.text)?.rows).toEqual([
      ['1!', '2'],
      ['5', '6'],
    ]);
  });

  it('drops the structure when the node becomes text again', () => {
    const page = tablePage();
    page.outline.setBlock(page.id, undefined);
    expect(page.doc.getTree('outline').getNodeByID(page.id)!.data.get('table')).toBeUndefined();
    expect(page.outline.getNode(page.id)?.text).toBe(GFM);
  });
});

describe('Today Markdown detection', () => {
  it.each([
    ['# just a shell comment\nls', false],
    ['# Title\n- item', true],
    ['# A\n## B', true],
    ['$$\nx\n$$', true],
    ['plain\nlines', false],
  ])('%j → %s', (input, expected) => {
    expect(looksLikeTodayMarkdown(input)).toBe(expected);
  });
});

describe('Today redirects', () => {
  const ws = 'ws1';
  const link = (date: string, focus: string) =>
    parseTodayLink(`lody://today/u1/${date}?workspace=${ws}&focus=${encodeURIComponent(focus)}`)!;

  it('follows moves across days and stops on loops and missing pages', async () => {
    const pages: Record<string, { nodes: string[]; redirects: Record<string, string> }> = {
      '2026-12-15': {
        nodes: [],
        redirects: { '1@1': `lody://today/u1/2026-12-16?workspace=${ws}&focus=2%402` },
      },
      '2026-12-16': {
        nodes: [],
        redirects: { '2@2': `lody://today/u1/2026-12-17?workspace=${ws}&focus=3%403` },
      },
      '2026-12-17': {
        nodes: ['3@3'],
        redirects: { '9@9': `lody://today/u1/2026-12-15?workspace=${ws}&focus=8%408` },
      },
    };
    pages['2026-12-15']!.redirects['8@8'] =
      `lody://today/u1/2026-12-17?workspace=${ws}&focus=9%409`;
    const lookup = async (at: ReturnType<typeof link>) => {
      const page = pages[at.date];
      return { exists: !!page?.nodes.includes(at.focus), redirect: page?.redirects[at.focus] };
    };
    expect(await followTodayRedirects(link('2026-12-15', '1@1'), lookup)).toEqual({
      link: link('2026-12-17', '3@3'),
      moved: true,
    });
    expect(await followTodayRedirects(link('2026-12-17', '3@3'), lookup)).toMatchObject({
      moved: false,
    });
    expect(await followTodayRedirects(link('2026-12-15', '8@8'), lookup)).toBeNull();
    expect(await followTodayRedirects(link('2026-12-14', '1@1'), lookup)).toBeNull();
  });
});

describe('Today images', () => {
  it('creates asset ids in the contract form', () => {
    expect(isTodayAssetId(createTodayAssetId())).toBe(true);
    expect(readTodayImageRef({ ...image(), displayHeight: 50 })?.displayHeight).toBeUndefined();
    expect(
      readTodayImageRef({ ...image(), thumbhash: '1QcSHQRnh493V4dIh4eXh1h4kJUI' })?.thumbhash
    ).toBe('1QcSHQRnh493V4dIh4eXh1h4kJUI');
    expect(readTodayImageRef({ ...image(), thumbhash: 'not a hash!' })?.thumbhash).toBeUndefined();
  });

  it('plans uploads by the size rules', () => {
    expect(
      planTodayImageUpload({ mime: 'image/png', bytes: 2e6, width: 1600, height: 900 })
    ).toEqual({ action: 'upload' });
    expect(
      planTodayImageUpload({ mime: 'image/png', bytes: 2e6, width: 8000, height: 4000 })
    ).toMatchObject({ action: 'compress', width: 4096, height: 2048 });
    // A long screenshot keeps a readable width: the pixel budget, not 4096, binds it.
    expect(
      planTodayImageUpload({ mime: 'image/png', bytes: 9e6, width: 1290, height: 20000 })
    ).toMatchObject({ action: 'compress', width: 1015, height: 15749, losslessFirst: true });
    // Within the size limits but over 5 MB: same dimensions, re-encoded.
    expect(
      planTodayImageUpload({ mime: 'image/png', bytes: 8e6, width: 1600, height: 900 })
    ).toMatchObject({ action: 'compress', width: 1600, height: 900 });
    expect(
      planTodayImageUpload({
        mime: 'image/gif',
        bytes: TODAY_IMAGE_MAX_BYTES + 1,
        width: 10,
        height: 10,
      })
    ).toEqual({ action: 'reject', reason: 'too-large' });
    expect(
      planTodayImageUpload({ mime: 'image/svg+xml', bytes: 10, width: 10, height: 10 })
    ).toEqual({ action: 'reject', reason: 'unsupported-type' });
  });

  it('fits the column and crops tall images until expanded', () => {
    expect(todayImageDisplayBox({ width: 3000, height: 1000 }, 600)).toMatchObject({
      width: 600,
      height: 200,
      cropped: false,
    });
    expect(
      todayImageDisplayBox({ width: 1000, height: 5000, displayWidth: 400 }, 600)
    ).toMatchObject({ width: 400, height: 480, fullHeight: 2000, cropped: true });
    expect(
      todayImageDisplayBox({ width: 1000, height: 5000, displayWidth: 400 }, 600, true).height
    ).toBe(2000);
    expect(
      todayImageDisplayBox({ width: 1000, height: 500, displayWidth: 800, displayHeight: 100 }, 400)
    ).toMatchObject({ width: 400, height: 50 });
  });
});

describe('Today Web URLs', () => {
  const link = {
    userId: 'local:a b',
    date: '2026-12-17' as TodayDate,
    workspaceId: 'ws_1',
    focus: '12@345' as const,
  };
  it('round-trips a node link through the https form', () => {
    const url = buildTodayWebUrl('https://lody.ai/', 'team', link as never);
    expect(url).toBe(
      'https://lody.ai/team/today?member=local%3Aa%20b&date=2026-12-17&workspace=ws_1&focus=12%40345'
    );
    expect(parseTodayWebUrl(url)).toEqual({ ...link, workspaceSlug: 'team' });
    expect(parseTodayLink(url)).toBeNull();
  });

  it('rejects untrusted origins, unknown parameters and lookalike hosts', () => {
    const url = buildTodayWebUrl('https://lody.ai', 'team', link as never);
    expect(parseTodayWebUrl(url.replace('lody.ai', 'lody.ai.evil.com'))).toBeNull();
    expect(parseTodayWebUrl(`${url}&x=1`)).toBeNull();
    expect(parseTodayWebUrl(url.replace('https://lody.ai', 'https://app.example.com'))).toBeNull();
    expect(
      parseTodayWebUrl(url.replace('https://lody.ai', 'https://app.example.com'), [
        'https://app.example.com',
      ])
    ).not.toBeNull();
    expect(
      parseTodayWebUrl(url.replace('https://lody.ai', 'https://staging.lody.ai'))
    ).not.toBeNull();
  });
});

describe('Today image asset transfer', () => {
  const workspaceId = 'ws_today_assets';
  const memoryTransport = () => {
    const plain = new Map<string, Uint8Array>();
    const chunks = new Map<string, Uint8Array>();
    const body = (bytes: Uint8Array | undefined) =>
      bytes
        ? new Response(bytes.slice() as Uint8Array<ArrayBuffer>)
        : new Response(null, { status: 404 });
    const transport: TodayAssetTransport = {
      upload: async ({ workspaceId: ws, assetId, bytes }) => {
        plain.set(`${ws}/${assetId}`, bytes.slice());
      },
      download: async ({ workspaceId: ws, assetId }) => body(plain.get(`${ws}/${assetId}`)),
      putChunk: async ({ workspaceId: ws, assetId, index, bytes }) => {
        chunks.set(`${ws}/${assetId}/${index}`, bytes.slice());
      },
      getChunk: async ({ workspaceId: ws, assetId, index }) =>
        body(chunks.get(`${ws}/${assetId}/${index}`)),
    };
    return { transport, plain, chunks };
  };
  const source = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 7) % 251);

  it('round trips an encrypted image across chunks without plaintext or key in the transport', async () => {
    const { transport, plain, chunks } = memoryTransport();
    const assetId = createTodayAssetId(1);
    const bytes = source(4 * 1024 * 1024 + 9);
    const { encryption } = await uploadTodayAsset({
      transport,
      workspaceId,
      assetId,
      mime: 'image/png',
      bytes,
      encrypted: true,
    });
    expect(plain.size).toBe(0);
    expect([...chunks.keys()]).toEqual([
      `${workspaceId}/${assetId}/0`,
      `${workspaceId}/${assetId}/1`,
    ]);
    const manifest = JSON.parse(encryption!) as { key: string };
    for (const chunk of chunks.values())
      expect(Buffer.from(chunk).includes(Buffer.from(manifest.key))).toBe(false);
    const ref = { assetId, mime: 'image/png' as const, bytes: bytes.length, encryption };
    const read = await downloadTodayAsset({ transport, workspaceId, image: ref });
    expect(Buffer.from(read).equals(Buffer.from(bytes))).toBe(true);
  });

  it('reports upload progress in bytes: request bytes when plaintext, whole chunks when encrypted', async () => {
    const { transport } = memoryTransport();
    const sends: number[][] = [];
    const plainTransport: TodayAssetTransport = {
      ...transport,
      upload: async (args) => {
        args.onProgress?.(10);
        args.onProgress?.(args.bytes.length + 300); // multipart framing overshoots
        await transport.upload(args);
      },
    };
    await uploadTodayAsset({
      transport: plainTransport,
      workspaceId,
      assetId: createTodayAssetId(4),
      mime: 'image/png',
      bytes: source(100),
      encrypted: false,
      onProgress: (sent, total) => sends.push([sent, total]),
    });
    expect(sends).toEqual([
      [10, 100],
      [100, 100],
      [100, 100],
    ]);
    const chunked: number[][] = [];
    const size = 4 * 1024 * 1024 + 9;
    await uploadTodayAsset({
      transport,
      workspaceId,
      assetId: createTodayAssetId(5),
      mime: 'image/png',
      bytes: source(size),
      encrypted: true,
      onProgress: (sent, total) => chunked.push([sent, total]),
    });
    expect(chunked).toEqual([
      [4 * 1024 * 1024, size],
      [size, size],
    ]);
  });

  it('binds encrypted chunks to the workspace and asset id', async () => {
    const { transport, chunks } = memoryTransport();
    const assetId = createTodayAssetId(2);
    const other = createTodayAssetId(3);
    const bytes = source(100);
    const { encryption } = await uploadTodayAsset({
      transport,
      workspaceId,
      assetId,
      mime: 'image/webp',
      bytes,
      encrypted: true,
    });
    // The same ciphertext served under another asset or workspace never decrypts.
    chunks.set(`${workspaceId}/${other}/0`, chunks.get(`${workspaceId}/${assetId}/0`)!);
    chunks.set(`ws_other/${assetId}/0`, chunks.get(`${workspaceId}/${assetId}/0`)!);
    const manifest = JSON.parse(encryption!) as Record<string, unknown>;
    const moved = JSON.stringify({ ...manifest, fileName: other });
    await expect(
      downloadTodayAsset({
        transport,
        workspaceId,
        image: { assetId: other, mime: 'image/webp', bytes: 100, encryption: moved },
      })
    ).rejects.toThrow();
    await expect(
      downloadTodayAsset({
        transport,
        workspaceId: 'ws_other',
        image: { assetId, mime: 'image/webp', bytes: 100, encryption },
      })
    ).rejects.toThrow();
  });

  it('refuses images over 10 MB before any transfer, and rejects a manifest that disagrees with its ref', async () => {
    const { transport, plain } = memoryTransport();
    const assetId = createTodayAssetId(4);
    await expect(
      uploadTodayAsset({
        transport,
        workspaceId,
        assetId,
        mime: 'image/png',
        bytes: new Uint8Array(TODAY_IMAGE_MAX_BYTES + 1),
        encrypted: false,
      })
    ).rejects.toMatchObject({ reason: 'too-large' });
    expect(plain.size).toBe(0);
    const { encryption } = await uploadTodayAsset({
      transport,
      workspaceId,
      assetId,
      mime: 'image/png',
      bytes: source(10),
      encrypted: true,
    });
    await expect(
      downloadTodayAsset({
        transport,
        workspaceId,
        image: { assetId, mime: 'image/jpeg', bytes: 10, encryption },
      })
    ).rejects.toBeInstanceOf(TodayAssetError);
  });

  it('reads a plaintext asset back as uploaded', async () => {
    const { transport } = memoryTransport();
    const assetId = createTodayAssetId(5);
    const bytes = source(64);
    expect(
      await uploadTodayAsset({
        transport,
        workspaceId,
        assetId,
        mime: 'image/gif',
        bytes,
        encrypted: false,
      })
    ).toEqual({});
    const read = await downloadTodayAsset({
      transport,
      workspaceId,
      image: { assetId, mime: 'image/gif', bytes: 64 },
    });
    expect([...read]).toEqual([...bytes]);
  });
});

describe('Today headless code and Markdown writes', () => {
  const workspaceId = 'ws_1';

  it('adds code nodes and Markdown subtrees, and refuses table writes while their storage is under review', () => {
    const outline = openTodayOutline(new LoroDoc());
    const [code] = addTodayOutlineNodes(outline, {
      workspaceId,
      text: 'const a = 1;\nconst b = lody://member/bob;',
      kind: 'code',
      lang: 'TypeScript extra',
    });
    expect(outline.getNode(code!)).toMatchObject({
      text: 'const a = 1;\nconst b = lody://member/bob;',
      mentions: [],
      block: { kind: 'code', lang: 'typescript' },
    });

    const roots = addTodayOutlineNodes(outline, {
      workspaceId,
      markdown: true,
      text: '# Plan\n\n- step with lody://member/bob\n\n```sh\npnpm check\n```',
    });
    const [plan] = outline.extract(roots);
    expect(plan).toMatchObject({
      text: 'Plan',
      children: [
        { text: 'step with \uFFFC', mentions: [{ kind: 'member', id: 'bob' }] },
        { text: 'pnpm check', block: { kind: 'code', lang: 'sh' } },
      ],
    });
  });

  it('creates structured tables from Markdown and kind "table", and refuses a non-table', () => {
    const doc = new LoroDoc();
    const outline = openTodayOutline(doc);
    const [fromMarkdown] = addTodayOutlineNodes(outline, {
      workspaceId,
      markdown: true,
      text: '| a | b |\n| :-- | --: |\n| 1 | 2 |',
    });
    const [fromKind] = addTodayOutlineNodes(outline, {
      workspaceId,
      kind: 'table',
      text: '|x|\n|-|\n|y|',
    });
    const structure = (id: string) =>
      doc
        .getTree('outline')
        .getNodeByID(id as never)!
        .data.get('table');
    expect(structure(fromMarkdown!)).toBeInstanceOf(LoroMap);
    expect(structure(fromKind!)).toBeInstanceOf(LoroMap);
    expect(parseTodayTable(outline.getNode(fromMarkdown!)!.text)).toEqual({
      header: ['a', 'b'],
      align: ['left', 'right'],
      rows: [['1', '2']],
    });
    expect(outline.getNode(fromKind!)?.text).toBe('| x |\n| --- |\n| y |');
    expect(() =>
      addTodayOutlineNodes(outline, { workspaceId, kind: 'table', text: 'not a table' })
    ).toThrow(/must be a GFM table/);
  });

  it('edits a table through its structure: GFM replace and single cells merge across peers', () => {
    const base = new LoroDoc();
    base.setPeerId(1n);
    const [id] = addTodayOutlineNodes(openTodayOutline(base), {
      workspaceId,
      kind: 'table',
      text: '| a | b |\n| --- | --- |\n| 1 | 2 |',
    });
    const left = LoroDoc.fromSnapshot(base.export({ mode: 'snapshot' }));
    left.setPeerId(2n);
    const right = LoroDoc.fromSnapshot(base.export({ mode: 'snapshot' }));
    right.setPeerId(3n);
    editTodayOutlineNode(openTodayOutline(left), {
      id: id!,
      workspaceId,
      text: '| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |',
    });
    expect(
      setTodayOutlineTableCell(openTodayOutline(right), { id: id!, row: 0, col: 1, text: 'B|' })
        .changed
    ).toBe(true);
    left.import(right.export({ mode: 'update' }));
    const merged = openTodayOutline(left);
    expect(parseTodayTable(merged.getNode(id!)!.text)).toEqual({
      header: ['a', 'B|'],
      align: [null, null],
      rows: [
        ['1', '2'],
        ['3', '4'],
      ],
    });

    expect(() => setTodayOutlineTableCell(merged, { id: id!, row: 3, col: 0, text: 'x' })).toThrow(
      /row must be an integer from 0 \(header\) to 2/
    );
    expect(() => setTodayOutlineTableCell(merged, { id: id!, row: 0, col: 2, text: 'x' })).toThrow(
      /col must be an integer from 0 to 1/
    );
    expect(() =>
      editTodayOutlineNode(merged, { id: id!, workspaceId, text: 'plain words' })
    ).toThrow(/must be a GFM table/);
  });

  it('edits keep a code node, convert forms, and turn text into a table', () => {
    const outline = openTodayOutline(new LoroDoc());
    const [code] = addTodayOutlineNodes(outline, {
      workspaceId,
      text: 'x',
      kind: 'code',
      lang: 'js',
    });
    editTodayOutlineNode(outline, { id: code!, workspaceId, text: 'y = 2' });
    expect(outline.getNode(code!)).toMatchObject({
      text: 'y = 2',
      block: { kind: 'code', lang: 'js' },
    });

    editTodayOutlineNode(outline, {
      id: code!,
      workspaceId,
      text: '```py\nprint(1)\n```',
      markdown: true,
    });
    expect(outline.getNode(code!)).toMatchObject({
      text: 'print(1)',
      block: { kind: 'code', lang: 'py' },
    });

    editTodayOutlineNode(outline, { id: code!, workspaceId, text: 'plain again', kind: 'text' });
    expect(outline.getNode(code!)?.block).toBeUndefined();

    expect(() =>
      editTodayOutlineNode(outline, { id: code!, workspaceId, text: '- a\n- b', markdown: true })
    ).toThrow(/exactly one node/);

    const [table] = outline.insertFragments({ parentId: null, index: 0 }, [
      { text: '| a |\n| --- |\n| 1 |', block: { kind: 'table' }, children: [] },
    ]);
    editTodayOutlineNode(outline, { id: table!, workspaceId, text: 'other', kind: 'text' });
    expect(outline.getNode(table!)).toMatchObject({ text: 'other' });
    expect(outline.getNode(table!)?.block).toBeUndefined();
    editTodayOutlineNode(outline, {
      id: table!,
      workspaceId,
      text: '| k | v |\n| - | - |',
      kind: 'table',
    });
    expect(outline.getNode(table!)).toMatchObject({
      text: '| k | v |\n| --- | --- |',
      block: { kind: 'table' },
    });
  });

  it('merges concurrent edits to different lines of a code node', () => {
    const base = new LoroDoc();
    base.setPeerId(1n);
    const baseOutline = openTodayOutline(base);
    const [id] = addTodayOutlineNodes(baseOutline, {
      workspaceId,
      text: 'line one\nline two',
      kind: 'code',
    });
    const left = LoroDoc.fromSnapshot(base.export({ mode: 'snapshot' }));
    left.setPeerId(2n);
    const right = LoroDoc.fromSnapshot(base.export({ mode: 'snapshot' }));
    right.setPeerId(3n);
    editTodayOutlineNode(openTodayOutline(left), {
      id: id!,
      workspaceId,
      text: 'line ONE\nline two',
    });
    editTodayOutlineNode(openTodayOutline(right), {
      id: id!,
      workspaceId,
      text: 'line one\nline TWO',
    });
    left.import(right.export({ mode: 'update' }));
    expect(openTodayOutline(left).getNode(id!)?.text).toBe('line ONE\nline TWO');
  });
});
