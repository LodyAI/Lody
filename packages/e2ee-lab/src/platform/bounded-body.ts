/** Collect owned bytes inside the caller's existing raw transport lease. Overflow
 * still awaits cancellation, and cancellation failure still releases the reader. */
export async function readBoundedBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number | (() => number),
  onChunk?: (byteLength: number) => void,
  watchCap?: (notify: () => void) => () => void
): Promise<Uint8Array | undefined> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let complete = false,
    size = 0,
    overflowed = false;
  const currentLimit = () => (typeof maxBytes === 'function' ? maxBytes() : maxBytes);
  let onOverflow: (() => void) | null = null;
  const overflowPromise = new Promise<'overflow'>((resolve) => {
    onOverflow = () => resolve('overflow');
  });
  const unwatch = watchCap?.(() => {
    if (!overflowed && size > currentLimit()) {
      overflowed = true;
      onOverflow?.();
    }
  });
  try {
    for (;;) {
      if (overflowed || size > currentLimit()) return undefined;
      const outcome = await Promise.race([reader.read(), overflowPromise]);
      if (outcome === 'overflow') return undefined;
      if (outcome.done) {
        complete = true;
        break;
      }
      if (outcome.value.byteLength > 0) onChunk?.(outcome.value.byteLength);
      size += outcome.value.byteLength;
      if (size > currentLimit()) return undefined;
      chunks.push(new Uint8Array(outcome.value));
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } finally {
    unwatch?.();
    try {
      if (!complete) await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}
