import { isEditableFormControl } from '../dom/realm';
import { focus } from '../tokens/scales.stylex';

export type FocusModality = 'keyboard' | 'pointer';

/** Keys that move focus or a selection. Escape, Enter and Space act; they do not navigate. */
const NAVIGATION_KEYS = new Set([
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

const RING_WIDTH_VAR = /var\((--[^),\s]+)/.exec(focus.ringWidth)?.[1] ?? '';

function applyFocusRingWidth(root: HTMLElement, modality: FocusModality): void {
  if (!RING_WIDTH_VAR) return;
  if (modality === 'pointer') root.style.setProperty(RING_WIDTH_VAR, '0px');
  else root.style.removeProperty(RING_WIDTH_VAR);
}

/**
 * Re-applies the document's active focus-modality CSS variable after a host
 * replaces `documentElement.style.cssText` (for example, popup theme sync).
 */
export function reapplyFocusModality(doc: Document = document): void {
  const root = doc.documentElement;
  const modality = root.dataset.focusModality;
  if (modality === 'pointer' || modality === 'keyboard') {
    applyFocusRingWidth(root, modality);
  }
}

/**
 * Draw focus rings only for a person navigating with the keyboard.
 *
 * `:focus-visible` is the browser's guess, and it guesses from the last input
 * of any kind: press Escape to close a dialog you opened with the mouse, and
 * the control it hands focus back to lights up as if you had tabbed to it. This
 * tracks the modality from what navigates — Tab and arrow keys outside a text
 * field make it `keyboard`, a pointer press makes it `pointer` — and while it
 * is `pointer`, `focus.ringWidth` is zero on the document, so every ring that
 * reads it disappears and nothing else about the control changes.
 *
 * The modality is also published as `data-focus-modality` on `<html>`, for
 * styles this package does not own. Returns a function that uninstalls it.
 */
export function installFocusModality(doc: Document = document): () => void {
  const root = doc.documentElement;
  let current: FocusModality | null = null;

  const set = (next: FocusModality) => {
    if (next === current) return;
    current = next;
    root.dataset.focusModality = next;
    applyFocusRingWidth(root, next);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (!NAVIGATION_KEYS.has(event.key)) return;
    if (event.key !== 'Tab' && isEditableFormControl(event.target)) return;
    set('keyboard');
  };
  const onPointerDown = () => set('pointer');

  set('pointer');
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('pointerdown', onPointerDown, true);
  return () => {
    doc.removeEventListener('keydown', onKeyDown, true);
    doc.removeEventListener('pointerdown', onPointerDown, true);
    delete root.dataset.focusModality;
    if (RING_WIDTH_VAR) root.style.removeProperty(RING_WIDTH_VAR);
  };
}
