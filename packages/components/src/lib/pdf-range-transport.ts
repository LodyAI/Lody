import { getDocument, PDFDataRangeTransport, PDFWorker } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PdfRangeReader, PdfRangeResult } from './pdf-file-preview';

// Range transport used by the lazy PDF preview. Lives in its own module so
// `pdf-file-preview.ts` can keep `isPdfFilePath` on the eager file-viewer
// path without statically importing `pdfjs-dist`; this module is reached
// only through the dynamic `import()` in `createLocalPdfRangeTransport`.
export class LocalPdfRangeTransport extends PDFDataRangeTransport {
  private readonly controller = new AbortController();
  private outstanding = 0;
  private errorHandler: ((error: unknown) => void) | null;

  constructor(
    initial: PdfRangeResult,
    signal: AbortSignal,
    private readonly readRange: PdfRangeReader,
    onError: (error: unknown) => void
  ) {
    super(initial.length, initial.bytes);
    this.errorHandler = onError;
    if (signal.aborted) {
      this.abort();
    } else {
      signal.addEventListener('abort', () => this.abort(), { once: true });
    }
  }

  setErrorHandler(handler: ((error: unknown) => void) | null): void {
    this.errorHandler = handler;
  }

  open(rangeChunkSize: number) {
    const worker = new PDFWorker();
    try {
      const task = getDocument({
        range: this,
        worker,
        disableStream: true,
        disableAutoFetch: true,
        rangeChunkSize,
      });
      return {
        promise: task.promise,
        destroy: async () => {
          this.abort();
          try {
            const closed = task.destroy();
            // A reader waiting for bytes has no error channel. Terminate its dedicated worker
            // directly when a cancelled or failed range can no longer satisfy that reader.
            if (this.outstanding > 0) void closed.catch(() => {});
            else await closed;
          } finally {
            worker.destroy();
          }
        },
      };
    } catch (error) {
      worker.destroy();
      throw error;
    }
  }

  override requestDataRange(begin: number, end: number): void {
    this.outstanding++;
    void this.readRange(begin, end, this.controller.signal, this.length)
      .then(({ bytes }) => {
        if (this.controller.signal.aborted) return;
        this.onDataRange(begin, bytes);
        this.outstanding--;
      })
      .catch((error: unknown) => {
        if (this.controller.signal.aborted) return;
        this.abort();
        this.errorHandler?.(error);
      });
  }

  override abort(): void {
    this.controller.abort();
  }
}
