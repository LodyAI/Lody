import { expect, type Locator } from '@playwright/test';

/**
 * The composer's text, read in the page from either composer element: the
 * mention editor (paragraphs of text, line breaks and chips) or a plain
 * textarea. Paragraph boundaries and inline breaks each count as one newline.
 */
export function composerText(composer: Locator): Promise<string> {
  return composer.evaluate((element) => {
    if (element instanceof HTMLTextAreaElement) return element.value;
    let text = '';
    element.querySelectorAll(':scope > p').forEach((paragraph, index) => {
      if (index > 0) text += '\n';
      paragraph.childNodes.forEach((node) => {
        if (node instanceof HTMLBRElement) {
          if (!node.hasAttribute('data-lexical-managed-linebreak')) text += '\n';
        } else {
          const mention =
            node instanceof Element ? node.querySelector('[data-mention-text]') : null;
          text += mention?.getAttribute('data-mention-text') ?? node.textContent ?? '';
        }
      });
    });
    return text;
  });
}

/** `toHaveValue` for a composer, retried like any web-first assertion. */
export async function expectComposerText(composer: Locator, expected: string | RegExp) {
  const poll = expect.poll(() => composerText(composer));
  if (typeof expected === 'string') await poll.toBe(expected);
  else await poll.toMatch(expected);
}

/** The composer element on a page: the mention editor or its plain textarea. */
export const COMPOSER_INPUT = '[data-lody-composer-input]';
