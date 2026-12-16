import type { FileHandle } from 'node:fs/promises';

const FREE_BINARY_BYTES = 2 * 1024 * 1024;
export type BinaryPreviewAccess = 'local-ipc' | (() => Promise<boolean>);

/** Only the trusted IPC caller can bypass remote billing. Missing billing fails closed. */
export async function binaryPreviewLimit(
  size: number,
  ceiling: number,
  access: BinaryPreviewAccess | undefined
): Promise<number> {
  if (access === 'local-ipc' || size <= FREE_BINARY_BYTES || size > ceiling) return ceiling;
  try {
    if (await access?.()) return ceiling;
  } catch {
    // A billing failure cannot authorize larger reads.
  }
  return FREE_BINARY_BYTES;
}

/**
 * The caller owns path authorization, open flags and close. Probe one byte
 * beyond the budget even if the file grows after stat. Only project reads
 * may return the bounded prefix; session previews must reject truncation.
 */
export async function readPreviewBytes(handle: FileHandle, size: number, limit: number) {
  const end = limit + 1;
  let buffer = Buffer.allocUnsafe(Math.min(end, size + 1));
  let offset = 0;
  while (offset < end) {
    if (offset === buffer.length) {
      const grown = Buffer.allocUnsafe(Math.min(end, offset * 2));
      buffer.copy(grown);
      buffer = grown;
    }
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return { bytes: buffer.subarray(0, Math.min(offset, limit)), truncated: offset > limit };
}
