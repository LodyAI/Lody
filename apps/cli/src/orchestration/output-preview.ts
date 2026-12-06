import {
  estimateTextTokens,
  type LodyOperationCompletion,
  type LodyOperationItemResult,
  type LodyOperationOutputPreview,
} from '@lody/shared';

/**
 * Head/tail previews of a target's assistant output. Offsets count Unicode code points,
 * like `lody_session_history` `maxChars`, so `continue` is exactly the history read
 * that returns the omitted range.
 */

const MARKER = '\n…\n';
const MARKER_CHARS = Array.from(MARKER).length;
/** Legacy Loro Session history copy stays compact for desktop/mobile readers. */
export const HISTORY_OUTPUT_PREVIEW_MAX_BYTES = 8 * 1024;

export type OutputContinuation = { sessionId: string; turnId: string };
export type OutputPreviewBudget = { maxBytes: number; maxTokens?: number };

const bytes = (value: string) => Buffer.byteLength(value, 'utf8');
const normalizeBudget = (budget: number | OutputPreviewBudget): OutputPreviewBudget =>
  typeof budget === 'number' ? { maxBytes: budget } : budget;
const withinBudget = (value: string, budget: OutputPreviewBudget): boolean =>
  bytes(value) <= budget.maxBytes &&
  (budget.maxTokens === undefined || estimateTextTokens(value) <= budget.maxTokens);

/** Fit head+tail code points of `chars` into an arbitrary monotonic predicate in one binary search. */
export function fitHeadTailChars(
  chars: readonly string[],
  marker: string,
  fits: (text: string) => boolean,
  headRatio = 0.5
): { head: string; tail: string; text: string } {
  const render = (kept: number) => {
    const headCount = Math.ceil(kept * headRatio);
    const tailCount = kept - headCount;
    const head = chars.slice(0, headCount).join('');
    const tail = chars.slice(chars.length - tailCount).join('');
    return { head, tail, text: `${head}${marker}${tail}` };
  };
  let low = 0;
  let high = chars.length;
  let best = render(0);
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = render(middle);
    if (fits(candidate.text)) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

/** Truncate UTF-8 text from the middle on Unicode code-point boundaries to fit `maxBytes`. */
export function truncateUtf8HeadTail(
  text: string,
  maxBytes: number
): { text: string; truncated?: true; omittedBytes?: number } {
  const originalBytes = bytes(text);
  if (originalBytes <= maxBytes) return { text };
  const marker = maxBytes >= 5 ? MARKER : '';
  const best = fitHeadTailChars(Array.from(text), marker, (value) => bytes(value) <= maxBytes);
  return {
    text: best.text,
    truncated: true as const,
    omittedBytes: originalBytes - bytes(best.head + best.tail),
  };
}

/**
 * `head` is a prefix and `tail` a suffix of an output of `total` characters. The
 * largest preview within `budget` keeps ~45% from the start and ~55% from the end
 * so conclusions/summaries at the tail survive.
 */
function fit(
  head: readonly string[],
  tail: readonly string[],
  total: number,
  budget: OutputPreviewBudget
): { text: string; from: number; to: number } {
  if (!withinBudget(MARKER, budget)) return { text: '', from: 0, to: total };
  const split = (kept: number) => {
    let headCount = Math.min(Math.floor(kept * 0.45), head.length);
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
    if (withinBudget(render(middle), budget)) {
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

/** A preview of `text` within `budget`, with the read that continues it. */
export function previewOutput(
  text: string,
  budget: number | OutputPreviewBudget,
  continuation?: OutputContinuation
): LodyOperationOutputPreview {
  const normalized = normalizeBudget(budget);
  if (withinBudget(text, normalized)) return { text };
  const chars = Array.from(text);
  const bounded = fit(chars, chars, chars.length, normalized);
  return preview(bounded.text, chars.length, bounded.from, bounded.to, continuation);
}

/**
 * Bounds an already stored preview further, for the completion's own byte limit, keeping
 * its omission metadata exact. A legacy preview (truncated without a range) returns
 * undefined; its caller keeps the older byte-only treatment.
 */
export function reboundOutputPreview(
  output: LodyOperationOutputPreview,
  budget: number | OutputPreviewBudget,
  continuation: OutputContinuation
): LodyOperationOutputPreview | undefined {
  const normalized = normalizeBudget(budget);
  const chars = Array.from(output.text);
  if (!output.truncated) {
    if (withinBudget(output.text, normalized)) return output;
    const bounded = fit(chars, chars, chars.length, normalized);
    return preview(bounded.text, chars.length, bounded.from, bounded.to, continuation);
  }
  const { omitted, totalChars } = output;
  if (!omitted || totalChars === undefined) return undefined;
  const head = chars.slice(0, omitted.from);
  const tail = chars.length === 0 ? [] : chars.slice(omitted.from + MARKER_CHARS);
  if (tail.length !== totalChars - omitted.to) return undefined;
  if (withinBudget(output.text, normalized)) return output;
  const bounded = fit(head, tail, totalChars, normalized);
  return preview(bounded.text, totalChars, bounded.from, bounded.to, continuation);
}

const historyItem = (item: LodyOperationItemResult): LodyOperationItemResult => {
  if (item.status !== 'succeeded' || !item.output) return item;
  const original = item.output;
  if (bytes(original.text) <= HISTORY_OUTPUT_PREVIEW_MAX_BYTES) {
    return {
      ...item,
      output: {
        text: original.text,
        ...(original.truncated ? { truncated: true as const } : {}),
        ...(original.omittedBytes !== undefined ? { omittedBytes: original.omittedBytes } : {}),
      },
    };
  }
  const rebounded =
    (item.assistantTurnId
      ? reboundOutputPreview(original, HISTORY_OUTPUT_PREVIEW_MAX_BYTES, {
          sessionId: item.target.sessionId,
          turnId: item.assistantTurnId,
        })
      : undefined) ?? previewOutput(original.text, HISTORY_OUTPUT_PREVIEW_MAX_BYTES);
  const extraOmittedBytes = Math.max(0, bytes(original.text) - bytes(rebounded.text));
  const omittedBytes = (original.omittedBytes ?? 0) + extraOmittedBytes;
  return {
    ...item,
    output: {
      text: rebounded.text,
      truncated: true as const,
      ...(omittedBytes > 0 ? { omittedBytes } : {}),
    },
  };
};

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
