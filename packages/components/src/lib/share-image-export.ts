/**
 * Shared PNG capture for the product's share cards (session conversation,
 * workspace usage). One pipeline so both surfaces get the same font/image
 * readiness, the same Electron save/clipboard bridge, and the same failures.
 */
import { getImagePreviewExportBridge } from './image-preview-export';
import { isNativeAppShell } from './native-platform';

// Custom PNGs share the exporter's per-side limit. Bound the final bitmap
// to 16 MP as well so a narrow, long transcript cannot allocate a huge canvas.
export const MAX_SHARE_PNG_SIDE = 16_384;

export function maxSharePngWidth(width: number, height: number): number {
  if (!(width > 0 && height > 0)) return 0;
  const aspect = width / height;
  return Math.floor(
    Math.min(MAX_SHARE_PNG_SIDE, MAX_SHARE_PNG_SIDE * aspect, Math.sqrt(16_000_000 * aspect))
  );
}

function pinOrderedListValues(element: HTMLElement): () => void {
  const originals = new Map<HTMLLIElement, string | null>();
  for (const list of element.querySelectorAll('ol')) {
    const items = Array.from(list.children).filter(
      (child): child is HTMLLIElement => child.tagName === 'LI'
    );
    let value = list.reversed && !list.hasAttribute('start') ? items.length : list.start;
    for (const item of items) {
      const original = item.getAttribute('value');
      originals.set(item, original);
      const explicit = original === null ? NaN : Number.parseInt(original, 10);
      if (Number.isFinite(explicit)) value = explicit;
      item.value = value;
      value += list.reversed ? -1 : 1;
    }
  }
  return () => {
    for (const [item, value] of originals) {
      if (value === null) item.removeAttribute('value');
      else item.setAttribute('value', value);
    }
  };
}

// WebKit can paint positioned HTML inside an SVG foreignObject at the wrong
// scale when its viewBox is enlarged (WebKit bug 23113). Keep the SVG at 1:1
// and scale its HTML layout instead. Start from SnapDOM's processed SVG so its
// WebKit shadow compatibility handling is preserved.
async function sizeWebKitShareSvg(
  source: HTMLImageElement,
  width: number,
  height: number,
  vbW: number,
  vbH: number
): Promise<HTMLImageElement> {
  if (!source.src.startsWith('data:image/svg+xml')) throw new Error('SVG rendering failed');
  const comma = source.src.indexOf(',');
  if (comma < 0) throw new Error('SVG rendering failed');
  const document = new DOMParser().parseFromString(
    decodeURIComponent(source.src.slice(comma + 1)),
    'image/svg+xml'
  );
  const svg = document.documentElement;
  const foreignObject = Array.from(svg.children).find(
    (child) => child.localName === 'foreignObject'
  );
  const wrapper =
    foreignObject && Array.from(foreignObject.children).find((child) => child.localName === 'div');
  if (
    svg.localName !== 'svg' ||
    !foreignObject ||
    !wrapper ||
    !Number.isFinite(vbW) ||
    !Number.isFinite(vbH) ||
    vbW <= 0 ||
    vbH <= 0
  )
    throw new Error('SVG rendering failed');
  const scale = Math.min(width / vbW, height / vbH);
  for (const name of ['x', 'y', 'width', 'height']) {
    const attribute = foreignObject.getAttribute(name);
    if (attribute === null) throw new Error('SVG rendering failed');
    const value = Number(attribute);
    if (!Number.isFinite(value)) throw new Error('SVG rendering failed');
    foreignObject.setAttribute(name, String(value * scale));
  }
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  (wrapper as HTMLElement).style.setProperty('zoom', String(scale), 'important');
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(document))}`;
  await image.decode();
  return image;
}

async function captureShareImage(
  element: HTMLElement,
  assertCurrent: () => void,
  pngWidth?: number
): Promise<Blob> {
  assertCurrent();
  await document.fonts.ready;
  assertCurrent();
  await Promise.all(Array.from(element.querySelectorAll('img')).map((image) => image.decode()));
  const { snapdom } = await import('@zumer/snapdom');
  assertCurrent();
  // The preview can change while images and fonts load. Check the natural
  // card size again just before allocating an output bitmap.
  if (
    pngWidth !== undefined &&
    (!Number.isInteger(pngWidth) ||
      pngWidth < 1 ||
      pngWidth > maxSharePngWidth(element.offsetWidth, element.offsetHeight))
  ) {
    throw new RangeError('Invalid PNG width');
  }
  // SnapDOM 2.24 treats absent li[value] as zero when resolving list-item counters.
  const restoreLists = pinOrderedListValues(element);
  let blob: Blob;
  try {
    // Capture the natural-size card inside the scaled preview, without its scroll container.
    const options: import('@zumer/snapdom').SnapdomOptions = {
      type: 'png',
      ...(pngWidth === undefined
        ? { scale: 2 }
        : {
            width: pngWidth,
            height: Math.max(
              1,
              Math.floor((pngWidth * element.offsetHeight) / element.offsetWidth)
            ),
            scale: 1,
          }),
      dpr: 1,
      embedFonts: true,
      compress: false,
      plugins: [
        {
          name: 'lody-share-hide-scrollbars',
          beforeRender(context) {
            // Replace copied scrollbar rules only in the serialized image.
            context.scrollbarCSS =
              '*{scrollbar-width:none!important}*::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}';
          },
        },
      ],
    };
    const ua = navigator.userAgent;
    const webKit =
      /AppleWebKit/i.test(ua) &&
      (/iPhone|iPad|iPod/i.test(ua) ||
        (/Safari/i.test(ua) && !/Chrome|Chromium|Android/i.test(ua)));
    if (webKit) {
      // SnapDOM's WebKit shadow workaround rasterizes at natural size before
      // scaling. Resize its SVG first so the intermediate raster has real detail.
      const snapshot = await snapdom(element, options);
      const { vbW, vbH } = snapshot.meta;
      if (pngWidth !== undefined && pngWidth > maxSharePngWidth(vbW, vbH)) {
        throw new RangeError('Invalid PNG width');
      }
      const scale =
        pngWidth === undefined
          ? Math.min(2, MAX_SHARE_PNG_SIDE / vbW, MAX_SHARE_PNG_SIDE / vbH)
          : pngWidth / vbW;
      const width = pngWidth ?? Math.max(1, Math.floor(vbW * scale));
      const height = Math.max(1, Math.floor(vbH * scale));
      const processed = await snapshot.toSvg({ width, height });
      const image = await sizeWebKitShareSvg(processed, width, height, vbW, vbH);
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Image rendering failed');
      context.drawImage(image, 0, 0, width, height);
      blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (result) => (result ? resolve(result) : reject(new Error('PNG encoding failed'))),
          'image/png'
        );
      });
    } else {
      blob = await snapdom.toBlob(element, options);
    }
  } finally {
    restoreLists();
  }
  assertCurrent();
  if (blob.type !== 'image/png' || blob.size === 0) throw new Error('PNG encoding failed');
  return blob;
}

export async function copyPngBlob(
  getBlob: () => Promise<Blob>,
  assertCurrent: () => void = () => {},
  admitOutput?: () => Promise<void>
): Promise<void> {
  assertCurrent();
  const bridge = getImagePreviewExportBridge();
  if (bridge) {
    const blob = await getBlob();
    const pngBytes = await blob.arrayBuffer();
    await admitOutput?.();
    assertCurrent();
    const result = await bridge.copyToClipboard({ pngBytes });
    assertCurrent();
    if (!result.copied) throw new Error(result.error || 'Image copy failed');
    return;
  }

  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    throw new Error('Image clipboard is unavailable');
  }

  // WebKit revokes transient user activation after an await. Start the clipboard
  // write synchronously and let ClipboardItem await the PNG blob itself.
  const png = getBlob().then(async (blob) => {
    await admitOutput?.();
    assertCurrent();
    return blob;
  });
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  assertCurrent();
}

export async function copyShareImage(
  element: HTMLElement,
  assertCurrent: () => void = () => {},
  admitOutput?: () => Promise<void>,
  pngWidth?: number
): Promise<void> {
  return copyPngBlob(
    () => captureShareImage(element, assertCurrent, pngWidth),
    assertCurrent,
    admitOutput
  );
}

export async function exportPngBlob(
  blob: Blob,
  title: string | undefined,
  fallback: string,
  assertCurrent: () => void = () => {},
  admitOutput?: () => Promise<void>
): Promise<{ saved: boolean }> {
  const name =
    (title?.trim() || fallback)
      .replace(/[<>:"/\\|?*\p{Cc}]/gu, '-')
      .replace(/[. ]+$/g, '')
      .slice(0, 120) || fallback;
  const fileName = `${name}.png`;
  const bridge = getImagePreviewExportBridge();
  if (bridge) {
    const bytes = await blob.arrayBuffer();
    await admitOutput?.();
    assertCurrent();
    const result = await bridge.saveAs({ fileName, bytes });
    assertCurrent();
    if (!result.saved && !result.canceled) throw new Error(result.error || 'Image save failed');
    return { saved: result.saved === true };
  }

  if (isNativeAppShell()) {
    // WKWebView cannot save a blob download. Give the OS an actual PNG file so
    // its share sheet can offer image actions, including Save Image on iOS.
    const { shareFileBytesNatively } = await import('./session-file-native-save');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    await admitOutput?.();
    assertCurrent();
    const { shared } = await shareFileBytesNatively(fileName, bytes);
    assertCurrent();
    return { saved: shared };
  }

  await admitOutput?.();
  assertCurrent();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Let the browser consume the download before releasing its bytes.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return { saved: true };
}

/**
 * Saves the captured PNG. `title` is the user-facing name the card was built
 * from (a session title, a workspace name); `fallback` is the surface's own
 * stem, used when the title is empty or sanitizes away to nothing.
 *
 * Resolves `{ saved: false }` when the user dismissed the native save/share dialog.
 * That is not a failure — nothing went wrong and nothing is to be reported — but
 * it is not a save either, and a caller that treats the two alike will tidy the
 * surface away under someone who was only backing out of the file picker. A
 * browser download has no cancel signal to read: the browser owns the transfer
 * from the click onward, so that path always reports a save.
 * On native mobile, a save means completed OS handoff, not proof of an album write.
 */
export async function exportShareImage(
  element: HTMLElement,
  title: string | undefined,
  fallback: string,
  assertCurrent: () => void = () => {},
  admitOutput?: () => Promise<void>,
  pngWidth?: number
): Promise<{ saved: boolean }> {
  const blob = await captureShareImage(element, assertCurrent, pngWidth);
  return exportPngBlob(blob, title, fallback, assertCurrent, admitOutput);
}
