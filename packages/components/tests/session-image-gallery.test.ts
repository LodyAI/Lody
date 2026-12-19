import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type SessionHistoryParsed,
  type SessionId,
  FILE_DOWNLOAD_CHUNK_BYTES,
  type FileDownloadResponse,
} from '@lody/shared';
import { collectSessionImageGalleryEntries } from '../src/lib/session-image-gallery';
import { OPS, type PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createLocalPdfRangeTransport, PDF_RANGE_CHUNK_BYTES } from '../src/lib/pdf-file-preview';
import { PdfDocumentCache, type PdfDocumentResource } from '../src/lib/pdf-document-cache';
import { collectFileDownload } from '../src/lib/file-download';

function makePdfDocumentResource() {
  let handler: ((error: unknown) => void) | null = null;
  let disposeCalls = 0;
  const resource: PdfDocumentResource & { emitError(error: unknown): void } = {
    document: {} as PDFDocumentProxy,
    setErrorHandler: (next) => {
      handler = next;
    },
    dispose: () => {
      disposeCalls++;
      return Promise.resolve();
    },
    emitError: (error) => handler?.(error),
  };
  return { resource, disposeCalls: () => disposeCalls };
}

describe('session-image-gallery', () => {
  const sessionId = 'session-1' as SessionId;

  const buildMessage = (
    overrides: Partial<SessionHistoryParsed> & Pick<SessionHistoryParsed, 'id' | 'items'>
  ): SessionHistoryParsed => ({
    id: overrides.id,
    role: overrides.role ?? 'user',
    timestamp: overrides.timestamp ?? '2026-04-03T00:00:00.000Z',
    read: overrides.read ?? true,
    userId: overrides.userId,
    userTurnId: overrides.userTurnId,
    items: overrides.items,
    fileDiff: overrides.fileDiff,
    finished: overrides.finished,
    modelInfo: overrides.modelInfo,
    plan: overrides.plan,
    endedAt: overrides.endedAt,
  });

  describe('collectSessionImageGalleryEntries', () => {
    it('preserves conversation order across image items and image groups', () => {
      const messages: SessionHistoryParsed[] = [
        buildMessage({
          id: 'm-1',
          items: [
            {
              type: 'text',
              text: 'before',
            },
            {
              type: 'image',
              imageId: 'img-1',
              mimeType: 'image/png',
              fileName: 'first.png',
              sizeBytes: 128,
            },
          ],
        }),
        buildMessage({
          id: 'm-2',
          role: 'assistant',
          items: [
            {
              type: 'image_group',
              images: [
                {
                  imageId: 'img-2',
                  mimeType: 'image/jpeg',
                  fileName: 'second.jpg',
                  sizeBytes: 256,
                },
                {
                  imageId: 'img-3',
                  mimeType: 'image/webp',
                  sizeBytes: 512,
                },
              ],
            },
          ],
        }),
      ];

      expect(collectSessionImageGalleryEntries(messages, sessionId)).toEqual([
        {
          key: 'm-1:1:0:img-1',
          sessionId,
          messageId: 'm-1',
          galleryGroupId: 'm-1',
          imageId: 'img-1',
          mimeType: 'image/png',
          fileName: 'first.png',
          sizeBytes: 128,
          width: undefined,
          height: undefined,
          alt: 'first.png',
        },
        {
          key: 'm-2:0:0:img-2',
          sessionId,
          messageId: 'm-2',
          galleryGroupId: 'm-2',
          imageId: 'img-2',
          mimeType: 'image/jpeg',
          fileName: 'second.jpg',
          sizeBytes: 256,
          width: undefined,
          height: undefined,
          alt: 'second.jpg',
        },
        {
          key: 'm-2:0:1:img-3',
          sessionId,
          messageId: 'm-2',
          galleryGroupId: 'm-2',
          imageId: 'img-3',
          mimeType: 'image/webp',
          fileName: undefined,
          sizeBytes: 512,
          width: undefined,
          height: undefined,
          alt: undefined,
        },
      ]);
    });

    it('groups assistant images under their originating user turn', () => {
      const messages: SessionHistoryParsed[] = [
        buildMessage({
          id: 'user-1',
          role: 'user',
          items: [
            {
              type: 'image',
              imageId: 'img-user',
              mimeType: 'image/png',
              sizeBytes: 128,
            },
          ],
        }),
        buildMessage({
          id: 'assistant-1',
          role: 'assistant',
          userTurnId: 'user-1',
          items: [
            {
              type: 'image_group',
              images: [
                {
                  imageId: 'img-assistant-1',
                  mimeType: 'image/jpeg',
                  sizeBytes: 256,
                },
                {
                  imageId: 'img-assistant-2',
                  mimeType: 'image/webp',
                  sizeBytes: 512,
                },
              ],
            },
          ],
        }),
      ];

      expect(collectSessionImageGalleryEntries(messages, sessionId)).toEqual([
        expect.objectContaining({
          key: 'user-1:0:0:img-user',
          galleryGroupId: 'user-1',
        }),
        expect.objectContaining({
          key: 'assistant-1:0:0:img-assistant-1',
          galleryGroupId: 'user-1',
        }),
        expect.objectContaining({
          key: 'assistant-1:0:1:img-assistant-2',
          galleryGroupId: 'user-1',
        }),
      ]);
    });

    it('falls back to the message id when assistant turn linkage is missing', () => {
      const messages: SessionHistoryParsed[] = [
        buildMessage({
          id: 'assistant-legacy',
          role: 'assistant',
          items: [
            {
              type: 'image',
              imageId: 'img-legacy',
              mimeType: 'image/png',
              sizeBytes: 64,
            },
          ],
        }),
      ];

      expect(collectSessionImageGalleryEntries(messages, sessionId)).toEqual([
        expect.objectContaining({
          key: 'assistant-legacy:0:0:img-legacy',
          galleryGroupId: 'assistant-legacy',
        }),
      ]);
    });
  });
});

describe('pdf-file-preview', () => {
  describe('local PDF range transport', () => {
    async function loadSecondPage(requests: string[], fileChanged = false) {
      const data = makePaddedPdf();
      const fetchImpl: typeof fetch = async (_input, init) => {
        const range = new Headers(init?.headers).get('Range');
        if (!range) throw new Error('Range header was not sent.');
        requests.push(range);
        const match = range.match(/^bytes=(\d+)-(\d+)$/u);
        if (!match) throw new Error('Range header is invalid.');
        const begin = Number(match[1]);
        if (fileChanged && begin === 2 * PDF_RANGE_CHUNK_BYTES)
          return new Response(null, { status: 409 });
        const end = Math.min(Number(match[2]), data.length - 1);
        return new Response(data.subarray(begin, end + 1), {
          status: 206,
          headers: { 'Content-Range': `bytes ${begin}-${end}/${data.length}` },
        });
      };
      const failure = Promise.withResolvers<never>();
      const transport = await createLocalPdfRangeTransport({
        onError: failure.reject,
        url: 'lody-resource://file/padded-pdf',
        signal: new AbortController().signal,
        fetchImpl,
      });
      const loadingTask = transport.open(PDF_RANGE_CHUNK_BYTES);

      try {
        const document = await Promise.race([loadingTask.promise, failure.promise]);
        expect(document.numPages).toBe(2);
        expect((await document.getPage(1)).pageNumber).toBe(1);
        const page = await document.getPage(2);
        return await Promise.race([page.getOperatorList(), failure.promise]);
      } finally {
        await loadingTask.destroy();
      }
    }
    it('reports a stale resource during a later page read so the viewer can leave its loading state', async () => {
      await expect(loadSecondPage([], true)).rejects.toThrow(
        'PDF resource did not honor a byte range request'
      );
    });
    it('loads a later page with a multi-chunk image while keeping individual resource reads bounded', async () => {
      const requests: string[] = [];
      const operators = await loadSecondPage(requests);
      expect(operators.fnArray).toContain(OPS.paintImageXObject);
      expect(requests.length).toBeGreaterThan(1);
      expect(
        requests.every((range) => {
          const [, start, end] = range.match(/^bytes=(\d+)-(\d+)$/u) ?? [];
          return Number(end) - Number(start) + 1 <= PDF_RANGE_CHUNK_BYTES;
        })
      ).toBe(true);
    });

    it('reuses a released cached document without reading ranges again', async () => {
      const url = 'lody-resource://file/reused-pdf';
      const requests: string[] = [];
      const data = makePaddedPdf();
      const fetchImpl: typeof fetch = async (_input, init) => {
        const range = new Headers(init?.headers).get('Range');
        if (!range) throw new Error('Range header was not sent.');
        requests.push(range);
        const match = range.match(/^bytes=(\d+)-(\d+)$/u);
        if (!match) throw new Error('Range header is invalid.');
        const begin = Number(match[1]);
        const end = Math.min(Number(match[2]), data.length - 1);
        return new Response(data.subarray(begin, end + 1), {
          status: 206,
          headers: { 'Content-Range': `bytes ${begin}-${end}/${data.length}` },
        });
      };
      const failure = Promise.withResolvers<never>();
      const transport = await createLocalPdfRangeTransport({
        onError: failure.reject,
        url,
        signal: new AbortController().signal,
        fetchImpl,
      });
      const loadingTask = transport.open(PDF_RANGE_CHUNK_BYTES);
      const cache = new PdfDocumentCache();
      try {
        const document = await Promise.race([loadingTask.promise, failure.promise]);
        await Promise.race([(await document.getPage(2)).getOperatorList(), failure.promise]);
        cache
          .register(url, {
            document,
            setErrorHandler: (handler) => transport.setErrorHandler(handler),
            dispose: () => loadingTask.destroy(),
          })
          .release();

        const requestsAfterClose = requests.length;
        const reopened = cache.acquire(url);
        expect(reopened?.document).toBe(document);
        expect((await reopened!.document.getPage(2)).pageNumber).toBe(2);
        expect(requests).toHaveLength(requestsAfterClose);
        reopened?.release();
      } finally {
        await cache.dispose();
        await loadingTask.destroy();
      }
    });

    it('invalidates a cached document when a later range read fails and notifies its lease', async () => {
      const url = 'lody-resource://file/stale-cached-pdf';
      const requests: string[] = [];
      const data = makePaddedPdf();
      let failLaterRange = false;
      const fetchImpl: typeof fetch = async (_input, init) => {
        const range = new Headers(init?.headers).get('Range');
        if (!range) throw new Error('Range header was not sent.');
        requests.push(range);
        const match = range.match(/^bytes=(\d+)-(\d+)$/u);
        if (!match) throw new Error('Range header is invalid.');
        const begin = Number(match[1]);
        if (failLaterRange && begin === 2 * PDF_RANGE_CHUNK_BYTES) {
          return new Response(null, { status: 409 });
        }
        const end = Math.min(Number(match[2]), data.length - 1);
        return new Response(data.subarray(begin, end + 1), {
          status: 206,
          headers: { 'Content-Range': `bytes ${begin}-${end}/${data.length}` },
        });
      };
      const transport = await createLocalPdfRangeTransport({
        onError: () => {},
        url,
        signal: new AbortController().signal,
        fetchImpl,
      });
      const loadingTask = transport.open(PDF_RANGE_CHUNK_BYTES);
      const cache = new PdfDocumentCache();
      try {
        const document = await loadingTask.promise;
        const page = await document.getPage(2);
        const lease = cache.register(url, {
          document,
          setErrorHandler: (handler) => transport.setErrorHandler(handler),
          dispose: () => loadingTask.destroy(),
        });
        const leaseFailure = Promise.withResolvers<never>();
        leaseFailure.promise.catch(() => {});
        lease.setErrorHandler(leaseFailure.reject);
        failLaterRange = true;

        await expect(Promise.race([page.getOperatorList(), leaseFailure.promise])).rejects.toThrow(
          'PDF resource did not honor a byte range request'
        );
        expect(cache.acquire(url)).toBeUndefined();
        lease.release();
      } finally {
        await cache.dispose();
        await loadingTask.destroy();
      }
    });
  });

  describe('document cache', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('reuses a released document until its idle lifetime expires', () => {
      vi.useFakeTimers();
      const cache = new PdfDocumentCache({ ttlMs: 1_000 });
      const { resource, disposeCalls } = makePdfDocumentResource();
      const lease = cache.register('lody-resource://file/a', resource);
      lease.release();
      expect(disposeCalls()).toBe(0);

      const reopened = cache.acquire('lody-resource://file/a');
      expect(reopened?.document).toBe(resource.document);
      reopened?.release();

      vi.advanceTimersByTime(999);
      expect(disposeCalls()).toBe(0);
      vi.advanceTimersByTime(1);
      expect(disposeCalls()).toBe(1);
      expect(cache.acquire('lody-resource://file/a')).toBeUndefined();
    });

    it('keeps active documents while trimming the oldest idle entries', () => {
      vi.useFakeTimers();
      const cache = new PdfDocumentCache({ ttlMs: 1_000, maxIdleEntries: 1 });
      const first = makePdfDocumentResource();
      const second = makePdfDocumentResource();
      cache.register('lody-resource://file/a', first.resource).release();
      cache.register('lody-resource://file/b', second.resource).release();

      expect(first.disposeCalls()).toBe(1);
      expect(second.disposeCalls()).toBe(0);
      const reopened = cache.acquire('lody-resource://file/b');
      expect(reopened?.document).toBe(second.resource.document);
      reopened?.release();

      vi.advanceTimersByTime(1_000);
      expect(second.disposeCalls()).toBe(1);
    });

    it('invalidates an entry on failure and reports it to every active lease', () => {
      const cache = new PdfDocumentCache();
      const { resource, disposeCalls } = makePdfDocumentResource();
      const first = cache.register('lody-resource://file/a', resource);
      const second = cache.register('lody-resource://file/a', resource);
      const errors: unknown[] = [];
      first.setErrorHandler((error) => errors.push(error));
      const failure = new Error('stale resource');
      resource.emitError(failure);

      expect(errors).toEqual([failure]);
      expect(cache.acquire('lody-resource://file/a')).toBeUndefined();
      expect(disposeCalls()).toBe(0);

      first.release();
      expect(disposeCalls()).toBe(0);
      second.release();
      expect(disposeCalls()).toBe(1);
    });

    it('disposes an idle entry when its transport fails', () => {
      vi.useFakeTimers();
      const cache = new PdfDocumentCache({ ttlMs: 1_000 });
      const { resource, disposeCalls } = makePdfDocumentResource();
      cache.register('lody-resource://file/a', resource).release();

      resource.emitError(new Error('stale resource'));
      expect(disposeCalls()).toBe(1);
      vi.advanceTimersByTime(1_000);
      expect(disposeCalls()).toBe(1);
      expect(cache.acquire('lody-resource://file/a')).toBeUndefined();
    });

    it('does not displace a document that another preview is still using', () => {
      vi.useFakeTimers();
      const cache = new PdfDocumentCache({ ttlMs: 1_000 });
      const first = makePdfDocumentResource();
      const duplicate = makePdfDocumentResource();
      const firstLease = cache.register('lody-resource://file/a', first.resource);
      const duplicateLease = cache.register('lody-resource://file/a', duplicate.resource);

      duplicateLease.release();
      expect(duplicate.disposeCalls()).toBe(1);
      firstLease.release();
      expect(first.disposeCalls()).toBe(0);
      const reopened = cache.acquire('lody-resource://file/a');
      expect(reopened?.document).toBe(first.resource.document);
      reopened?.release();
    });
  });

  function makePaddedPdf(): Uint8Array {
    const header = '%PDF-1.4\n';
    const content = 'BT /F1 20 Tf 72 700 Td (Paged PDF works) Tj ET';
    const drawImage = 'q 360 0 0 360 0 0 cm /Im1 Do Q';
    const pixels = 'x'.repeat(360 * 360 * 3);
    const objects = [
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>\nendobj\n',
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
      '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
      `5 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`,
      '6 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 8 0 R >> >> /Contents 7 0 R >>\nendobj\n',
      `7 0 obj\n<< /Length ${drawImage.length} >>\nstream\n${drawImage}\nendstream\nendobj\n`,
      `8 0 obj\n<< /Type /XObject /Subtype /Image /Width 360 /Height 360 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n${pixels}\nendstream\nendobj\n`,
    ];
    let offset = header.length;
    const offsets = objects.map((object) => {
      const currentOffset = offset;
      offset += object.length;
      return currentOffset;
    });
    const padding = `%${'x'.repeat(PDF_RANGE_CHUNK_BYTES)}\n`;
    const xrefOffset = offset + padding.length;
    const xref = `xref\n0 9\n0000000000 65535 f \n${offsets.map((position) => `${String(position).padStart(10, '0')} 00000 n \n`).join('')}`;
    const trailer = `trailer\n<< /Size 9 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
    return new TextEncoder().encode(`${header}${objects.join('')}${padding}${xref}${trailer}`);
  }
});

describe('file-download', () => {
  const revision = 'a'.repeat(64);
  const response = (bytes: Buffer, offset: number): FileDownloadResponse => ({
    status: 'ok',
    path: 'file.bin',
    revision,
    offset,
    sizeBytes: bytes.length,
    data: bytes.subarray(offset, offset + FILE_DOWNLOAD_CHUNK_BYTES).toString('base64'),
  });
  describe('collectFileDownload', () => {
    it('assembles original bytes across ranges and carries the revision', async () => {
      const original = Buffer.alloc(FILE_DOWNLOAD_CHUNK_BYTES + 31, 0xff);
      const result = await collectFileDownload(async (range) => {
        if (range.offset > 0) expect(range.revision).toBe(revision);
        return response(original, range.offset);
      });
      expect(result).toEqual({ status: 'ok', bytes: new Uint8Array(original) });
    });
    it('rejects truncated, inconsistent and changed responses', async () => {
      const original = Buffer.alloc(FILE_DOWNLOAD_CHUNK_BYTES + 1);
      await expect(
        collectFileDownload(async () => ({ ...response(original, 0), data: '' }))
      ).rejects.toThrow('Incomplete');
      await expect(
        collectFileDownload(async ({ offset }) =>
          offset === 0
            ? response(original, 0)
            : { ...response(original, offset), revision: 'b'.repeat(64) }
        )
      ).rejects.toThrow('Invalid');
      await expect(
        collectFileDownload(async () => ({ status: 'error', code: 'file_changed' }))
      ).rejects.toThrow('file_changed');
    });
    it('refuses a file that grew past the Office budget before decoding the first range', async () => {
      const maxBytes = 25 * 1024 * 1024;
      const result = await collectFileDownload(
        async () => ({
          status: 'ok',
          path: 'book.xlsx',
          offset: 0,
          revision,
          sizeBytes: maxBytes + 1,
          data: '',
        }),
        { maxBytes }
      );
      expect(result).toEqual({ status: 'error', code: 'too_large' });
    });
    it('distinguishes plan refusal from other limits and stops after cancellation', async () => {
      for (const code of ['unsupported_protocol', 'paid_plan_required', 'too_large'] as const) {
        expect(await collectFileDownload(async () => ({ status: 'error', code }))).toEqual({
          status: 'error',
          code,
        });
      }
      const controller = new AbortController();
      await expect(
        collectFileDownload(
          async () => {
            controller.abort();
            return response(Buffer.alloc(FILE_DOWNLOAD_CHUNK_BYTES + 1), 0);
          },
          { signal: controller.signal }
        )
      ).rejects.toMatchObject({ name: 'AbortError' });
    });
  });
});
