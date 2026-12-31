// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NEXT_MARKDOWN_MAX_CHARS,
  NEXT_MARKDOWN_MAX_LINES,
  NEXT_MARKDOWN_MAX_TABLE_PIPES,
  NextMarkdown,
  type NextMarkdownLabels,
} from '../src/ui/next-markdown';

const EN_LABELS: NextMarkdownLabels = { copy: 'Copy', copied: 'Copied', failed: 'Copy failed' };
const ZH_LABELS: NextMarkdownLabels = { copy: '复制代码', copied: '已复制', failed: '复制失败' };

describe('NextMarkdown', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    if (originalClipboard) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps raw HTML escaped and blocks images, remote loads, and link navigation', () => {
    const sample = [
      '<script>alert(1)</script> <img src="https://evil.example/px.png" onerror="alert(2)">',
      '<iframe src="https://evil.example/embed"></iframe>',
      '![tracking pixel](https://evil.example/pixel.png)',
      '![](data:image/svg+xml,<svg/>)',
      '[bad](javascript:alert(3)) [safe](https://example.com/doc) <https://example.org>',
    ].join('\n\n');

    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(<NextMarkdown text={sample} labels={EN_LABELS} />);

    expect(
      container.querySelectorAll('script, img, iframe, a, svg, form, object, embed').length
    ).toBe(0);
    expect(container.querySelectorAll('[href], [src]').length).toBe(0);
    expect(container.textContent).toContain('<script>alert(1)</script>');
    expect(container.textContent).toContain('[tracking pixel]');
    expect(container.textContent).not.toContain('[image]');
    expect(container.textContent).toContain('bad');
    expect(container.textContent).toContain('safe');
  });

  it('renders common Markdown and GFM elements safely without altering plain E2E text', () => {
    const md = [
      '# Title',
      '',
      '> quote',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      '~~old~~',
    ].join('\n');
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(<NextMarkdown text={md} labels={EN_LABELS} />);

    expect(container.querySelector('h1')?.textContent).toBe('Title');
    expect(container.querySelector('blockquote')?.textContent).toContain('quote');
    expect(container.querySelector('table')).not.toBeNull();
    expect(container.querySelector('del')?.textContent).toBe('old');

    const e2eLong = 'long-preview-' + '墨🙂"'.repeat(6500) + '-long-end';
    const plain = document.createElement('div');
    plain.innerHTML = renderToStaticMarkup(<NextMarkdown text={e2eLong} labels={EN_LABELS} />);
    expect(plain.textContent).toBe(e2eLong);
  });

  it('falls back to plain text on oversized chars, lines, or malicious wide/tall tables', () => {
    const tooLong = '# h\n' + 'a'.repeat(NEXT_MARKDOWN_MAX_CHARS);
    const tooManyLines = Array.from({ length: NEXT_MARKDOWN_MAX_LINES + 1 }, () => '- x').join(
      '\n'
    );
    const pipeBomb = [
      '|' + 'a|'.repeat(NEXT_MARKDOWN_MAX_TABLE_PIPES + 2),
      '|' + '-|'.repeat(NEXT_MARKDOWN_MAX_TABLE_PIPES + 2),
    ].join('\n');

    for (const sample of [tooLong, tooManyLines, pipeBomb]) {
      const container = document.createElement('div');
      container.innerHTML = renderToStaticMarkup(<NextMarkdown text={sample} labels={EN_LABELS} />);
      expect(container.querySelector('.nx-md-plain')).not.toBeNull();
      expect(container.querySelector('table, h1, li')).toBeNull();
      expect(container.textContent).toBe(sample);
    }
  });

  it('sanitizes code language and renders caller-provided labels for copy states', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    await act(async () => {
      root.render(<NextMarkdown text={'```ts\nconst x = 1;\n```'} labels={EN_LABELS} />);
    });

    expect(host.querySelector('.nx-md-code-lang')?.textContent).toBe('ts');
    const copyBtn = host.querySelector<HTMLButtonElement>('[data-testid="next-md-copy"]')!;
    expect(copyBtn.textContent).toBe('Copy');
    await act(async () => {
      copyBtn.click();
    });
    expect(writeText).toHaveBeenCalledWith('const x = 1;');
    expect(copyBtn.getAttribute('data-state')).toBe('copied');
    expect(copyBtn.textContent).toBe('Copied');

    writeText.mockRejectedValueOnce(new Error('denied'));
    await act(async () => {
      copyBtn.click();
    });
    expect(copyBtn.getAttribute('data-state')).toBe('error');
    expect(copyBtn.textContent).toBe('Copy failed');

    await act(async () => {
      root.render(<NextMarkdown text={'```<script>\necho hi\n```'} labels={ZH_LABELS} />);
    });
    expect(host.querySelector('.nx-md-code-lang')).toBeNull();
    expect(host.querySelector('[data-testid="next-md-copy"]')?.textContent).toBe('复制代码');
  });
});
