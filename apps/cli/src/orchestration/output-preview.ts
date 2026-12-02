import type {
  LodyOperationCompletion,
  LodyOperationItemResult,
  LodyOperationOutputPreview,
} from '@lody/shared';

/**
 * Head/tail previews of a target's assistant output. Offsets count Unicode code points,
 * like `lody_session_history` `maxChars`, so `continue` is exactly the history read
 * that returns the omitted range.
 */

const MARKER = '\n…\n';
const MARKER_CHARS = Array.from(MARKER).length;

export type OutputContinuation = { sessionId: string; turnId: string };

const bytes = (value: string) => Buffer.byteLength(value, 'utf8');

/**
 * `head` is a prefix and `tail` a suffix of an output of `total` characters. The
 * largest preview within `maxBytes` keeps about half its characters from each end.
 */
function fit(
  head: readonly string[],
  tail: readonly string[],
  total: number,
  maxBytes: number
): { text: string; from: number; to: number } {
  if (bytes(MARKER) > maxBytes) return { text: '', from: 0, to: total };
  const split = (kept: number) => {
    let headCount = Math.min(Math.ceil(kept / 2), head.length);
    const tailCount = Math.min(kept - headCount, tail.length);
    headCount = Math.min(kept - tailCount, head.length);
    return { headCount, tailCount };
  };
  const render = (kept: number) => {
    const { headCount, tailCount } = split(kept);
    return `${head.slice(0, headCount).join('')}${MARKER}${tail.slice(tail.length - tailCount).join('')}`;
  };
  let low = 0;
  let high = Math.min(head.length + tail.length, total);
  let best = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (bytes(render(middle)) <= maxBytes) {
      best = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  const { headCount, tailCount } = split(best);
  return { text: render(best), from: headCount, to: total - tailCount };
}

const preview = (
  text: string,
  total: number,
  from: number,
  to: number,
  continuation: OutputContinuation | undefined
): LodyOperationOutputPreview =>
  from >= to
    ? { text }
    : {
        truncated: true,
        totalChars: total,
        omitted: { from, to },
        ...(continuation ? { continue: { ...continuation, offset: from } } : {}),
        text,
      };

/** A preview of `text` within `maxBytes`, with the read that continues it. */
export function previewOutput(
  text: string,
  maxBytes: number,
  continuation?: OutputContinuation
): LodyOperationOutputPreview {
  if (bytes(text) <= maxBytes) return { text };
  const chars = Array.from(text);
  const bounded = fit(chars, chars, chars.length, maxBytes);
  return preview(bounded.text, chars.length, bounded.from, bounded.to, continuation);
}

/**
 * Bounds an already stored preview further, for the completion's own byte limit, keeping
 * its omission metadata exact. A legacy preview (truncated without a range) returns
 * undefined; its caller keeps the older byte-only treatment.
 */
export function reboundOutputPreview(
  output: LodyOperationOutputPreview,
  maxBytes: number,
  continuation: OutputContinuation
): LodyOperationOutputPreview | undefined {
  const chars = Array.from(output.text);
  if (!output.truncated) {
    if (bytes(output.text) <= maxBytes) return output;
    const bounded = fit(chars, chars, chars.length, maxBytes);
    return preview(bounded.text, chars.length, bounded.from, bounded.to, continuation);
  }
  const { omitted, totalChars } = output;
  if (!omitted || totalChars === undefined) return undefined;
  const head = chars.slice(0, omitted.from);
  const tail = chars.length === 0 ? [] : chars.slice(omitted.from + MARKER_CHARS);
  if (tail.length !== totalChars - omitted.to) return undefined;
  if (bytes(output.text) <= maxBytes) return output;
  const bounded = fit(head, tail, totalChars, maxBytes);
  return preview(bounded.text, totalChars, bounded.from, bounded.to, continuation);
}

const historyItem = (item: LodyOperationItemResult): LodyOperationItemResult =>
  item.status === 'succeeded' && item.output
    ? {
        ...item,
        output: {
          text: item.output.text,
          ...(item.output.truncated ? { truncated: true as const } : {}),
          ...(item.output.omittedBytes !== undefined
            ? { omittedBytes: item.output.omittedBytes }
            : {}),
        },
      }
    : item;

/**
 * A completion copied into Session history keeps the preview shape that every client
 * version parses, because older desktop and mobile readers validate it strictly. Agents
 * receive the omission range and continuation from the Operation store instead.
 */
export function historyOperationCompletion(
  completion: LodyOperationCompletion
): LodyOperationCompletion {
  if (completion.type === 'result')
    return { ...completion, value: { items: completion.value.items.map(historyItem) } };
  if (completion.type === 'cancelled' && completion.partial)
    return { ...completion, partial: { items: completion.partial.items.map(historyItem) } };
  return completion;
}
