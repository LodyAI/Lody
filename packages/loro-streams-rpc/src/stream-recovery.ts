export const LORO_JSON_STREAM_START_OFFSET = '-1';

export type LoroJsonStreamState = {
  nextOffset?: string;
  cursor?: string;
};

export type JsonStreamRecoveryAction = 'none' | 'reset_offset' | 'recreate_and_reset';

export function getJsonStreamErrorStatus(cause: unknown): number | undefined {
  return cause instanceof Error && 'status' in cause && typeof cause.status === 'number'
    ? cause.status
    : undefined;
}

export function isJsonStreamNotFoundError(cause: unknown): boolean {
  return (
    getJsonStreamErrorStatus(cause) === 404 ||
    (cause instanceof Error && /stream[_ ]not[_ ]found|\b404\b/i.test(cause.message))
  );
}

export function isJsonStreamOffsetGoneError(cause: unknown): boolean {
  return (
    getJsonStreamErrorStatus(cause) === 410 ||
    (cause instanceof Error && /stream[_ ]gone|offset[_ ]gone|\b410\b/i.test(cause.message))
  );
}

/**
 * Classifies live JSON-stream read errors that invalidate the saved offset:
 * - `404` (expired/deleted stream): recreate stream and restart from beginning.
 * - `410` (evicted/out-of-range offset): restart from earliest retained offset.
 */
export function classifyJsonStreamReadFailure(cause: unknown): JsonStreamRecoveryAction {
  if (isJsonStreamNotFoundError(cause)) return 'recreate_and_reset';
  if (isJsonStreamOffsetGoneError(cause)) return 'reset_offset';
  return 'none';
}

export function resetJsonStreamReadState(
  state: LoroJsonStreamState,
  resetOffset = LORO_JSON_STREAM_START_OFFSET
): void {
  state.nextOffset = resetOffset;
  state.cursor = undefined;
}

const NUMERIC_STREAM_OFFSET_RE = /^\d+$/u;
const COMPOSITE_STREAM_OFFSET_RE = /^(\d+)_(\d+)$/u;
const ZERO_STREAM_OFFSET_RE = /^0+$/u;
const ZERO_COMPOSITE_STREAM_OFFSET_RE = /^0+_0+$/u;

export function compareJsonStreamOffsets(lhs: string, rhs: string): -1 | 0 | 1 | undefined {
  const a = lhs.trim();
  const b = rhs.trim();
  if (NUMERIC_STREAM_OFFSET_RE.test(a) && NUMERIC_STREAM_OFFSET_RE.test(b)) {
    const an = BigInt(a);
    const bn = BigInt(b);
    return an < bn ? -1 : an > bn ? 1 : 0;
  }
  const am = COMPOSITE_STREAM_OFFSET_RE.exec(a);
  const bm = COMPOSITE_STREAM_OFFSET_RE.exec(b);
  if (am && bm) {
    const a0 = BigInt(am[1]!);
    const b0 = BigInt(bm[1]!);
    if (a0 !== b0) return a0 < b0 ? -1 : 1;
    const a1 = BigInt(am[2]!);
    const b1 = BigInt(bm[2]!);
    return a1 < b1 ? -1 : a1 > b1 ? 1 : 0;
  }
  return undefined;
}

export function isInitialJsonStreamOffset(offset: string | undefined): boolean {
  if (offset === undefined) return true;
  const trimmed = offset.trim();
  return (
    trimmed === '' ||
    trimmed === LORO_JSON_STREAM_START_OFFSET ||
    trimmed === 'now' ||
    ZERO_STREAM_OFFSET_RE.test(trimmed) ||
    ZERO_COMPOSITE_STREAM_OFFSET_RE.test(trimmed)
  );
}

export function isPositiveJsonStreamOffset(offset: string | undefined): boolean {
  if (offset === undefined) return false;
  const trimmed = offset.trim();
  if (NUMERIC_STREAM_OFFSET_RE.test(trimmed)) {
    return BigInt(trimmed) > 0n;
  }
  const match = COMPOSITE_STREAM_OFFSET_RE.exec(trimmed);
  if (match) {
    return BigInt(match[1]!) > 0n || BigInt(match[2]!) > 0n;
  }
  return false;
}

export function isStreamTailBehindOffset(
  tailOffset: string | undefined,
  savedOffset: string | undefined
): boolean {
  return (
    tailOffset !== undefined &&
    isPositiveJsonStreamOffset(savedOffset) &&
    compareJsonStreamOffsets(tailOffset, savedOffset!) === -1
  );
}
