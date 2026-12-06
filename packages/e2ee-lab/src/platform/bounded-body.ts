/** Collect owned bytes inside the caller's existing raw transport lease. Overflow
 * still awaits cancellation, and cancellation failure still releases the reader. */
export async function readBoundedBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  onChunk?: (byteLength: number) => void
): Promise<Uint8Array | undefined> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let complete = false,
    size = 0;
  try {
    for (;;) {
      if (size > maxBytes) return undefined;
      const outcome = await reader.read();
      if (outcome.done) {
        complete = true;
        break;
      }
      if (outcome.value.byteLength > 0) onChunk?.(outcome.value.byteLength);
      size += outcome.value.byteLength;
      if (size > maxBytes) return undefined;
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
    try {
      if (!complete) await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}
