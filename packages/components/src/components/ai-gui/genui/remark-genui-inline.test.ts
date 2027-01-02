import { describe, expect, it } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { remarkGenuiInline } from './remark-genui-inline';

interface TreeNode {
  type: string;
  value?: string;
  children?: TreeNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

function run(markdown: string): TreeNode {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkGenuiInline);
  const tree = processor.parse(markdown);
  return processor.runSync(tree) as unknown as TreeNode;
}

function collect(node: TreeNode, type: string, found: TreeNode[] = []): TreeNode[] {
  if (node.type === type) found.push(node);
  for (const child of node.children ?? []) collect(child, type, found);
  return found;
}

describe('remarkGenuiInline', () => {
  it('rewrites a self-contained inline catalog tag in prose', () => {
    const tree = run('status: <Icon name="x-circle" color="danger" inline/> done');
    const nodes = collect(tree, 'genuiInline');
    expect(nodes).toHaveLength(1);
    expect(nodes[0].data?.hName).toBe('genui-inline');
    expect(nodes[0].data?.hProperties?.['dataGenuiTag']).toBe('Icon');
    expect(JSON.parse(String(nodes[0].data?.hProperties?.['dataGenuiProps']))).toEqual({
      name: 'x-circle',
      color: 'danger',
      inline: true,
    });
  });

  it('rewrites tags inside a GFM table cell', () => {
    const tree = run('| a | b |\n|---|---|\n| <Icon name="check"/> | x |');
    const nodes = collect(tree, 'genuiInline');
    expect(nodes).toHaveLength(1);
    expect(nodes[0].data?.hProperties?.['dataGenuiTag']).toBe('Icon');
  });

  it('leaves unterminated tags as plain text while streaming', () => {
    const tree = run('status: <Icon name="x-ci');
    expect(collect(tree, 'genuiInline')).toHaveLength(0);
    expect(collect(tree, 'html')).toHaveLength(0);
  });

  it('merges a tag pair wrapping plain text into one inline node', () => {
    const tree = run('服务在线 <Badge tone="success">running</Badge> 其余正常');
    const nodes = collect(tree, 'genuiInline');
    expect(nodes).toHaveLength(1);
    expect(JSON.parse(String(nodes[0].data?.hProperties?.['dataGenuiProps']))).toEqual({
      tone: 'success',
      children: 'running',
    });
    expect(collect(tree, 'html')).toHaveLength(0);
  });

  it('leaves a tag pair with formatted children as html nodes', () => {
    const tree = run('a <Badge tone="success">*bold*</Badge> b');
    expect(collect(tree, 'genuiInline')).toHaveLength(0);
  });

  it('leaves non-allowlist catalog tags as html nodes', () => {
    const tree = run('<Button label="go"/>');
    expect(collect(tree, 'genuiInline')).toHaveLength(0);
    expect(collect(tree, 'html')).toHaveLength(1);
  });

  it('leaves expression props as html nodes', () => {
    const tree = run('<Icon name={which}/>');
    expect(collect(tree, 'genuiInline')).toHaveLength(0);
    expect(collect(tree, 'html')).toHaveLength(1);
  });

  it('rewrites Progress with numeric literal props inside a GFM table cell', () => {
    const tree = run(
      '| Metric | Bar |\n|---|---|\n| Coverage | <Progress value={75} max={100} tone="success" /> |'
    );
    const nodes = collect(tree, 'genuiInline');
    expect(nodes).toHaveLength(1);
    expect(nodes[0].data?.hProperties?.['dataGenuiTag']).toBe('Progress');
    expect(JSON.parse(String(nodes[0].data?.hProperties?.['dataGenuiProps']))).toEqual({
      value: 75,
      max: 100,
      tone: 'success',
    });
  });

  it('rewrites nested Mock wireframes inside a GFM table cell including CommonMark autolink children', () => {
    const md =
      '| Layout | Schematic |\n|---|---|\n| Split | <Mock w={120} h={44}><Mock:Row><Mock:Cell w={28} tone="band" /><Mock:Box tone="soft" label="Main" /></Mock:Row></Mock> |';
    const tree = run(md);
    const nodes = collect(tree, 'genuiInline');
    expect(nodes).toHaveLength(1);
    expect(nodes[0].data?.hProperties?.['dataGenuiTag']).toBe('Mock');
    const parsed = JSON.parse(String(nodes[0].data?.hProperties?.['dataGenuiTree']));
    expect(parsed).toEqual({
      tag: 'Mock',
      props: { w: 120, h: 44 },
      children: [
        {
          tag: 'Mock:Row',
          props: {},
          children: [
            { tag: 'Mock:Cell', props: { w: 28, tone: 'band' } },
            { tag: 'Mock:Box', props: { tone: 'soft', label: 'Main' } },
          ],
        },
      ],
    });
  });

  it('rewrites inline SVG with whitelisted shapes and svg:text inside a GFM table cell', () => {
    const md =
      '| Mode | Icon |\n|---|---|\n| Append | <svg viewBox="0 0 64 32" width="64" height="32"><rect x="2" y="4" width="60" height="24" rx="4" fill="currentColor" fill-opacity="0.1" /><svg:text x="32" y="20" font-size="10" text-anchor="middle">OK</svg:text></svg> |';
    const tree = run(md);
    const nodes = collect(tree, 'genuiInline');
    expect(nodes).toHaveLength(1);
    expect(nodes[0].data?.hProperties?.['dataGenuiTag']).toBe('svg');
    const parsed = JSON.parse(String(nodes[0].data?.hProperties?.['dataGenuiTree']));
    expect(parsed.tag).toBe('svg');
    expect(parsed.children).toHaveLength(2);
    expect(parsed.children[1]).toEqual({
      tag: 'svg:text',
      props: { x: '32', y: '20', 'font-size': '10', 'text-anchor': 'middle' },
      children: ['OK'],
    });
  });

  it('rejects unclosed inline containers while streaming and rejects disallowed descendants or expressions', () => {
    expect(
      collect(run('| A | <Mock w={80} h={32}><Mock:Box label="Open" /> |'), 'genuiInline')
    ).toHaveLength(0);
    expect(
      collect(run('<svg viewBox="0 0 20 20"><script>alert(1)</script></svg>'), 'genuiInline')
    ).toHaveLength(0);
    expect(
      collect(run('<Mock w={dynamicWidth}><Mock:Box label="A" /></Mock>'), 'genuiInline')
    ).toHaveLength(0);
    expect(
      collect(run('<Mock w={80} h={32}><Button>Click</Button></Mock>'), 'genuiInline')
    ).toHaveLength(0);
  });

  it('rewrites inline FileRef, SessionRef, TodayRef, Citation, Kbd, and Avatar tags with literal props in prose and GFM tables', () => {
    const md = [
      'Check <FileRef path="src/app.ts" line={42} endLine={50} />, <SessionRef id="sess-1">Audit</SessionRef>, press <Kbd keys="⌘+K" />, and cite <Citation index={1} href="https://rfc-editor.org/rfc/rfc9110" label="RFC 9110" />.',
      '',
      '| Owner | Target |',
      '|---|---|',
      '| <Avatar name="Ada Lovelace" size="mini" /> | <TodayRef date="2027-01-01" focus="day" /> |',
      '| <Citation href={dynamicHref} label="Skip" /> | <FileRef path={dynamicPath} /> |',
    ].join('\n');
    const tree = run(md);
    const nodes = collect(tree, 'genuiInline');
    expect(nodes).toHaveLength(6);
    expect(
      nodes.map((node) => ({
        tag: node.data?.hProperties?.['dataGenuiTag'],
        props: JSON.parse(String(node.data?.hProperties?.['dataGenuiProps'])),
      }))
    ).toEqual([
      { tag: 'FileRef', props: { path: 'src/app.ts', line: 42, endLine: 50 } },
      { tag: 'SessionRef', props: { id: 'sess-1', children: 'Audit' } },
      { tag: 'Kbd', props: { keys: '⌘+K' } },
      {
        tag: 'Citation',
        props: { index: 1, href: 'https://rfc-editor.org/rfc/rfc9110', label: 'RFC 9110' },
      },
      { tag: 'Avatar', props: { name: 'Ada Lovelace', size: 'mini' } },
      { tag: 'TodayRef', props: { date: '2027-01-01', focus: 'day' } },
    ]);
  });
});
