/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationView } from '@/lib/conversation-view';
import { useMcpAppRetention } from '../src/components/ai-gui/mcp-app/use-mcp-app-retention';

/** A view whose turns are `turn-0`, `turn-1`, …; `leased` is what it must keep hydrated now. */
const createView = () => {
  const leased: string[] = [];
  const rejections = new Map<string, (error: Error) => void>();
  const view = {
    indexOf: (id: string) => Number(id.split('-')[1]),
    acquireRange: (from: number) => {
      const id = `turn-${from}`;
      leased.push(id);
      return {
        ready: new Promise<void>((_resolve, reject) => rejections.set(id, reject)),
        release: () => leased.splice(leased.indexOf(id), 1),
      };
    },
  } as unknown as ConversationView;
  return { view, leased, fail: (id: string) => rejections.get(id)!(new Error('unreadable')) };
};

const rowsFor = (count: number) => Array.from({ length: count }, (_, i) => ({ key: `row-${i}` }));

describe('useMcpAppRetention', () => {
  let root: ReturnType<typeof createRoot>;
  let current: ReturnType<typeof useMcpAppRetention>;

  function Probe({ view, rows }: { view: ConversationView; rows: Array<{ key: string }> }) {
    current = useMcpAppRetention(view, rows, 1);
    return null;
  }
  const render = (view: ConversationView, rows = rowsFor(8)) =>
    act(async () => root.render(<Probe view={view} rows={rows} />));
  const see = (index: number) =>
    act(async () => current.report({ rowKey: `row-${index}`, turnId: `turn-${index}` }));

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(document.createElement('div'));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it('keeps the three rows last seen mounted and their turns leased', async () => {
    const { view, leased } = createView();
    await render(view);
    expect(current.keepMounted).toEqual([]);

    for (const index of [0, 2, 4]) await see(index);
    expect(current.keepMounted).toEqual([1, 3, 5]);
    expect(leased.toSorted()).toEqual(['turn-0', 'turn-2', 'turn-4']);

    await see(0);
    await see(6);
    expect(current.keepMounted).toEqual([1, 5, 7]);
    expect([...current.turnIds].toSorted()).toEqual(['turn-0', 'turn-4', 'turn-6']);
    expect(leased.toSorted()).toEqual(['turn-0', 'turn-4', 'turn-6']);
  });

  it('follows its rows when earlier history is inserted above them', async () => {
    const { view } = createView();
    await render(view);
    await see(2);
    await render(view, [{ key: 'older-1' }, { key: 'older-2' }, ...rowsFor(8)]);
    expect(current.keepMounted).toEqual([5]);
  });

  it('releases every lease once when a load fails, the conversation changes, or it unmounts', async () => {
    const first = createView();
    await render(first.view);
    await see(1);
    await see(2);
    await act(async () => first.fail('turn-1'));
    expect(first.leased).toEqual(['turn-2']);

    const second = createView();
    await render(second.view);
    expect(first.leased).toEqual([]);
    expect(current.keepMounted).toEqual([]);

    await see(3);
    expect(second.leased).toEqual(['turn-3']);
    await act(async () => root.unmount());
    expect(second.leased).toEqual([]);
    root = createRoot(document.createElement('div'));
  });
});
