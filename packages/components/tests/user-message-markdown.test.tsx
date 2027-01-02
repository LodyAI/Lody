// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown';
import { describe, expect, it } from 'vitest';

import type { MessageTextSpan } from '@lody/shared';
import { USER_MARKDOWN_REMARK_PLUGINS } from '../src/components/ai-gui/markdown-renderer';
import { prepareUserMessageMarkdown } from '../src/components/ai-gui/user-message-markdown';

function renderUserMessage(text: string, spans?: MessageTextSpan[], truncated = false) {
  const { source, rehypeChips } = prepareUserMessageMarkdown({ text, spans, truncated });
  const components: Components = {
    span: ({ node, ...props }) => (
      <span data-message-chip={node?.properties.dataUserMessageChip} {...props} />
    ),
    img: ({ alt }) => <span>{alt}</span>,
  };
  return renderToStaticMarkup(
    createElement(Markdown, {
      children: source,
      components,
      remarkPlugins: USER_MARKDOWN_REMARK_PLUGINS,
      rehypePlugins: [rehypeChips],
      urlTransform: defaultUrlTransform,
    })
  );
}

describe('user message Markdown', () => {
  it('renders prose, code, lists, explicit and bare URLs while retaining send-time mention chips', () => {
    const code = String.fromCharCode(96);
    const text = [
      'Read **bold text**, ' +
        code +
        'src/file.ts' +
        code +
        ', and [the docs](https://docs.example.com).',
      '',
      '- first item',
      '- second item with https://example.org/path',
      '',
      'Issue #482 needs a fix.',
    ].join(String.fromCharCode(10));
    const mentionStart = text.indexOf('#482');
    const spans: MessageTextSpan[] = [
      {
        start: mentionStart,
        end: mentionStart + '#482'.length,
        kind: 'issue',
        label: '#482',
        target: '482',
      },
    ];

    const html = renderUserMessage(text, spans);

    expect(html).toContain('<strong>bold text</strong>');
    expect(html).toContain('<code>src/file.ts</code>');
    expect(html).toContain('<ul>');
    expect(html).toContain('href="https://docs.example.com"');
    expect(html).toContain('href="https://example.org/path"');
    expect(html).toContain('data-message-chip="0"');
    expect(html).not.toContain('0');
  });

  it('ends an explicit quote before the next question and preserves literal comparisons and code', () => {
    const root = document.createElement('div');
    root.innerHTML = renderUserMessage(
      [
        '> **Latency**',
        '> How high?',
        'Which runs?',
        '',
        '>= 2 seconds',
        '',
        '~~~',
        '> output',
        '~~~',
      ].join('\n')
    );

    expect(root.querySelectorAll('blockquote')).toHaveLength(1);
    const quote = root.querySelector('blockquote');
    expect(quote?.querySelector('strong')?.textContent).toBe('Latency');
    expect(quote?.textContent).toContain('How high?');
    expect(quote?.nextElementSibling?.textContent).toBe('Which runs?');
    expect(root.textContent).toContain('>= 2 seconds');
    expect(root.querySelector('pre code')?.textContent).toBe('> output\n');
  });

  it('does not leave a link clickable when its URL is cut by the collapsed message preview', () => {
    const html = renderUserMessage('Read https://example.com/path-that-continues', undefined, true);

    expect(html).toContain('<a>');
    expect(html).not.toContain('href=');
    expect(html).toContain('https://example.com/path-that-continues');
  });

  it('keeps a send-time mention intact if Markdown consumes its token in a link destination', () => {
    const text = '[issue](https://example.com/#482)';
    const mentionStart = text.indexOf('#482');
    const spans: MessageTextSpan[] = [
      {
        start: mentionStart,
        end: mentionStart + '#482'.length,
        kind: 'issue',
        label: '#482',
        target: '482',
      },
    ];
    const html = renderUserMessage(text, spans);

    expect(html).toContain('data-message-chip="-1"');
    expect(html).not.toContain('href="https://example.com/');
  });
});
