import { it, expect } from 'vitest';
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
