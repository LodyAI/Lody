// Metadata belongs to one immutable display projection. Keep it out of wire
// formats and copies. Plain history values have no hints and use their fields.
export type DisplayItemHints = {
  readText?: () => unknown;
  proseLength?: () => number;
  blankThought?: boolean;
  toolBlocks?: () => readonly { type: unknown; path: unknown }[];
};
export const displayHints = new WeakMap<object, DisplayItemHints>();
export function displayItemHints(item: object) {
  return displayHints.get(item);
}
