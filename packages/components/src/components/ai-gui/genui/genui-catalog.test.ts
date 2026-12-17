import { compileSurface, type UiNode } from '@lody/genui';
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GENUI_CATALOG, resolveIcon } from './genui-catalog';
import { GenuiSurface } from './genui-surface';

describe('resolveIcon', () => {
  it('resolves current kebab-case names directly', () => {
    expect(resolveIcon('circle-x')).toBeTruthy();
    expect(resolveIcon('check')).toBeTruthy();
  });

  it('falls back to rotated segments for dropped lucide aliases', () => {
    expect(resolveIcon('x-circle')).toBe(resolveIcon('circle-x'));
  });

  it('returns undefined for unknown names', () => {
    expect(resolveIcon('not-an-icon')).toBeUndefined();
    expect(resolveIcon('zzz')).toBeUndefined();
  });
});

describe('svg catalog family', () => {
  const render = (tag: string, props: Record<string, unknown>) =>
    GENUI_CATALOG[tag]?.(props) as ReactElement<Record<string, unknown>>;

  it('renders whitelisted geometry and camelizes kebab attributes', () => {
    const el = render('rect', {
      x: 3,
      width: '334',
      'stroke-width': 2,
      fill: 'currentColor',
    });
    expect(el.type).toBe('rect');
    expect(el.props).toMatchObject({
      x: 3,
      width: '334',
      strokeWidth: 2,
      fill: 'currentColor',
    });
  });

  it('drops every attribute outside the whitelist', () => {
    const el = render('svg', {
      viewBox: '0 0 10 10',
      href: 'javascript:alert(1)',
      style: { position: 'fixed' },
      class: 'injected',
      onClick: () => 1,
      'data-x': '1',
    });
    expect(Object.keys(el.props).sort()).toEqual([
      'children',
      'className',
      'fill',
      'fontFamily',
      'viewBox',
    ]);
  });

  it('keeps aria attributes in kebab case on the svg root', () => {
    const el = render('svg', { 'aria-label': 'diagram', role: 'img' });
    expect(el.props).toMatchObject({ 'aria-label': 'diagram', role: 'img' });
  });

  it('exposes svg text under the namespaced tag, never html/script escapes', () => {
    expect(render('svg:text', { x: 1, y: 2, children: 'label' }).type).toBe('text');
    for (const tag of ['image', 'foreignObject', 'use', 'script', 'animate', 'a']) {
      expect(GENUI_CATALOG[tag]).toBeUndefined();
    }
  });
});

describe('Mock', () => {
  const render = (props: Record<string, unknown>) =>
    GENUI_CATALOG.Mock?.(props) as ReactElement<Record<string, unknown>>;

  it('is registered alongside the namespaced layout tags', () => {
    for (const tag of ['Mock:Col', 'Mock:Row', 'Mock:Cell', 'Mock:Box']) {
      expect(GENUI_CATALOG[tag]).toBeTruthy();
    }
  });

  it('carries the layout props the renderer consumes', () => {
    const el = render({ w: 160, h: 132, children: 'x' });
    expect(el.props.w).toBe(160);
    expect(el.props.h).toBe(132);
    expect(el.props.children).toBe('x');
  });

  it('lays out a nested Col/Row tree into svg rects and clipped labels', () => {
    const tree = createElement(
      GENUI_CATALOG.Mock as never,
      { w: 100, h: 60 } as never,
      createElement(
        GENUI_CATALOG['Mock:Col'] as never,
        null,
        createElement(GENUI_CATALOG['Mock:Cell'] as never, { h: 16, tone: 'deep' } as never),
        createElement(
          GENUI_CATALOG['Mock:Row'] as never,
          null,
          createElement(GENUI_CATALOG['Mock:Cell'] as never, { w: 30, tone: 'band' } as never),
          createElement(
            GENUI_CATALOG['Mock:Box'] as never,
            { tone: 'faint', label: 'Main', sub: 'view' } as never
          )
        )
      )
    );
    const svg = renderToStaticMarkup(tree);
    expect((svg.match(/<rect/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(svg).toContain('>Main<');
    expect(svg).toContain('clip-path');
  });

  it('splits the free space by flex and honours fixed main-axis sizes', () => {
    const tree = createElement(
      GENUI_CATALOG.Mock as never,
      { w: 90, h: 40, pad: 0, gap: 0 } as never,
      createElement(
        GENUI_CATALOG['Mock:Row'] as never,
        { gap: 0 } as never,
        createElement(GENUI_CATALOG['Mock:Cell'] as never, { w: 30 } as never),
        createElement(GENUI_CATALOG['Mock:Cell'] as never, { flex: 1 } as never),
        createElement(GENUI_CATALOG['Mock:Cell'] as never, { flex: 2 } as never)
      )
    );
    const svg = renderToStaticMarkup(tree);
    const widths = [
      ...svg.matchAll(/<rect x="[\d.]+" y="[\d.]+" width="([\d.]+)"[^>]*fill-opacity/g),
    ].map((m) => parseFloat(m[1]));
    expect(widths).toEqual([30, 19.5, 38.5]);
  });

  it('renders auto-sized multi-root Mock trees end-to-end through GenuiSurface', () => {
    const code = `<Mock>
  <Mock:Row>
    <Mock:Box tone="mid" label="Desktop" sub="Electron shell" />
    <Mock:Box tone="mid" label="CLI" sub="Local daemon" />
  </Mock:Row>
  <Mock:Box tone="band" label="Platform Contracts" />
  <Mock:Row>
    <Mock:Box tone="faint" label="SQLite" sub="Local WAL" hint="fts5" />
    <Mock:Lines />
  </Mock:Row>
</Mock>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    const viewBox = /viewBox="0 0 (\d+) (\d+)"/.exec(html);
    expect(viewBox?.[1]).toBe('480');
    expect(Number(viewBox?.[2])).toBeGreaterThan(132);
    for (const text of [
      'Desktop',
      'Electron shell',
      'CLI',
      'Platform Contracts',
      'SQLite',
      'Local WAL',
      'fts5',
    ]) {
      expect(html).toContain(`>${text}<`);
    }
  });

  it('normalizes all-fixed siblings proportionally and clamps overflowing fixed tracks', () => {
    const proportionalCode = `<Mock w={200} h={40} pad={0}>
  <Mock:Row pad={0} gap={0}>
    <Mock:Cell w={33} />
    <Mock:Cell w={33} />
    <Mock:Cell w={34} />
  </Mock:Row>
</Mock>`;
    const proportionalHtml = renderToStaticMarkup(
      createElement(GenuiSurface, { code: proportionalCode })
    );
    const proportionalWidths = [
      ...proportionalHtml.matchAll(
        /<rect x="[\d.]+" y="[\d.]+" width="([\d.]+)"[^>]*fill-opacity/g
      ),
    ].map((m) => parseFloat(m[1]));
    expect(proportionalWidths).toEqual([66, 66, 68]);

    const overflowCode = `<Mock w={100} h={40} pad={0}>
  <Mock:Row pad={0} gap={0}>
    <Mock:Cell w={150} />
    <Mock:Cell w={150} />
  </Mock:Row>
</Mock>`;
    const overflowHtml = renderToStaticMarkup(createElement(GenuiSurface, { code: overflowCode }));
    const overflowWidths = [
      ...overflowHtml.matchAll(/<rect x="[\d.]+" y="[\d.]+" width="([\d.]+)"[^>]*fill-opacity/g),
    ].map((m) => parseFloat(m[1]));
    expect(overflowWidths).toEqual([50, 50]);
  });
});

describe('GenuiSurface JSX ergonomics and skill contract', () => {
  const skillDocs = import.meta.glob<string>(
    '../../../../../../apps/cli/src/mcp/skills/genui/**/*.md',
    { query: '?raw', import: 'default', eager: true }
  );

  it('keeps the §5 catalog index in sync with GENUI_CATALOG', () => {
    const skill = Object.entries(skillDocs).find(([file]) => file.endsWith('/genui/SKILL.md'))?.[1];
    expect(skill).toBeDefined();
    const index = /## 5\.[\s\S]*?(?=\n## |$)/.exec(skill ?? '')?.[0] ?? '';
    expect(index).toContain('| Tag |');
    const tokens = new Set([...index.matchAll(/`([^`]+)`/g)].map((match) => match[1]));
    const pascal = new Set([...tokens].filter((token) => /^[A-Z][A-Za-z]*$/.test(token)));
    for (const tag of Object.keys(GENUI_CATALOG)) {
      const documented = /^[A-Z][A-Za-z]*$/.test(tag) ? pascal.has(tag) : tokens.has(tag);
      expect(documented, `§5 index omits <${tag}>`).toBe(true);
    }
    for (const token of pascal) {
      expect(GENUI_CATALOG[token], `§5 index lists unknown tag <${token}>`).toBeDefined();
    }
  });

  it('renders inline whitespace, boolean short-circuits, and mapped JSX elements', () => {
    const code = `{@state const [n, setN] = useState(3)}
{@state const [items, setItems] = useState(['api', 'web'])}
<Card>
  <Text>Reserved: {n} seats</Text>
  {false && <Badge>hidden</Badge>}
  {true && <Badge tone="success">shown</Badge>}
  <Row>{items.map((id) => <Badge key={id}>{id}</Badge>)}</Row>
</Card>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('Reserved: 3 seats');
    expect(html).toContain('>shown<');
    expect(html).toContain('>api<');
    expect(html).toContain('>web<');
    expect(html).not.toContain('hidden');
    expect(html).not.toContain('false');
    expect(html).not.toContain('role="alert"');
  });

  it('compiles and renders every ```genui example in the bundled genui skill without diagnostics', () => {
    function checkStaticTags(node: UiNode, file: string) {
      if (node.kind !== 'element') return;
      if (node.tag !== '#fragment') {
        expect(GENUI_CATALOG[node.tag], `Unknown tag <${node.tag}> in ${file}`).toBeDefined();
      }
      for (const child of node.children) checkStaticTags(child, file);
    }

    const entries = Object.entries(skillDocs);
    expect(entries.length).toBeGreaterThanOrEqual(5);
    let blockCount = 0;
    for (const [file, text] of entries) {
      for (const match of text.matchAll(/```genui\n([\s\S]*?)\n```/g)) {
        blockCount += 1;
        const block = match[1];
        const program = compileSurface(block);
        expect(program.diagnostics, `Compile diagnostics in ${file}:\n${block}`).toEqual([]);
        checkStaticTags(program.view, file);
        const html = renderToStaticMarkup(createElement(GenuiSurface, { code: block }));
        expect(html, `Render diagnostic alert in ${file}:\n${block}`).not.toContain('role="alert"');
      }
    }
    expect(blockCount).toBeGreaterThan(0);
  });
});
