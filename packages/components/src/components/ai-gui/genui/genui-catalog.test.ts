import { compileSurface, type UiNode } from '@lody/genui';
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SessionReadonlyContext } from '../session-readonly-context';
import { GENUI_CATALOG, resolveIcon } from './genui-catalog';
import { deriveAvatarInitials, parseSafeExternalHttpUrl, splitKbdKeys } from './genui-entities';
import {
  buildCalendarMonthCells,
  computeScheduleDayLayout,
  diffIsoDaysInclusive,
  parseIsoDateParts,
  parseScheduleTimeMinutes,
  type NormalizedScheduleEvent,
} from './genui-schedule';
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

  it('keeps the Catalog Index in sync with GENUI_CATALOG', () => {
    const skill = Object.entries(skillDocs).find(([file]) => file.endsWith('/genui/SKILL.md'))?.[1];
    expect(skill).toBeDefined();
    const index = /## \d+\. Catalog Index[\s\S]*?(?=\n## |$)/.exec(skill ?? '')?.[0] ?? '';
    expect(index).toContain('| Tag |');
    const tokens = new Set([...index.matchAll(/`([^`]+)`/g)].map((match) => match[1]));
    const pascal = new Set([...tokens].filter((token) => /^[A-Z][A-Za-z]*$/.test(token)));
    for (const tag of Object.keys(GENUI_CATALOG)) {
      const documented = /^[A-Z][A-Za-z]*$/.test(tag) ? pascal.has(tag) : tokens.has(tag);
      expect(documented, `Catalog index omits <${tag}>`).toBe(true);
    }
    for (const token of pascal) {
      expect(GENUI_CATALOG[token], `Catalog index lists unknown tag <${token}>`).toBeDefined();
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
        expect(html, `Render diagnostic alert in ${file}:\n${block}`).not.toContain(
          'data-genui-error'
        );
      }
    }
    expect(blockCount).toBeGreaterThan(0);
  });
});

describe('Explanatory visual and layout primitives', () => {
  it('renders Grid + Stat bento cards with column spans and clamped progress meters', () => {
    const code = `<Grid cols={2} gap={12}>
  <Stat label="E2E Journeys" value="20 / 20" tone="success" caption="PR report passing" />
  <Stat label="Domain Coverage" value="8 / 8" caption="Defined areas" />
  <Stat span={2} label="Release Gate" value="1 / 20" progress={25} max={20} progressTone="warning" caption="ACP only" />
</Grid>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('--genui-grid-cols:2');
    expect(html).toContain('grid-column:span 2');
    expect(html).toContain('E2E Journeys');
    expect(html).toContain('20 / 20');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="20"');
    expect(html).toContain('aria-valuemax="20"');
    expect(html).not.toContain('role="alert"');
  });

  it('renders BarChart with series legend, auto-scaled widths, and unit readouts', () => {
    const code = `<BarChart
  title="Capability Comparison"
  subtitle="Source review"
  series={[{ key: 'core', label: 'Core', tone: 'slate' }, { key: 'ui', label: 'Surface', tone: 'teal' }]}
  items={[
    { label: 'Execution', values: { core: 200, ui: 100 } },
    { label: 'Plugins', values: [150, 50] },
  ]}
  unit="%"
/>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('Capability Comparison');
    expect(html).toContain('Core');
    expect(html).toContain('Surface');
    expect(html).toContain('200%');
    expect(html).toContain('100%');
    expect(html).toContain('width:100%');
    expect(html).toContain('width:50%');
    expect(html).toContain('width:25%');
    expect(html).not.toContain('role="alert"');
  });

  it('renders Timeline columns, label/index ranges, milestones, and handles reversed ranges', () => {
    const code = `<Timeline
  title="GA Critical Path"
  columns={['12/1', '12/2', '12/3', '12/4']}
  rows={[
    { label: 'Agent A', subtitle: 'Runtime', start: '12/1', end: '12/3', tone: 'slate', badge: '2d' },
    { label: 'Reversed', start: 3, end: 1, tone: 'teal' },
  ]}
  milestones={[{ at: '12/4', label: 'GA', tone: 'teal' }]}
  caption="Incremental integration."
/>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('GA Critical Path');
    expect(html).toContain('Agent A');
    expect(html).toContain('Runtime');
    expect(html).toContain('>2d<');
    expect(html).toContain('>GA<');
    expect(html).toContain('Incremental integration.');
    // Tick 0 of 4 is at (0.5/4)*100 = 12.5%; tick 2 is at 62.5% -> width 50%.
    expect(html).toContain('left:12.5%');
    expect(html).toContain('width:50%');
    // Reversed [3, 1] normalizes to [1, 3] -> left 37.5%, width 50%.
    expect(html).toContain('left:37.5%');
    // Milestone at tick 3 -> 87.5%.
    expect(html).toContain('left:87.5%');
    expect(html).not.toContain('role="alert"');
  });

  it('renders Flow chains, parallel item lists, and labeled orthogonal Flow:Split branches', () => {
    const code = `<Flow title="Failure Containment" gap={0}>
  <Flow:Node width="auto" variant="subtle" title="Internal Failure" />
  <Flow:Arrow variant="line" />
  <Flow:Split labels={['No', 'Yes']}>
    <Flow:Node variant="tinted" tone="success" title="Warning" subtitle="Continue run" />
    <Flow:Node title="Scoped Failure" items={['Run failed', 'Session blocked']} />
  </Flow:Split>
  <Flow:Split from={1}>
    <Flow:Node variant="outlined" title="Run Failed" />
    <Flow:Node variant="tinted" tone="danger" title="Session Blocked" />
  </Flow:Split>
</Flow>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('Failure Containment');
    expect(html).toContain('Internal Failure');
    expect(html).toContain('>No<');
    expect(html).toContain('>Yes<');
    expect(html).toContain('Continue run');
    expect(html).toContain('Run failed');
    expect(html).toContain('Session blocked');
    expect(html).toContain('Run Failed');
    expect(html).toContain('Session Blocked');
    expect(html).not.toContain('data-genui-error');
  });

  it('renders Box, Code, Alert, Progress, Tabs, and non-wrapping illustrated Row cleanly', () => {
    const code = `<Column gap={10}>
  <Alert tone="warning" title="Heads up">Release check runs only 1 journey.</Alert>
  <Box variant="outlined" tone="accent">
    <Row wrap={false} gap={12} align="center">
      <svg viewBox="0 0 24 24" width="24" height="24"><circle cx="12" cy="12" r="8" /></svg>
      <Column flex={1} gap={4}>
        <Row><Code>own_session</Code></Row>
        <Text weight="medium" tabular>100 ms</Text>
      </Column>
    </Row>
  </Box>
  <Progress label="Sync" value={60} showValue tone="success" />
  <Tabs>
    <Tabs:Panel value="a" label="Alpha"><Text>Fast channel</Text></Tabs:Panel>
    <Tabs:Panel value="b" label="Beta"><Text>Full gate</Text></Tabs:Panel>
  </Tabs>
</Column>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('Heads up');
    expect(html).toContain('flex-wrap:nowrap');
    expect(html).toContain('<code');
    expect(html).toContain('own_session');
    expect(html).toContain('100 ms');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('Alpha');
    expect(html).toContain('Beta');
    expect(html).toContain('Fast channel');
  });

  it('mounts partial Flow and Tabs surfaces while streaming without throwing', () => {
    const partial = `<Flow title="Streaming Flow">
  <Flow:Node title="Step 1" />
  <Flow:Arrow />
  <Flow:Node title="Step 2`;
    const html = renderToStaticMarkup(
      createElement(GenuiSurface, { code: partial, streaming: true })
    );
    expect(html).toContain('Streaming Flow');
    expect(html).toContain('Step 1');
    expect(html).not.toContain('Step 2');
    expect(html).not.toContain('role="alert"');
  });

  it('renders Chart (bar, line, pie) with nice ticks, legends, and tooltips', () => {
    const code = `<Column gap={12}>
  <Chart
    type="line"
    title="Revenue Trend"
    xKey="day"
    series={[
      { dataKey: 'rev', label: 'Revenue', valuePrefix: '$' },
      { dataKey: 'cost', label: 'Cost', valuePrefix: '$' },
    ]}
    data={[{ day: 'Mon', rev: 1200, cost: 400 }, { day: 'Tue', rev: 1500, cost: 500 }]}
  />
  <Chart
    type="bar"
    xKey="name"
    series={[{ dataKey: 'v', label: 'Units' }]}
    data={[{ name: 'A', v: 40 }, { name: 'B', v: 90 }]}
  />
  <Chart
    type="pie"
    title="Share"
    xKey="ch"
    series={[{ dataKey: 'pct', valueSuffix: '%' }]}
    data={[{ ch: 'Web', pct: 60 }, { ch: 'iOS', pct: 40 }]}
  />
</Column>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('data-genui-chart="line"');
    expect(html).toContain('data-genui-chart="bar"');
    expect(html).toContain('data-genui-chart="pie"');
    expect(html).toContain('Revenue Trend');
    expect(html).toContain('Mon · Revenue: $1,200');
    expect(html).toContain('Web: 60% (60%)');
    expect(html).not.toContain('data-genui-error');
  });

  it('renders SegmentedControl, RadioGroup, Textarea, Table, Accordion, and labeled Slider/Checkbox/Switch', () => {
    const code = `const OPTIONS = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }]
const [seg, setSeg] = useState('a')
const [rad, setRad] = useState('a')
const [val, setVal] = useState(40)
const [on, setOn] = useState(true)
const [txt, setTxt] = useState('notes')
<Column gap={10}>
  <SegmentedControl block value={seg} onChange={setSeg} options={OPTIONS} />
  <RadioGroup label="Choice" value={rad} onChange={setRad} options={OPTIONS} />
  <Slider label="Quota" value={val} min={0} max={100} unit="%" onChange={setVal} />
  <Checkbox checked={on} onChange={setOn}>Enable check</Checkbox>
  <Switch checked={on} onChange={setOn}>Enable switch</Switch>
  <Textarea label="Notes" value={txt} onChange={setTxt} rows={4} />
  <Table compact caption="Summary">
    <Table:Row header><Table:Cell>Item</Table:Cell><Table:Cell align="end">Score</Table:Cell></Table:Row>
    <Table:Row selected><Table:Cell>Alpha</Table:Cell><Table:Cell align="end">40%</Table:Cell></Table:Row>
  </Table>
  <Accordion defaultValue="one">
    <Accordion:Item value="one" title="Section One"><Text>Details here</Text></Accordion:Item>
  </Accordion>
</Column>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('Alpha');
    expect(html).toContain('Beta');
    expect(html).toContain('Quota');
    expect(html).toContain('40%');
    expect(html).toContain('Enable check');
    expect(html).toContain('Enable switch');
    expect(html).toContain('Notes');
    expect(html).toContain('<table');
    expect(html).toContain('<thead');
    expect(html).toContain('Summary');
    expect(html).toContain('Section One');
    expect(html).toContain('Details here');
    expect(html).not.toContain('data-genui-error');
  });

  it('supports composable Box geometry/surfaces, local function components, expressive SVG gradients/markers, and CodeBlock/Diff/Link', () => {
    const code = `function MetricTile({ label, pct, children }) {
  return (
    <Box border="subtle" radius="lg" padding={10} gap={6}>
      <Row justify="between"><Text weight="semibold">{label}</Text>{children}</Row>
      <Box background="surface-tertiary" height={6} padding={0} radius="full" clip>
        <Box background="accent-solid" width={\`\${pct}%\`} height="100%" padding={0} radius="full" />
      </Box>
    </Box>
  )
}
<Column gap={10}>
  <MetricTile label="Coverage" pct={84}><Badge tone="success">84%</Badge></MetricTile>
  <svg viewBox="0 0 120 40" width="120" height="40">
    <defs>
      <linearGradient id="g1" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="#16A085" />
        <stop offset="100%" stop-color="#2980B9" />
      </linearGradient>
    </defs>
    <rect x="4" y="4" width="112" height="32" rx="6" fill="url(#g1)" />
    <rect x="4" y="4" width="10" height="10" fill="url(https://evil.example/x#a)" />
  </svg>
  <Diff title="Draft" before="Beta opens Tuesday." after="Beta opens Thursday." />
  <CodeBlock title="example.ts" language="ts" code="const x = 1;" />
  <Link href="https://openai.com">OpenAI</Link>
  <Link href="javascript:alert(1)">Unsafe</Link>
</Column>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('Coverage');
    expect(html).toContain('width:84%');
    expect(html).toContain('overflow:hidden');
    expect(html).toContain('linearGradient');
    expect(html).toContain('fill="url(#g1)"');
    expect(html).not.toContain('evil.example');
    expect(html).toContain('Tuesday.');
    expect(html).toContain('Thursday.');
    expect(html).toContain('const x = 1;');
    expect(html).toContain('href="https://openai.com"');
    expect(html).not.toContain('javascript:alert');
    expect(html).not.toContain('data-genui-error');
  });

  it('renders inline Text/Span runs, native List/List:Item, NumberField, and allowlisted transforms & transitions', () => {
    const code = `const [count, setCount] = useState(7)
<Column gap={8}>
  <Text><Span weight="semibold">Summary:</Span> scaled to <Text inline tone="success" tabular>{count}</Text> bagels.</Text>
  <List marker="number" gap={4}>
    <List:Item>Mix <Span italic>bread flour</Span></List:Item>
    <List:Item>Proof dough</List:Item>
  </List>
  <List marker="bullet">
    <List:Item>Item A</List:Item>
  </List>
  <NumberField label="Bagels" value={count} min={1} max={24} step={1} onChange={setCount} />
  <Box transform="translateX(12px) rotate(15deg)" transformOrigin="center" transition="fast" />
  <Box transform="url(https://evil.example/x)" />
  <svg viewBox="0 0 100 40">
    <rect x="4" y="4" width="40" height="20" transition />
  </svg>
</Column>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('<span');
    expect(html).toContain('Summary:');
    expect(html).toContain('<ol');
    expect(html).toContain('<ul');
    expect(html).toContain('<li');
    expect(html).toContain('Bagels');
    expect(html).toContain('value="7"');
    expect(html).toContain('transform:translateX(12px) rotate(15deg)');
    expect(html).toContain('transition-duration:120ms');
    expect(html).toContain('transition-duration:200ms');
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('data-genui-error');
  });

  it('maps named and numeric Text/Span sizes without collapsing invalid values to 0px', () => {
    const smallEl = GENUI_CATALOG.Text?.({ size: 'small', children: 'Footnote' }) as ReactElement<{
      style?: { fontSize?: unknown; lineHeight?: unknown };
    }>;
    const inlineSmallEl = GENUI_CATALOG.Text?.({
      inline: true,
      size: 'small',
      children: 'Inline footnote',
    }) as ReactElement<{ style?: { fontSize?: unknown; lineHeight?: unknown } }>;
    const spanXsEl = GENUI_CATALOG.Span?.({ size: 'xs', children: 'Caption' }) as ReactElement<{
      style?: { fontSize?: unknown };
    }>;
    const invalidEl = GENUI_CATALOG.Text?.({ size: 'bogus', children: 'Bad' }) as ReactElement<{
      style?: { fontSize?: unknown; lineHeight?: unknown };
    }>;
    const zeroEl = GENUI_CATALOG.Text?.({ size: 0, children: 'Zero' }) as ReactElement<{
      style?: { fontSize?: unknown };
    }>;
    const negativeSpanEl = GENUI_CATALOG.Span?.({ size: -4, children: 'Neg' }) as ReactElement<{
      style?: { fontSize?: unknown };
    }>;

    expect(smallEl.props.style?.fontSize).toBeTruthy();
    expect(smallEl.props.style?.lineHeight).toBeTruthy();
    expect(inlineSmallEl.props.style?.fontSize).toBe(smallEl.props.style?.fontSize);
    expect(inlineSmallEl.props.style?.lineHeight).toBeUndefined();
    expect(spanXsEl.props.style?.fontSize).toBeTruthy();
    expect(spanXsEl.props.style?.fontSize).not.toBe(smallEl.props.style?.fontSize);
    expect(invalidEl.props.style?.fontSize).toBeUndefined();
    expect(invalidEl.props.style?.lineHeight).toBeUndefined();
    expect(zeroEl.props.style?.fontSize).toBeUndefined();
    expect(negativeSpanEl.props.style?.fontSize).toBeUndefined();

    const code = `<Column gap={4}>
  <Text size="small">Footnote copy</Text>
  <Text size="large">Headline copy</Text>
  <Text size={15}>Numeric px</Text>
  <Text size="bogus">Invalid keyword</Text>
  <Text size={0}>Zero px</Text>
  <Text size={-4}>Negative px</Text>
  <Text><Span size="xs">Caption run</Span> <Span size="bogus">Fallback run</Span></Text>
</Column>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('Footnote copy');
    expect(html).toContain('Headline copy');
    expect(html).toContain('font-size:15px');
    expect(html).toContain('Invalid keyword');
    expect(html).toContain('Zero px');
    expect(html).toContain('Negative px');
    expect(html).toContain('Caption run');
    expect(html).toContain('Fallback run');
    expect(html).not.toContain('font-size:0');
    expect(html).not.toContain('font-size:-4');
    expect(html).not.toContain('data-genui-error');
  });

  it('renders Image, Carousel, and FileRef/SessionRef/TodayRef while enforcing scheme and readonly boundaries', () => {
    const DATA_PNG =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const code = `<Column gap={10}>
  <Carousel title="Previews" subtitle="Snap gallery" itemWidth={220} gap={14}>
    <Image src="https://images.example.com/a.png" alt="Remote preview" caption="Hero card" aspectRatio="16/9" fit="cover" />
    <Image src="${DATA_PNG}" alt="Inline pixel" aspectRatio={1.5} />
    <Image src="javascript:alert(1)" alt="Blocked script" />
    <Image src="http://evil.example/track.png" alt="Blocked cleartext" />
    <Image src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="Blocked svg data" />
  </Carousel>
  <Row gap={6}>
    <FileRef path="apps/cli/src/index.ts" line={12} />
    <SessionRef id="sess_1">Design Review</SessionRef>
    <TodayRef date="2027-01-01" />
  </Row>
</Column>`;

    const caps = {
      openFile: () => {},
      openSession: () => {},
      openToday: () => {},
    };

    const liveHtml = renderToStaticMarkup(
      createElement(GenuiSurface, { code, capabilities: caps })
    );
    expect(liveHtml).toContain('Previews');
    expect(liveHtml).toContain('Snap gallery');
    expect(liveHtml).toContain('data-genui-carousel-slide');
    expect(liveHtml).toContain('width:220px');
    expect(liveHtml).toContain('src="https://images.example.com/a.png"');
    expect(liveHtml).toContain('Hero card');
    expect(liveHtml).toContain('aspect-ratio:16 / 9');
    expect(liveHtml).not.toContain('javascript:alert');
    expect(liveHtml).not.toContain('http://evil.example');
    expect(liveHtml).not.toContain('data:image/svg+xml');
    expect(liveHtml).toContain('Blocked script');
    expect(liveHtml).toContain('index.ts:12');
    expect(liveHtml).toContain('Design Review');
    expect(liveHtml).toContain('2027-01-01');
    expect(liveHtml).toContain('<button type="button" data-genui-file-ref=');
    expect(liveHtml).toContain('<button type="button" data-genui-session-ref=');
    expect(liveHtml).toContain('<button type="button" data-genui-today-ref=');
    expect(liveHtml).not.toContain('data-genui-error');

    // In anonymous readonly share views, external images degrade to alt fallback
    // (while inline base64 raster images still render) and ref chips render inert spans.
    const readonlyHtml = renderToStaticMarkup(
      createElement(
        SessionReadonlyContext.Provider,
        { value: { renderImage: () => null, renderFiles: () => null } },
        createElement(GenuiSurface, { code, capabilities: caps })
      )
    );
    expect(readonlyHtml).not.toContain('src="https://images.example.com/a.png"');
    expect(readonlyHtml).toContain(`src="${DATA_PNG}"`);
    expect(readonlyHtml).toContain('Remote preview');
    expect(readonlyHtml).not.toContain('<button type="button" data-genui-file-ref=');
    expect(readonlyHtml).not.toContain('<button type="button" data-genui-session-ref=');
    expect(readonlyHtml).not.toContain('<button type="button" data-genui-today-ref=');
    expect(readonlyHtml).toContain('<span data-genui-file-ref=');
    expect(readonlyHtml).toContain('<span data-genui-session-ref=');
    expect(readonlyHtml).toContain('<span data-genui-today-ref=');
  });

  it('packs overlapping ScheduleGrid events into lanes, flags non-free conflicts, and validates UTC ISO dates', () => {
    expect(parseScheduleTimeMinutes('09:30')).toBe(570);
    expect(parseScheduleTimeMinutes('2:30pm')).toBe(870);
    expect(parseScheduleTimeMinutes('12am')).toBe(0);
    expect(parseScheduleTimeMinutes(10.5)).toBe(630);
    expect(parseScheduleTimeMinutes('25:00')).toBeNull();
    expect(parseScheduleTimeMinutes('13pm')).toBeNull();

    const makeEvent = (
      id: string,
      startMin: number,
      endMin: number,
      status: NormalizedScheduleEvent['status'] = 'confirmed'
    ): NormalizedScheduleEvent => ({
      id,
      dayIndex: 0,
      dayKey: 'Mon',
      title: id,
      allDay: false,
      startMin,
      endMin,
      startLabel: '',
      endLabel: '',
      status,
      conflict: false,
      tone: 'accent',
    });

    const laidOut = computeScheduleDayLayout([
      makeEvent('a', 9 * 60, 10 * 60 + 30, 'confirmed'),
      makeEvent('b', 10 * 60, 11 * 60, 'proposed'),
      makeEvent('freeSlot', 10 * 60, 12 * 60, 'free'),
      makeEvent('c', 13 * 60, 14 * 60, 'confirmed'),
    ]);
    const byId = Object.fromEntries(laidOut.map((ev) => [ev.id, ev]));
    // 'a' and 'b' overlap and are non-free -> both conflict, packed across lanes.
    expect(byId.a.conflict).toBe(true);
    expect(byId.b.conflict).toBe(true);
    // 'freeSlot' overlaps in time for lane packing (3 lanes in cluster 1), but never triggers conflict.
    expect(byId.freeSlot.conflict).toBe(false);
    expect(byId.a.laneCount).toBe(3);
    expect(new Set([byId.a.lane, byId.b.lane, byId.freeSlot.lane]).size).toBe(3);
    // 'c' starts after cluster 1 ends -> resets to 1 lane and has no conflict.
    expect(byId.c.lane).toBe(0);
    expect(byId.c.laneCount).toBe(1);
    expect(byId.c.conflict).toBe(false);

    // Leap-year and cross-year UTC date math
    expect(parseIsoDateParts('2027-02-29')).toBeNull();
    expect(parseIsoDateParts('2028-02-29')?.iso).toBe('2028-02-29');
    expect(diffIsoDaysInclusive('2026-12-30', '2027-01-02')).toBe(4);
    const jan2027 = buildCalendarMonthCells(2027, 1);
    // 2027-01-01 is a Friday -> 4 leading Dec 2026 days (Mon Dec 28 .. Thu Dec 31)
    expect(jan2027[0]).toEqual({ iso: '2026-12-28', day: 28, inMonth: false });
    expect(jan2027[4]).toEqual({ iso: '2027-01-01', day: 1, inMonth: true });
    expect(jan2027).toHaveLength(35);
  });

  it('prevents SourceCard domain spoofing, strips unsafe URLs/readonly avatars, and parses Kbd/Avatar helpers', () => {
    expect(parseSafeExternalHttpUrl('https://www.rfc-editor.org/rfc/rfc9110')).toEqual({
      href: 'https://www.rfc-editor.org/rfc/rfc9110',
      host: 'www.rfc-editor.org',
      cleanDomain: 'rfc-editor.org',
    });
    expect(parseSafeExternalHttpUrl('javascript:alert(1)')).toBeNull();
    expect(parseSafeExternalHttpUrl('https://user:secret@evil.example/a')).toBeNull();
    expect(deriveAvatarInitials('Ada Lovelace')).toBe('AL');
    expect(deriveAvatarInitials('@code-reviewer')).toBe('CR');
    expect(deriveAvatarInitials('林晓')).toBe('林');
    expect(splitKbdKeys('⌘+Shift+P', '')).toEqual(['⌘', 'Shift', 'P']);
    expect(splitKbdKeys(undefined, '+')).toEqual(['+']);

    const code = `<Column gap={8}>
  <SourceCard
    index={1}
    title="HTTP Semantics"
    href="https://www.Editor-Actual.example/rfc9110"
    source="github.com"
    image="https://cdn.example.com/thumb.png"
    snippet="Authoritative specification"
  />
  <Citation index={2} href="javascript:alert(1)" label="Unsafe ref" />
  <AvatarGroup max={2} items={[
    { name: 'Ada Lovelace', src: 'https://cdn.example.com/ada.png' },
    { name: '林晓' },
    { name: 'Grace Hopper' }
  ]} />
  <Kbd keys="⌘+K" />
</Column>`;

    const liveHtml = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    // Real parsed host always leads even when `source` names a different domain.
    expect(liveHtml).toContain('editor-actual.example · github.com');
    expect(liveHtml).toContain('src="https://cdn.example.com/thumb.png"');
    expect(liveHtml).toContain('data-genui-citation="inert"');
    expect(liveHtml).not.toContain('javascript:alert');
    expect(liveHtml).toContain('data-genui-avatar-overflow="1"');
    expect(liveHtml).toContain('+1');
    expect(liveHtml).not.toContain('data-genui-error');

    const readonlyHtml = renderToStaticMarkup(
      createElement(
        SessionReadonlyContext.Provider,
        { value: { renderImage: () => null, renderFiles: () => null } },
        createElement(GenuiSurface, { code })
      )
    );
    expect(readonlyHtml).not.toContain('src="https://cdn.example.com/thumb.png"');
    expect(readonlyHtml).not.toContain('src="https://cdn.example.com/ada.png"');
    expect(readonlyHtml).toContain('AL');
    expect(readonlyHtml).toContain('林');
  });

  it('does not leak text-align from Row/Box cross-axis align props into child labels or prose', () => {
    const code = `<Row justify="between" align="center">
  <DateRangePicker label="出差窗口" start="2027-01-05" end="2027-01-07" defaultMonth="2027-01" />
  <Input label="检索词" value="tokyo" />
</Row>`;
    const html = renderToStaticMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('align-items:center');
    expect(html).not.toContain('text-align:center');
  });
});
