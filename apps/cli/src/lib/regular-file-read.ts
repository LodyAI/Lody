import fs from 'node:fs';

export type ReadRegularFileOptions = {
  maxBytes: number;
  prefixBytes?: number;
  allowEmpty?: boolean;
  noFollow?: boolean;
  label?: string;
  emptyError?: string;
  tooLargeError?: (sizeBytes: number) => string;
  symlinkError?: string;
  notFileError?: string;
  openError?: (error: unknown) => Error;
};

/**
 * Opens a regular file once with `O_NONBLOCK` (and optional `O_NOFOLLOW`),
 * validates `fstat` through the same fd, and reads either up to `prefixBytes`
 * or the entire file using a bounded short-read loop.
 */
export async function readRegularFileBytes(
  filePath: string,
  options: ReadRegularFileOptions
): Promise<{ bytes: Buffer; sizeBytes: number }> {
  const label = options.label ?? 'File';
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NONBLOCK ?? 0) |
    (options.noFollow ? (fs.constants.O_NOFOLLOW ?? 0) : 0);

  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (options.noFollow && code === 'ELOOP') {
      throw new Error(options.symlinkError ?? `${label} path must not be a symlink: ${filePath}`, {
        cause: error,
      });
    }
    if (options.openError) {
      throw options.openError(error);
    }
    throw error;
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(options.notFileError ?? `${label} path is not a file: ${filePath}`);
    }
    if (stat.size <= 0) {
      if (options.allowEmpty && stat.size === 0) {
        return { bytes: Buffer.alloc(0), sizeBytes: 0 };
      }
      throw new Error(options.emptyError ?? `${label} is empty: ${filePath}`);
    }
    if (stat.size > options.maxBytes) {
      throw new Error(
        options.tooLargeError
          ? options.tooLargeError(stat.size)
          : `${label} exceeds size limit (${stat.size} bytes > ${options.maxBytes} bytes): ${filePath}`
      );
    }

    const readLen =
      options.prefixBytes !== undefined ? Math.min(stat.size, options.prefixBytes) : stat.size;
    const buffer = Buffer.alloc(readLen);
    let offset = 0;
    while (offset < readLen) {
      const { bytesRead } = await handle.read(buffer, offset, readLen - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return {
      bytes: offset === readLen ? buffer : buffer.subarray(0, offset),
      sizeBytes: stat.size,
    };
  } finally {
    await handle.close();
  }
}
