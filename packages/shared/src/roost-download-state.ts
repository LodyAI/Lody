/**
 * Stored download position of one Roost stream, shared by the browser replica and the CLI.
 *
 * A row below `ROOST_STREAM_PROGRESS_VERSION` may hide turns its reader skipped: read that
 * stream once more from its start. An older Lody ignores the current version and writes its
 * own again, which makes the next upgrade recover again.
 */
import { ROOST_STREAM_PROGRESS_VERSION } from './roost-stream-format';

export type RoostDownloadCursor = {
  readonly streamUrl: string;
  readonly nextOffset: string;
  readonly updatedAtMs: number;
};

/** Whether a stored row (cursor or backward window) predates wire v2; absent rows do not. */
export function isOutdatedRoostDownloadState(row: unknown): boolean {
  if (row === null || row === undefined) return false;
  return (row as { version?: unknown }).version !== ROOST_STREAM_PROGRESS_VERSION;
}

const readCursorFields = (row: unknown, streamUrl: string): RoostDownloadCursor | null => {
  if (!row || typeof row !== 'object') return null;
  const { nextOffset, updatedAtMs, ...rest } = row as Partial<RoostDownloadCursor>;
  if (
    rest.streamUrl !== streamUrl ||
    typeof nextOffset !== 'string' ||
    nextOffset.length === 0 ||
    typeof updatedAtMs !== 'number' ||
    !Number.isFinite(updatedAtMs)
  ) {
    return null;
  }
  return { streamUrl, nextOffset, updatedAtMs };
};

/** The position to continue from, or null to start over. */
export const decodeRoostDownloadCursor = (
  row: unknown,
  streamUrl: string
): RoostDownloadCursor | null =>
  isOutdatedRoostDownloadState(row) ? null : readCursorFields(row, streamUrl);

export const encodeRoostDownloadCursor = (cursor: RoostDownloadCursor) => ({
  version: ROOST_STREAM_PROGRESS_VERSION,
  streamUrl: cursor.streamUrl,
  nextOffset: cursor.nextOffset,
  updatedAtMs: cursor.updatedAtMs,
});

/**
 * Whether an outdated cursor proves that the remote stream existed. Its recovery must then
 * treat a 404 as a lost stream, as a current cursor does, not as one that was never created.
 */
export function outdatedRoostCursorSawStream(row: unknown, streamUrl: string): boolean {
  if (!isOutdatedRoostDownloadState(row)) return false;
  const cursor = readCursorFields(row, streamUrl);
  return cursor !== null && cursor.nextOffset !== '-1';
}
