// Metadata belongs to one display projection with stable headers and live deferred bodies. Keep it out of wire
// formats and copies. Plain history values have no hints and use their fields.
export type DisplayItemHints = {
  /** Copy reads directly from the document, bypassing the display cache. */
  readForCopy?: () => string;
  watchCopy?: () => { validate(): void; dispose(): void };
  readText?: () => unknown;
  proseLength?: () => number;
  blankThought?: boolean;
  toolBlocks?: () => readonly { type: unknown; path: unknown }[];
};
export const displayHints = new WeakMap<object, DisplayItemHints>();
export function displayItemHints(item: object) {
  return displayHints.get(item);
}

// Only reader-owned arrays carry this proof of an unchanged prefix. A
// consumer may miss intermediate snapshots, so it must match the exact array.
type DisplayRevision = {
  readonly previous?: WeakRef<readonly unknown[]>;
  readonly unchanged: number;
  /** Exact dirty positions in a warm projection, including appended items. */
  readonly changed?: readonly number[];
};
export const displayRevisions = new WeakMap<readonly unknown[], DisplayRevision>();
export function displayRevision(items: readonly unknown[]) {
  return displayRevisions.get(items);
}
