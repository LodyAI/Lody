import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LoroDoc } from 'loro-crdt';
import { describe, expect, it } from 'vitest';
import {
  TODAY_IMAGE_MAX_BYTES,
  addTodayOutlineNodes,
  createTodayAssetClient,
  createTodayAssetId,
  editTodayOutlineNode,
  followTodayRedirects,
  sniffTodayImage,
  isTodayAssetId,
  looksLikeTodayMarkdown,
  openTodayOutline,
  parseTodayPaste,
  parseTodayTable,
  planTodayImageUpload,
  readTodayImageRef,
  setTodayTableCell,
  todayImageDisplayBox,
  todayNodeMarkdownLines,
  type TodayDate,
  type TodayImageRef,
} from '../src';
import { buildTodayWebUrl, parseTodayLink, parseTodayWebUrl } from '../src/session-link';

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

/** A PNG whose header declares `width`×`height`; the body is never decoded. */
function pngHeader(width: number, height: number, padding = 0): Uint8Array {
  const bytes = new Uint8Array(33 + padding);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13], 0);
  bytes.set(
    [...'IHDR'].map((char) => char.charCodeAt(0)),
    12
  );
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

describe('Today image headers', () => {
  it('reads type and size of PNG, JPEG, WebP and GIF, and tells animated GIFs apart', () => {
    expect(sniffTodayImage(pngHeader(1200, 800))).toEqual({
      mime: 'image/png',
      width: 1200,
      height: 800,
      animated: false,
    });

    const jpeg = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c,
      0x02, 0x58, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    expect(sniffTodayImage(jpeg)).toMatchObject({ mime: 'image/jpeg', width: 600, height: 300 });

    const webp = new Uint8Array(30);
    webp.set(
      [...'RIFF\0\0\0\0WEBPVP8X'].map((char) => char.charCodeAt(0)),
      0
    );
    webp[20] = 0x02;
    webp.set([0x1f, 0x03, 0x00, 0xc7, 0x00, 0x00], 24); // 800 × 200
    expect(sniffTodayImage(webp)).toEqual({
      mime: 'image/webp',
      width: 800,
      height: 200,
      animated: true,
    });

    const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 0x02, 0x01, 0x00, 0x00];
    const gif = (frames: number) =>
      Uint8Array.from([
        ...[...'GIF89a'].map((char) => char.charCodeAt(0)),
        0x10,
        0x00,
        0x08,
        0x00,
        0x00,
        0x00,
        0x00,
        ...Array.from({ length: frames }, () => frame).flat(),
        0x3b,
      ]);
    expect(sniffTodayImage(gif(1))).toEqual({
      mime: 'image/gif',
      width: 16,
      height: 8,
      animated: false,
    });
    expect(sniffTodayImage(gif(2))?.animated).toBe(true);

    expect(sniffTodayImage(new TextEncoder().encode('{"not":"an image"}'))).toBeNull();
    expect(
      sniffTodayImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))
    ).toBeNull();
  });
});

describe('Today asset client', () => {
  it('uploads multipart {assetId, file} and downloads the original with the bearer token', async () => {
    const assetId = createTodayAssetId(0, (bytes) => bytes.fill(3));
    const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = request.method === 'POST' ? await request.formData() : null;
      requests.push({
        url: request.url,
        method: request.method,
        auth: request.headers.get('authorization'),
        body,
      });
      return request.method === 'POST'
        ? new Response('{}', { status: 200 })
        : new Response(pngHeader(4, 4), { status: 200 });
    };
    const client = createTodayAssetClient({
      baseUrl: 'https://api.example.test/',
      token: () => 'tok',
      fetch: fakeFetch,
    });

    await client.upload({
      workspaceId: 'ws_1',
      assetId,
      bytes: pngHeader(4, 4),
      mime: 'image/png',
      fileName: 'a.png',
    });
    const downloaded = await client.download({ workspaceId: 'ws_1', assetId });

    expect(requests[0]).toMatchObject({
      url: 'https://api.example.test/api/workspaces/ws_1/today-assets/upload',
      method: 'POST',
      auth: 'Bearer tok',
    });
    const form = requests[0]!.body as FormData;
    expect(form.get('assetId')).toBe(assetId);
    expect((form.get('file') as File).type).toBe('image/png');
    expect(requests[1]).toMatchObject({
      url: `https://api.example.test/api/workspaces/ws_1/today-assets/${assetId}`,
      method: 'GET',
      auth: 'Bearer tok',
    });
    expect(downloaded).toEqual(pngHeader(4, 4));
  });

  it('surfaces a refused upload with its status', async () => {
    const client = createTodayAssetClient({
      baseUrl: 'https://api.example.test',
      token: () => 'tok',
      fetch: async () => new Response('too large', { status: 413 }),
    });
    await expect(
      client.upload({
        workspaceId: 'ws_1',
        assetId: createTodayAssetId(),
        bytes: pngHeader(4, 4),
        mime: 'image/png',
        fileName: 'a.png',
      })
    ).rejects.toThrow(/upload Today image \(413\): too large/);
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

    expect(() =>
      addTodayOutlineNodes(outline, { workspaceId, markdown: true, text: '| a |\n| - |\n| 1 |' })
    ).toThrow(/tables is not available yet/);
    expect(() =>
      addTodayOutlineNodes(outline, { workspaceId, kind: 'table', text: '| a |\n| - |' })
    ).toThrow(/tables is not available yet/);
  });

  it('edits keep a code node, convert forms, and leave existing tables untouched', () => {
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
    expect(() =>
      editTodayOutlineNode(outline, { id: table!, workspaceId, text: 'other', kind: 'text' })
    ).toThrow(/table nodes are read-only/);
    expect(outline.getNode(table!)?.text).toBe('| a |\n| --- |\n| 1 |');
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
