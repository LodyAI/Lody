import type { LexicalEditor } from 'lexical';
import type { LoroText } from 'loro-crdt';
import { insertTodayRich, readTodayText, type TodayPageUndo } from '@lody/shared';
import type { TextDeltaStep } from './text-diff';
import {
  $readTodayEditorRich,
  bindTodayTextPort,
  todayRichToComposer,
  type TodayTextPort,
  type TodayTextSplice,
} from './today-text-binding';

export {
  $readTodayEditorRich,
  bindTodayTextPort,
  todayRichToComposer,
  type TodayTextPort,
  type TodayTextSplice,
};

/** Adapts one node's `LoroText` and `TodayPageUndo` to the Loro-free `TodayTextPort` seam. */
export function createLoroTextPort(text: LoroText, undo: TodayPageUndo): TodayTextPort {
  return {
    read: () => readTodayText(text),
    applySplice: ({ start, deleteCount, insert }) => {
      undo.editText(text, (target) => {
        if (deleteCount > 0) target.delete(start, deleteCount);
        insertTodayRich(target, start, insert);
      });
    },
    subscribe: (listener) =>
      text.subscribe((batch) => {
        const deltas: TextDeltaStep[][] = [];
        for (const event of batch.events) {
          if (event.target === text.id && event.diff.type === 'text') {
            deltas.push(event.diff.diff as TextDeltaStep[]);
          }
        }
        listener(deltas);
      }),
    isDeleted: () => text.isDeleted(),
  };
}

/**
 * Two-way binding between one node's LoroText and the active Lexical editor,
 * delegated through the storage-agnostic `bindTodayTextPort`.
 */
export function bindLoroText(options: {
  editor: LexicalEditor;
  text: LoroText;
  undo: TodayPageUndo;
  isComposing: () => boolean;
}): { dispose(): void } {
  return bindTodayTextPort({
    editor: options.editor,
    port: createLoroTextPort(options.text, options.undo),
    isComposing: options.isComposing,
  });
}
