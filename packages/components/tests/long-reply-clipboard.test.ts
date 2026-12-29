import { LoroDoc, type LoroMap, type LoroList, type LoroText } from 'loro-crdt';
import { createLoroSessionData } from '@lody/shared/session-data';
import { createHistoryWriter } from '@lody/shared/history-writer';
import type { SessionId, MessageContent } from '@lody/shared';
import {
  collectReplyText,
  getTextContentFromMessageItems,
} from '../src/components/ai-gui/message-copy';

import { it, expect, vi } from 'vitest';
import { writePreparedTextToClipboard } from '../src/lib/clipboard';

it('starts a long reply copy within the user gesture and delivers all prose after loading', async () => {
  let resume!: (text: string) => void;
  const text = new Promise<string>((resolve) => {
    resume = resolve;
  });
  let written: Promise<Blob> | undefined;
  class Item {
    constructor(readonly data: Record<string, Promise<Blob>>) {}
  }
  const owner = {
    ClipboardItem: Item,
    navigator: {
      clipboard: {
        write: async ([item]: Item[]) => {
          written = item!.data['text/plain'];
          await written;
        },
      },
    },
  } as unknown as Window;
  const copy = writePreparedTextToClipboard(
    () => text,
    () => {
      throw new Error('unexpected synchronous read');
    },
    owner
  );
  expect(written).toBeDefined();
  resume('progress\n\nanswer');
  expect(await copy).toBe(true);
  expect(await (await written!).text()).toBe('progress\n\nanswer');
});

it.each([
  'dispose',
  'edit',
  'delete',
  'stream next turn',
  'pending edit',
  'pending stream next turn',
])(
  'copies a complete reply only if its own source remains intact across slices (%s)',
  async (change) => {
    const doc = new LoroDoc(),
      writer = createHistoryWriter(doc);
    const items = Array.from({ length: 260 }, (_, i) => ({
      type: 'text' as const,
      text: 'para-' + i,
    }));
    writer.append({ id: 'a', role: 'assistant', items, finished: true, timestamp: 'synthetic' });
    writer.append({
      id: 'b',
      role: 'assistant',
      items: [{ type: 'text', text: 'next' }],
      finished: false,
      timestamp: 'synthetic',
    });
    doc.commit();
    const data = createLoroSessionData({ doc, sessionId: 'probe' as SessionId, writer });
    const result = await data.history.readTurnForDisplay('a');
    if (result.state !== 'ready') throw Error('missing reply');
    const projected = result.turn.items as MessageContent[];
    let tick = 0,
      interrupted = false;
    const writeText = vi.fn();
    const owner = {
      __LODY_CLIPBOARD__: { writeText, readText: async () => null },
    } as unknown as Window;
    vi.stubGlobal('scheduler', {
      yield: async () => {
        if (interrupted) return;
        interrupted = true;
        if (change === 'dispose') data.dispose();
        else {
          const history = doc.getList('history');
          if (change === 'delete') {
            history.delete(0, 1);
            doc.commit();
            return;
          }
          const stored = (history.get(change.endsWith('stream next turn') ? 1 : 0) as LoroMap).get(
            'items'
          ) as LoroList;
          ((stored.get(0) as LoroMap).get('text') as LoroText).update('changed');
          if (!change.startsWith('pending')) doc.commit();
        }
      },
    });
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => tick++);
    try {
      expect(
        await writePreparedTextToClipboard(
          () => collectReplyText(projected),
          () => getTextContentFromMessageItems(projected),
          owner
        )
      ).toBe(change.endsWith('stream next turn'));
      expect(interrupted).toBe(true);
      if (change.startsWith('pending')) expect(doc.getPendingTxnLength()).toBeGreaterThan(0);
      if (change.endsWith('stream next turn')) {
        expect(writeText).toHaveBeenCalledExactlyOnceWith(
          items.map((item) => item.text).join('\n\n')
        );
      } else expect(writeText).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
      if (change !== 'dispose' || !interrupted) data.dispose();
      doc.commit();
      doc.free();
    }
  }
);
