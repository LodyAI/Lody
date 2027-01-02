// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown';
import { describe, expect, it } from 'vitest';

import type { MessageTextSpan } from '@lody/shared';
import {
  isGitHubReferenceLabel,
  parseGitHubReferenceUrl,
} from '../src/components/ai-gui/github-reference-link';
import { USER_MARKDOWN_REMARK_PLUGINS } from '../src/components/ai-gui/markdown-renderer';
import { prepareUserMessageMarkdown } from '../src/components/ai-gui/user-message-markdown';
import { getComposerMentionChip } from '../src/components/mentions/mention-chips';
import { MessageTextWithChips } from '../src/components/mentions/message-text-chips';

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

  it('rejects GitHub chip replacement when link text names a different repo or kind', () => {
    const issueRef = parseGitHubReferenceUrl('https://github.com/LodyAI/Lody/issues/5715')!;
    expect(isGitHubReferenceLabel('#5715', issueRef)).toBe(true);
    expect(isGitHubReferenceLabel('LodyAI/Lody#5715', issueRef)).toBe(true);
    expect(isGitHubReferenceLabel('Issue #5715', issueRef)).toBe(true);
    expect(isGitHubReferenceLabel('https://github.com/LodyAI/Lody/issues/5715', issueRef)).toBe(
      true
    );

    expect(isGitHubReferenceLabel('other/repo#5715', issueRef)).toBe(false);
    expect(isGitHubReferenceLabel('PR #5715', issueRef)).toBe(false);
    expect(isGitHubReferenceLabel('https://github.com/other/repo/issues/5715', issueRef)).toBe(
      false
    );
    expect(isGitHubReferenceLabel('https://github.com/LodyAI/Lody/pull/5715', issueRef)).toBe(
      false
    );
  });

  it('unifies Tier-2 entity reference chips and keeps Tier-1 inline tokens background-less', () => {
    const issueChip = getComposerMentionChip(
      { start: 0, end: 5, value: '#5715', kind: 'issue' },
      '#5715'
    );
    expect(issueChip?.icon).toBeTruthy();
    expect(issueChip?.textPrefixLength).toBe(0);

    const text = 'Check @src/a.ts and #5715 and [@Fix](lody://session/s1)';
    const fileStart = text.indexOf('@src/a.ts');
    const issueStart = text.indexOf('#5715');
    const sessionStart = text.indexOf('[@Fix]');
    const html = renderToStaticMarkup(
      createElement(MessageTextWithChips, {
        text,
        spans: [
          {
            start: fileStart,
            end: fileStart + 9,
            kind: 'file',
            label: '@src/a.ts',
            target: 'src/a.ts',
          },
          {
            start: issueStart,
            end: issueStart + 5,
            kind: 'issue',
            label: '#5715',
            target: '#5715',
          },
          { start: sessionStart, end: text.length, kind: 'session', label: 'Fix', target: 's1' },
        ],
      })
    );
    const root = document.createElement('div');
    root.innerHTML = html;
    const refChips = Array.from(root.querySelectorAll('.markdown-reference-chip'));
    expect(refChips.map((el) => el.textContent)).toEqual(['#5715', 'Fix']);
    // File mention stays a Tier-1 inline token without `.markdown-reference-chip`.
    expect(refChips.some((el) => el.textContent?.includes('src/a.ts'))).toBe(false);
  });
});
