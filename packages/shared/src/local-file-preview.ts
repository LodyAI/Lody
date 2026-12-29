import { z } from 'zod';

/** Local control plane only. File bytes never travel in this response. */
export const LocalFileResolutionSchema = z
  .object({
    status: z.literal('local-file'),
    path: z.string().min(1),
    absolutePath: z.string().min(1),
    external: z.boolean(),
  })
  .strict();
export type LocalFileResolution = z.infer<typeof LocalFileResolutionSchema>;

/** Resource URLs are opaque, renderer-lifetime capabilities issued by Electron. */
export type LocalFilePreviewResource = {
  readonly status: 'resource';
  readonly path: string;
  readonly external: boolean;
  readonly kind: 'text' | 'binary';
  readonly sizeBytes: number;
  readonly url: string;
};

export const LOCAL_TEXT_PAGE_BYTES = 64 * 1024;
export const LOCAL_TEXT_EDIT_BYTES = 512 * 1024;

/** This fixed endpoint serves only the bootstrap, never a file or the preview text. */
export const HTML_PREVIEW_SCHEME = 'lody-html-preview';
export const STATIC_HTML_PREVIEW_URL = `${HTML_PREVIEW_SCHEME}://static/index.html`;
export const STATIC_HTML_PREVIEW_PORT = 'LODY_STATIC_HTML_PREVIEW_PORT';
// Chromium needs allow-forms even to dispatch a page's local submit handlers.
// The document policy separately forbids every outgoing form submission.
export const DESKTOP_STATIC_HTML_SANDBOX = 'allow-scripts allow-forms';
export const STATIC_HTML_PREVIEW_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "worker-src 'none'",
  "child-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "manifest-src 'none'",
  "form-action 'none'",
  'base-uri https://html-file-preview.invalid',
].join('; ');
