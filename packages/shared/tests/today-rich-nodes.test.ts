import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LoroDoc } from 'loro-crdt';
import { describe, expect, it } from 'vitest';
import {
  TODAY_IMAGE_MAX_BYTES,
  createTodayAssetId,
  isTodayAssetId,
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

describe('Today images', () => {
  it('creates asset ids in the contract form', () => {
    expect(isTodayAssetId(createTodayAssetId())).toBe(true);
    expect(readTodayImageRef({ ...image(), displayHeight: 50 })?.displayHeight).toBeUndefined();
  });

  it('plans uploads by the size rules', () => {
    expect(
      planTodayImageUpload({ mime: 'image/png', bytes: 2e6, width: 1600, height: 900 })
    ).toEqual({ action: 'upload' });
    expect(
      planTodayImageUpload({ mime: 'image/png', bytes: 2e6, width: 8000, height: 4000 })
    ).toMatchObject({ action: 'compress', width: 4096, height: 2048 });
    // A long screenshot keeps a readable width instead of shrinking to 4096 tall.
    expect(
      planTodayImageUpload({ mime: 'image/png', bytes: 9e6, width: 1290, height: 20000 })
    ).toMatchObject({ action: 'compress', width: 1057, height: 16384 });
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
