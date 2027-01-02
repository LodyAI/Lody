// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import {
  renderMarkdownMermaidSvg,
  resolveMermaidColors,
  withMermaidColors,
} from '../src/components/ai-gui/markdown-mermaid';

const rootSvgTag = (svg: string) => svg.slice(0, svg.indexOf('>') + 1);

describe('markdown mermaid rendering', () => {
  it('renders a flowchart that takes its colors from the surrounding theme', async () => {
    const svg = await renderMarkdownMermaidSvg(['graph TD', '  A[Start]-->B[Done]'].join('\n'));
    const root = rootSvgTag(svg);

    expect(root).toContain('pele-flowchart');
    expect(root).toContain('var(--pele-fg');
    // No literal palette is baked in, so the block's theme variables apply.
    expect(root).not.toMatch(/--pele-fg:/);
    expect(svg).toContain('Start');
  });

  it('renders diagram types the previous renderer showed as source', async () => {
    const pie = await renderMarkdownMermaidSvg(
      ['pie title Pets', '  "Dogs" : 40', '  "Cats" : 60'].join('\n')
    );
    const gantt = await renderMarkdownMermaidSvg(
      ['gantt', '  title Plan', '  section Build', '  Ship :a1, 2026-01-01, 3d'].join('\n')
    );

    expect(rootSvgTag(pie)).toContain('pele-pie');
    expect(pie.match(/class="pele-slice"/g)).toHaveLength(2);
    expect(pie).toContain('var(--pele-series-1');
    expect(rootSvgTag(gantt)).toContain('pele-gantt');
    expect(gantt).toContain('Ship');
  });

  it('drops diagram links and remote images', async () => {
    const svg = await renderMarkdownMermaidSvg(
      [
        'graph TD',
        '  A-->B',
        '  click A "https://example.com/track"',
        '  C@{ img: "https://example.com/pixel.png", label: "C" }',
      ].join('\n')
    );

    expect(svg).not.toContain('example.com');
  });

  it('falls back to a themed multi-line code block for unsupported diagram types', async () => {
    const svg = await renderMarkdownMermaidSvg(
      ['zenuml', '  title Order', '  Alice->Bob: hello'].join('\n')
    );

    expect(svg).not.toContain('Diagram unavailable');
    // One tspan per source line, so the fallback actually renders multi-line.
    expect(svg.match(/<tspan/g)).toHaveLength(3);
    expect(svg).toContain('zenuml');
    expect(svg).toContain('fill="var(--pele-surface');
    expect(svg).toContain('fill="var(--pele-fg');
  });

  it('falls back to the source listing on a syntax error', async () => {
    const svg = await renderMarkdownMermaidSvg(['graph TD', '  A-->'].join('\n'));

    expect(svg.match(/<tspan/g)).toHaveLength(2);
    expect(svg).toContain('A--&gt;');
  });

  it('escapes markup in the fallback source listing', async () => {
    const svg = await renderMarkdownMermaidSvg('zenuml <script>alert(1)</script>');

    expect(svg).not.toContain('<script>');
    expect(svg).toContain('&lt;script&gt;');
  });
});

describe('mermaid colors for copies that leave the block', () => {
  const themedHost = () => {
    const host = document.createElement('div');
    host.style.setProperty('--pele-fg', 'rgb(1, 2, 3)');
    host.style.setProperty('--pele-bg', 'rgb(250, 250, 250)');
    document.body.append(host);
    return host;
  };

  it('bakes the colors in effect into downloaded markup', async () => {
    const host = themedHost();
    const svg = await renderMarkdownMermaidSvg(['graph TD', '  A-->B'].join('\n'));

    const file = withMermaidColors(svg, resolveMermaidColors(host));
    const root = rootSvgTag(file);

    expect(root).toContain('--pele-fg:rgb(1, 2, 3)');
    expect(root).toContain('--pele-bg:rgb(250, 250, 250)');
    // Pele's own declarations still follow, so they read the baked values.
    expect(root).toContain('var(--pele-fg');
    host.remove();
  });
});

describe('CommonMark AST transcript code-fence extraction', () => {
  it('parses 4-backtick outer fences, tilde fences, and streaming open state while ignoring indented, inline, blockquote, and list fences', async () => {
    const { fenceOrdinal, fences } = await import('../src/plugins/transcript-surfaces');

    // Fast path for plain prose without fences.
    expect(fences('Plain assistant prose with `inline` code only.')).toEqual([]);

    // 4-space indented code blocks, inline code spans, blockquotes, and list items are ignored
    // so TranscriptMarkdown never slices mid-container.
    const nestedAndIndented = [
      'Paragraph with ```inline-span``` inside.',
      '',
      '    ```mermaid',
      '    indented-->ignored',
      '    ```',
      '',
      '> ```mermaid',
      '> quoted-->ignored',
      '> ```',
      '',
      '- list item',
      '  ```mermaid',
      '  listed-->ignored',
      '  ```',
    ].join('\n');
    expect(fences(nestedAndIndented)).toEqual([]);

    // 4-backtick outer fence containing 3-backtick inner lines stays open until 4+ backticks close it.
    const streamingFourBacktick = [
      '````markdown title="nested.md"',
      'Here is an inner diagram:',
      '```mermaid',
      'graph TD',
      '  A-->B',
      '```',
    ].join('\n');
    expect(fences(streamingFourBacktick)).toEqual([
      expect.objectContaining({
        language: 'markdown',
        meta: 'title="nested.md"',
        open: true,
        code: ['Here is an inner diagram:', '```mermaid', 'graph TD', '  A-->B', '```'].join('\n'),
      }),
    ]);

    const closedFourBacktickAndTilde = [
      streamingFourBacktick,
      '````',
      '',
      '~~~mermaid theme=dark',
      'graph LR',
      '  X-->Y',
      '~~~',
    ].join('\n');
    const extracted = fences(closedFourBacktickAndTilde);
    expect(extracted).toHaveLength(2);
    expect(extracted[0]).toMatchObject({
      language: 'markdown',
      meta: 'title="nested.md"',
      open: false,
      code: ['Here is an inner diagram:', '```mermaid', 'graph TD', '  A-->B', '```'].join('\n'),
    });
    expect(extracted[1]).toMatchObject({
      language: 'mermaid',
      meta: 'theme=dark',
      open: false,
      code: 'graph LR\n  X-->Y',
    });

    // Unclosed streaming chunks keep open: true until closing fence arrives.
    expect(fences('```mermaid')).toMatchObject([{ language: 'mermaid', code: '', open: true }]);
    expect(fences('```mermaid\ngraph TD')).toMatchObject([
      { language: 'mermaid', code: 'graph TD', open: true },
    ]);
    expect(fences('```mermaid\ngraph TD\n```')).toMatchObject([
      { language: 'mermaid', code: 'graph TD', open: false },
    ]);

    // fenceOrdinal counts only top-level fenced blocks deterministically across MessageContent items.
    const items = [
      { type: 'text' as const, text: `${nestedAndIndented}\n\n\`\`\`mermaid\nA-->B\n\`\`\`` },
      { type: 'text' as const, text: '~~~chart\n1,2,3\n~~~' },
    ];
    expect(fenceOrdinal(items, 0)).toBe(0);
    expect(fenceOrdinal(items, 1)).toBe(1);
    expect(fenceOrdinal(items, 2)).toBe(2);
  });
});
