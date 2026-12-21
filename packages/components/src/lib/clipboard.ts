/**
 * Native clipboard installed by WebView app shells as `window.__LODY_CLIPBOARD__`.
 *
 * Android System WebView never grants `navigator.clipboard.readText()` and grants
 * `writeText()` only while the click's transient user activation is still live,
 * which an awaited fetch or export easily outlives. The shell therefore routes
 * plain-text clipboard access through the platform clipboard instead.
 */
export type LodyClipboardBridge = {
  writeText: (text: string) => Promise<void>;
  /** Resolves `null` when the clipboard holds no text. */
  readText: () => Promise<string | null>;
};

const nativeClipboard = (
  ownerWindow: Window = globalThis.window
): LodyClipboardBridge | undefined =>
  (ownerWindow as Window & { __LODY_CLIPBOARD__?: LodyClipboardBridge })?.__LODY_CLIPBOARD__;

const copyWithSelection = (text: string, ownerDocument: Document): boolean => {
  const textarea = ownerDocument.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  ownerDocument.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  try {
    return ownerDocument.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
};

/**
 * Copy `text` to the clipboard, rejecting when every route fails. Use it in
 * place of `navigator.clipboard.writeText`. Pass the popup window for detached
 * panels so both web copy paths run in the focused document.
 *
 * Order: the native shell clipboard, then the async Clipboard API, then a
 * hidden-`<textarea>` + `document.execCommand('copy')` selection copy for
 * insecure contexts and browsers that reject `navigator.clipboard`.
 */
export const copyTextToClipboard = async (text: string, ownerWindow?: Window): Promise<void> => {
  const native = nativeClipboard(ownerWindow);
  if (native) {
    await native.writeText(text);
    return;
  }

  const { navigator, document } = ownerWindow ?? globalThis;
  if (navigator?.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to the selection-based copy path below.
    }
  }

  if (!document || !copyWithSelection(text, document)) {
    throw new Error('Clipboard write failed');
  }
};

/**
 * Copy `text` to the clipboard, returning whether it succeeded. Safe to call
 * in non-DOM environments — returns `false` instead of throwing.
 */
export const writeTextToClipboard = async (
  text: string,
  ownerWindow?: Window
): Promise<boolean> => {
  try {
    await copyTextToClipboard(text, ownerWindow);
    return true;
  } catch {
    return false;
  }
};

/**
 * Start a browser write in the click handler even when collecting a long
 * reply takes several frames. Hosts without promised clipboard data need the
 * synchronous path so they do not lose user activation.
 */
export async function writePreparedTextToClipboard(
  prepare: () => Promise<string>,
  immediate: () => string,
  ownerWindow?: Window
): Promise<boolean> {
  const scope = ownerWindow ?? globalThis.window;
  const ctor = (scope as Window & { ClipboardItem?: typeof ClipboardItem })?.ClipboardItem;
  try {
    if (nativeClipboard(ownerWindow)) return writeTextToClipboard(await prepare(), ownerWindow);
    if (!ctor || !scope?.navigator?.clipboard?.write)
      return writeTextToClipboard(immediate(), ownerWindow);
    const text = prepare();
    const blob = text.then((value) => new Blob([value], { type: 'text/plain' }));
    // Some browsers reject before consuming the promise.
    void blob.catch(() => undefined);
    try {
      await scope.navigator.clipboard.write([new ctor({ 'text/plain': blob })]);
      return true;
    } catch {
      return writeTextToClipboard(await text, ownerWindow);
    }
  } catch {
    return false;
  }
}

/** Read plain text from the clipboard; `null` when empty or access is denied. */
export const readTextFromClipboard = async (ownerWindow?: Window): Promise<string | null> => {
  try {
    const native = nativeClipboard(ownerWindow);
    if (native) {
      return await native.readText();
    }
    return (await (ownerWindow ?? globalThis).navigator.clipboard?.readText?.()) ?? null;
  } catch {
    return null;
  }
};

/**
 * Copy text with an HTML form beside it (a link that pastes as its label in
 * rich editors), returning whether it succeeded. Inside a user gesture a
 * `copy` event carries both forms; otherwise the async Clipboard API does, and
 * a shell bridge or older browser gets the plain text only.
 */
export const writeRichTextToClipboard = async (
  data: { plain: string; html: string },
  ownerWindow?: Window
): Promise<boolean> => {
  const scope = ownerWindow ?? globalThis.window;
  if (!nativeClipboard(ownerWindow) && scope?.document) {
    const { document } = scope;
    let written = false;
    const onCopy = (event: ClipboardEvent) => {
      if (!event.clipboardData) return;
      event.clipboardData.setData('text/plain', data.plain);
      event.clipboardData.setData('text/html', data.html);
      event.preventDefault();
      // The focused editor's own copy handler must not replace this payload.
      event.stopImmediatePropagation();
      written = true;
    };
    document.addEventListener('copy', onCopy, true);
    try {
      document.execCommand('copy');
    } catch {
      written = false;
    } finally {
      document.removeEventListener('copy', onCopy, true);
    }
    if (written) return true;
    const ClipboardItemCtor = (scope as Window & { ClipboardItem?: typeof ClipboardItem })
      .ClipboardItem;
    if (ClipboardItemCtor && scope.navigator?.clipboard?.write) {
      try {
        await scope.navigator.clipboard.write([
          new ClipboardItemCtor({
            'text/plain': new Blob([data.plain], { type: 'text/plain' }),
            'text/html': new Blob([data.html], { type: 'text/html' }),
          }),
        ]);
        return true;
      } catch {
        // Fall back to the plain text below.
      }
    }
  }
  return writeTextToClipboard(data.plain, ownerWindow);
};
