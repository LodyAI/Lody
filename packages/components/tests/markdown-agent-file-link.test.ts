import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import remarkMath from 'remark-math';
import { remarkCodexFileCitations } from '../src/lib/remark-codex-file-citations';
import { describe, expect, it } from 'vitest';
import {
  getMarkdownAgentFileCopyPath,
  isMarkdownAgentFileHref,
  normalizeMarkdownAgentFilePath,
  parseMarkdownAgentFileHref,
} from '../src/lib/markdown-agent-file-link';
import {
  resolveDirectMarkdownFileOpenTarget,
  resolveMarkdownImagePath,
  resolveSessionFileOpenTarget,
} from '../src/lib/session-file-open-target';

describe('Codex file citations through Markdown', () => {
  const renderCitation = (text: string) =>
    renderToStaticMarkup(
      createElement(
        Markdown,
        {
          remarkPlugins: [remarkMath, remarkCodexFileCitations],
          urlTransform: (href) =>
            isMarkdownAgentFileHref(href) ? href : defaultUrlTransform(href),
          components: {
            a: ({ node, href, children }) =>
              createElement(
                'span',
                {
                  'data-card': node?.properties?.['data-codex-file-citation'] === true,
                  'data-path': href ? decodeURIComponent(href) : '',
                },
                children
              ),
          },
        },
        text
      )
    );

  it('preserves surrounding prose and literal path punctuation', () => {
    const html = renderCitation(
      'Before :codex-file-citation{purpose="output" path="\n/tmp/预算 100% #1.xlsx\n" artifact_kind="workbook"} after'
    );
    expect(html).toContain('data-card="true"');
    expect(html).toContain('data-path="/tmp/预算 100% #1.xlsx"');
    expect(html).toContain('Before ');
    expect(html).toContain(' after');
    expect(html).not.toContain('codex-file-citation');
  });

  it.each([
    String.raw`C:\Users\agent\预算 draft.xlsx`,
    'C:/Users/agent/预算 draft.xlsx',
    '/D:/work/预算 draft.xlsx',
    String.raw`d:\exports\report 100% #1.xlsx`,
  ])('preserves drive-qualified artifact targets: %s', (path) => {
    const normalized = path.replace(/\\/gu, '/').replace(/^\/([a-z]:\/)/iu, '$1');
    const html = renderCitation(`:codex-file-citation{path="${path}" purpose="output"}`);
    expect(html).toContain('data-card="true"');
    expect(html).toContain(`data-path="${normalized}"`);
    expect(html).toContain(`>${normalized.split('/').pop()}</span>`);
    expect(normalizeMarkdownAgentFilePath(normalized, 'C:/workspace', true)).toBe(normalized);
  });

  it('preserves math leaf nodes alongside citation cards', () => {
    const html = renderCitation(
      'Before $x^2$ after.\n\n$$\ny = x + 1\n$$\n\n:codex-file-citation{path="/tmp/report.pdf"}'
    );
    expect(html).toContain('math-inline');
    expect(html).toContain('math-display');
    expect(html).toContain('x^2');
    expect(html).toContain('y = x + 1');
    expect(html).toContain('data-card="true"');
  });

  it.each([
    ':codex-file-citation{path=""}',
    ':codex-file-citation{path="https://example.com/a.xlsx"}',
    ':codex-file-citation{path="javascript:alert(1)"}',
    ':codex-file-citation{path="//example.com/a.xlsx"}',
    ':codex-file-citation{path="/tmp/a\nb.xlsx"}',
    ':codex-file-citation{path="/tmp/a.xlsx" path="/tmp/b.xlsx"}',
    ':codex-file-citation{path="/tmp/a.xlsx"',
    '` :codex-file-citation{path="/tmp/a.xlsx"} `',
    '```text\n:codex-file-citation{path="/tmp/a.xlsx"}\n```',
  ])('does not create a card for %s', (text) => {
    expect(renderCitation(text)).not.toContain('data-card="true"');
  });
});

describe('local file:// URI agent file links', () => {
  it('parses POSIX, localhost, Windows drive, and percent-encoded file:// URIs with line anchors', () => {
    expect(parseMarkdownAgentFileHref('file:///Users/demo/notes.md#L10-L20')).toEqual({
      filePath: '/Users/demo/notes.md',
      startLine: 10,
      endLine: 20,
      lineSuffixFormat: 'github',
    });
    expect(parseMarkdownAgentFileHref('file://localhost/Users/demo/guide.md:14:3')).toEqual({
      filePath: '/Users/demo/guide.md',
      startLine: 14,
      endLine: 3,
      lineSuffixFormat: 'colon',
    });
    expect(parseMarkdownAgentFileHref('file:///C:/Users/demo/plan.md#L8')).toEqual({
      filePath: 'C:/Users/demo/plan.md',
      startLine: 8,
      endLine: undefined,
      lineSuffixFormat: 'github',
    });
    expect(parseMarkdownAgentFileHref('file:///c%3A/repo/notes.md:L12')).toEqual({
      filePath: 'c:/repo/notes.md',
      startLine: 12,
      endLine: undefined,
      lineSuffixFormat: 'vscode',
    });
    expect(
      resolveDirectMarkdownFileOpenTarget('file:///Users/demo/my%20notes/%E6%96%87%E6%A1%A3.md#L5')
    ).toEqual({
      filePath: '/Users/demo/my notes/文档.md',
      startLine: 5,
      lineSuffixFormat: 'github',
      fromMarkdownLink: true,
    });
  });

  it('copies decoded host paths without file:// prefix or line anchors and normalizes workspace roots', () => {
    expect(getMarkdownAgentFileCopyPath('file:///Users/demo/my%20notes/plan.md#L10-L20')).toBe(
      '/Users/demo/my notes/plan.md'
    );
    expect(getMarkdownAgentFileCopyPath('file:///C:/repo/notes.md:12')).toBe('C:/repo/notes.md');
    expect(
      normalizeMarkdownAgentFilePath('file:///Users/demo/repo/docs/guide.md#L4', '/Users/demo/repo')
    ).toBe('docs/guide.md#L4');
    expect(
      resolveSessionFileOpenTarget({
        rawPath: 'file:///Users/demo/repo/docs/guide.md#L4',
        pathKind: 'markdown-href',
        workspacePath: '/Users/demo/repo',
      })
    ).toEqual({
      filePath: 'docs/guide.md',
      startLine: 4,
      fromMarkdownLink: true,
      lineSuffixFormat: 'github',
    });
  });

  it.each([
    'file://evil.example/etc/passwd',
    'file:////evil.example/share/notes.md',
    'file://',
    'file:///',
    'file://localhost',
    'file://localhost/',
    'file:/tmp/notes.md',
    'file:///tmp/notes.md?query=1',
    'file:///tmp/notes.md#heading',
    'https://example.com/notes.md',
    'javascript:alert(1)',
    '//D:/work/scene.blend',
  ])('rejects non-local or malformed URI %s', (href) => {
    expect(isMarkdownAgentFileHref(href)).toBe(false);
    expect(parseMarkdownAgentFileHref(href)).toBeNull();
  });

  it('normalizes leading-slash Windows drive paths across parsing, copying, open targets, and Markdown images', () => {
    expect(parseMarkdownAgentFileHref('/D%3A/work/models/scene.blend#L12')).toEqual({
      filePath: 'D:/work/models/scene.blend',
      startLine: 12,
      endLine: undefined,
      lineSuffixFormat: 'github',
    });
    expect(parseMarkdownAgentFileHref('/D:\\work\\models\\scene.blend')).toEqual({
      filePath: 'D:/work/models/scene.blend',
      startLine: undefined,
      endLine: undefined,
      lineSuffixFormat: undefined,
    });
    expect(resolveDirectMarkdownFileOpenTarget('/D:/work/%E6%A8%A1%E5%9E%8B.blend')).toEqual({
      filePath: 'D:/work/模型.blend',
      fromMarkdownLink: true,
    });
    expect(resolveDirectMarkdownFileOpenTarget('%2FD%3A/work/scene.blend')).toEqual({
      filePath: 'D:/work/scene.blend',
      fromMarkdownLink: true,
    });
    expect(getMarkdownAgentFileCopyPath('/D%3A/work/my%20models/scene.blend#L12')).toBe(
      'D:/work/my models/scene.blend'
    );
    expect(
      resolveSessionFileOpenTarget({
        rawPath: '/D:/work/models/scene.blend#L4',
        pathKind: 'markdown-href',
        workspacePath: 'D:\\work',
      })
    ).toEqual({
      filePath: 'models/scene.blend',
      startLine: 4,
      fromMarkdownLink: true,
      lineSuffixFormat: 'github',
    });
    expect(resolveMarkdownImagePath('D:\\work\\README.md', '/D:/work/render.png')).toBe(
      'D:/work/render.png'
    );
  });
});
