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
