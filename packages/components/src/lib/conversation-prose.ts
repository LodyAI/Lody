import { displayItemHints } from '@lody/shared';
import type { MessageContent, SessionHistoryParsed } from '@lody/shared';
/**
 * How much RAW text is fed to the markdown cleanup before truncation.
 *
 * `getSearchableMarkdownText` runs eight regexes over its input. A streaming
 * turn's message object changes on every delta, so running it over the whole
 * answer would rescan tens of KB at token rate. We only ever render the first
 * {@link OUTLINE_PREVIEW_MAX_LENGTH} characters, so slicing FIRST makes the
 * cost constant and independent of answer length. The window is generous
 * enough that markdown syntax removed by the cleanup cannot starve the result.
 */
export const SUMMARY_SOURCE_WINDOW = 960;

/**
 * Calibrated against 1000 rounds sampled from 218 real local sessions, not
 * guessed. Those rounds run p25≈690, p50≈1530, p75≈3080 characters of prose, so
 * these cut the population into near-quarters (25/24/25/26).
 *
 * The first guess here was 400/2000/8000, which put 79% of rounds in the middle
 * two buckets and only 4% in the top one — the widest tick almost never
 * appeared, so the rail spent its whole range on three widths. Round numbers
 * near the measured quartiles are what make all four carry information.
 */
export const WEIGHT_THRESHOLDS = { light: 700, medium: 1_500, heavy: 3_000 } as const;

export const PLACEHOLDER_CHARS_PER_LINE = 88;
export const MAX_ASSISTANT_LINES = 60;
// Further prose cannot change either the outline weight or placeholder height.
export const SUMMARY_PROSE_LIMIT = Math.max(
  WEIGHT_THRESHOLDS.heavy,
  PLACEHOLDER_CHARS_PER_LINE * MAX_ASSISTANT_LINES
);

export const firstTextOf = (items: readonly MessageContent[]): string | null => {
  for (const item of items) {
    if (item.type !== 'bot_message') continue;
    const raw = item.body;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    return raw.slice(0, SUMMARY_SOURCE_WINDOW);
  }
  for (const item of items) {
    if (item.type !== 'text') continue;
    const raw = item.text;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    return raw.slice(0, SUMMARY_SOURCE_WINDOW);
  }
  return null;
};

/**
 * Approximate how much was said in a round. Counts prose only — tool payloads
 * and terminal output would make every implementation turn max out, which
 * defeats the point of a weight signal.
 */
export const proseLengthOf = (message: Pick<SessionHistoryParsed, 'items'>): number => {
  let total = 0;
  for (const item of message.items) {
    if (item.type === 'text' || item.type === 'thought') {
      total +=
        displayItemHints(item)?.proseLength?.() ??
        (typeof item.text === 'string' ? item.text.length : 0);
    } else if (item.type === 'proposed_plan') {
      total +=
        displayItemHints(item)?.proseLength?.() ??
        (typeof item.markdown === 'string' ? item.markdown.length : 0);
    } else if (item.type === 'bot_message') {
      total += typeof item.body === 'string' ? item.body.length : 0;
    }
    if (total >= SUMMARY_PROSE_LIMIT) return SUMMARY_PROSE_LIMIT;
  }
  return total;
};
