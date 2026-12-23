import { atom, useAtomValue } from 'jotai';
import { jotaiStore } from '../utils';

export const commandPaletteOpenAtom = atom(false);

let returnFocusElement: HTMLElement | null = null;

/** Reads the currently focused element when it is a concrete control (not body/documentElement). */
export function readFocusedReturnElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement;
  return active instanceof HTMLElement &&
    active !== document.body &&
    active !== document.documentElement
    ? active
    : null;
}

/** Element that owned focus right before the Command Palette opened. */
export function getCommandPaletteReturnFocus(): HTMLElement | null {
  return returnFocusElement;
}

export function clearCommandPaletteReturnFocus(): void {
  returnFocusElement = null;
}

export function useCommandPaletteState(): readonly [boolean, (open: boolean) => void] {
  const open = useAtomValue(commandPaletteOpenAtom, { store: jotaiStore });
  return [open, setCommandPaletteOpen];
}

/** Read/write outside React (e.g. inside a command's `run` handler). */
export function getCommandPaletteOpen(): boolean {
  return jotaiStore.get(commandPaletteOpenAtom);
}
export function setCommandPaletteOpen(open: boolean): void {
  if (open && !jotaiStore.get(commandPaletteOpenAtom)) {
    returnFocusElement = readFocusedReturnElement();
  }
  jotaiStore.set(commandPaletteOpenAtom, open);
}
