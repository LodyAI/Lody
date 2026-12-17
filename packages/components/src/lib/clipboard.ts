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
