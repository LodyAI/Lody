import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';
import { remarkHtmlBr } from '../src/lib/remark-html-br';

describe('remarkHtmlBr', () => {
  const render = (text: string) =>
    renderToStaticMarkup(
      createElement(Markdown, { remarkPlugins: [remarkGfm, remarkHtmlBr] }, text)
    );

  it('renders <br>, <br/>, and <br /> inside GFM table cells as real line breaks', () => {
    const md = [
      '| # | Notes |',
      '| --- | --- |',
      '| 1 | first<br>second<br/>third<br />fourth |',
    ].join('\n');
    const html = render(md);
    expect(html).toContain('<td>first<br/>second<br/>third<br/>fourth</td>');
    expect(html).not.toContain('&lt;br');
  });

  it('leaves non-br HTML tags and inline code spans literal when allowHtml is false', () => {
    const html = render('Use `<br>` or <span>raw</span> and <br class="x">');
    expect(html).toContain('<code>&lt;br&gt;</code>');
    expect(html).toContain('&lt;span&gt;raw&lt;/span&gt;');
    expect(html).toContain('&lt;br class=&quot;x&quot;&gt;');
  });
});
