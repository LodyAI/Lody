import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { conversation } from '@lody/views/conversation/tokens.stylex';

export const quoteStyles = stylex.create({
  sent: {
    marginTop: { default: conversation.paragraphGap, ':first-child': 0 },
    marginBottom: { default: conversation.paragraphGap, ':last-child': 0 },
  },
  editor: {
    paddingTop: { default: null, ':has(> [data-markdown-quote]:first-child)': space[1] },
  },
  draft: {
    lineHeight: `calc(1lh + ${space[1]})`,
  },
  // The composer measures paragraph heights without margins. Put the gap on
  // the prose side so the quote rail ends with its last line of text.
  paragraph: {
    paddingTop: {
      default: null,
      ':is([data-markdown-quote] + p:not([data-markdown-quote]))': conversation.paragraphGap,
    },
    paddingBottom: {
      default: null,
      ':not([data-markdown-quote]):has(+ [data-markdown-quote])': conversation.paragraphGap,
    },
  },
  block: {
    marginInline: 0,
    borderInlineStartWidth: 2,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.gray3,
    paddingInlineStart: space[4],
    color: colors.secondaryLabel,
  },
});

type PromptLine = {
  start: number;
  contentStart: number;
  end: number;
  comparison: boolean;
};

/**
 * Only explicit quote lines participate. Chips are indivisible, even when their
 * expanded source contains newlines or fences. All offsets refer to the source.
 */
function scanPromptLines(
  text: string,
  chips: readonly { start: number; end: number }[] = []
): PromptLine[] {
  const lines: PromptLine[] = [];
  let fence = '';
  let chipIndex = 0;
  for (let start = 0; start <= text.length;) {
    const firstChip = chips[chipIndex];
    let end = text.indexOf('\n', start);
    while (chipIndex < chips.length && (end < 0 || chips[chipIndex]!.start < end)) {
      const chip = chips[chipIndex++]!;
      if (end >= 0 && end < chip.end) end = text.indexOf('\n', chip.end);
    }
    if (end < 0) end = text.length;
    // Stop syntax at the first chip. It cannot supply a marker or close a fence.
    const line =
      firstChip && firstChip.start < end
        ? text.slice(start, firstChip.start) + '\uFFFC'
        : text.slice(start, end).replace(/\r$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    let contentStart = start;
    let comparison = false;
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = '';
    } else if (marker) {
      if (marker[1]![0] !== '`' || !marker[2]!.includes('`')) fence = marker[1]!;
    } else {
      const prefix = /^ {0,3}>[ \t]/.exec(line);
      if (prefix) {
        contentStart += prefix[0].length;
      } else if (/^ {0,3}>=/.test(line)) {
        comparison = true;
      } else if (/^ {0,3}>$/.test(line)) {
        // Markdown uses a bare marker for a blank line within a quote.
        const previous = lines.at(-1);
        if (previous && previous.contentStart > previous.start) contentStart += line.length;
      }
    }
    lines.push({ start, contentStart, end, comparison });
    start = end + 1;
  }
  return lines;
}

export function readQuotedPromptLines(
  text: string,
  chips: readonly { start: number; end: number }[]
) {
  if (!/^ {0,3}>[ \t]/m.test(text)) return null;
  const lines = scanPromptLines(text, chips);
  return lines.some((line) => line.contentStart > line.start) ? lines : null;
}

/** CommonMark lets unmarked prose continue a quote. The composer ends it
 * on the first unmarked line. Add the boundary only to the display source,
 * after the user-message renderer has replaced chip payloads with tokens. */
export function userQuoteMarkdown(source: string): string {
  if (!/^ {0,3}>[ \t=]/m.test(source)) return source;
  let quoted = false;
  return scanPromptLines(source)
    .map(({ start, contentStart, end, comparison }) => {
      const line = source.slice(start, end);
      const endsQuote = quoted && contentStart === start && line.trim().length > 0;
      quoted = contentStart > start;
      return (endsQuote ? '\n' : '') + (comparison ? line.replace('>', '\\>') : line);
    })
    .join('\n');
}
