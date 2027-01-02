import type { SessionId } from '@lody/shared';
import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import {
  BOT_TASK_BOARD_PANEL_TAB_ID,
  botSidePanelKey,
  botSidePanelsAtom,
  closeBotPanelTab,
  getPanelSessionTabId,
  openBotPanelSession,
  openBotPanelThread,
  resolveBotSidePanelState,
  updateBotSidePanelAtom,
  type BotSidePanelState,
} from '../src/components/bot/bot-side-panel-state';

const id = (value: string) => value as SessionId;

function createPanels() {
  const store = createStore();
  const read = (botId: string, conversationId = `${botId}-chat`) =>
    resolveBotSidePanelState(
      store.get(botSidePanelsAtom).get(botSidePanelKey('w', botId)),
      conversationId
    );
  const update = (
    botId: string,
    change: (state: BotSidePanelState) => BotSidePanelState,
    conversationId = `${botId}-chat`
  ) =>
    store.set(updateBotSidePanelAtom, {
      key: botSidePanelKey('w', botId),
      conversationId,
      update: change,
    });
  return { read, update, store };
}

describe('Bot side panel', () => {
  it('starts collapsed by default and opens on demand when a session or thread is opened', () => {
    const { read, update } = createPanels();
    expect(read('fresh')).toMatchObject({ open: false, sessionIds: [], threads: [] });
    update('fresh', (state) => openBotPanelSession(state, id('one')));
    expect(read('fresh')).toMatchObject({
      open: true,
      sessionIds: ['one'],
      activeTabId: getPanelSessionTabId(id('one')),
    });
  });

  it('focuses the tab a conversation already has instead of opening a second one', () => {
    const { read, update } = createPanels();
    update('a', (state) => openBotPanelSession(state, id('one')));
    update('a', (state) => openBotPanelSession(state, id('two')));
    update('a', (state) => ({ ...state, open: false }));
    update('a', (state) => openBotPanelSession(state, id('one')));
    expect(read('a')).toMatchObject({
      sessionIds: ['one', 'two'],
      activeTabId: getPanelSessionTabId(id('one')),
      open: true,
    });
  });

  it('keeps each Bot its own tabs, focus and visibility', () => {
    const { read, update } = createPanels();
    update('a', (state) => openBotPanelSession(state, id('one')));
    update('b', (state) => ({ ...state, open: false }));
    expect(read('b')).toMatchObject({ sessionIds: [], open: false });
    expect(read('a')).toMatchObject({
      sessionIds: ['one'],
      activeTabId: getPanelSessionTabId(id('one')),
      open: true,
    });
  });

  it('drops threads but keeps opened conversations when the Bot starts a new chat', () => {
    const { read, update } = createPanels();
    update('a', (state) => openBotPanelSession(state, id('one')));
    update('a', (state) => openBotPanelThread(state, 'message', 'hint'));
    expect(read('a', 'next-chat')).toMatchObject({
      threads: [],
      sessionIds: ['one'],
      activeTabId: BOT_TASK_BOARD_PANEL_TAB_ID,
    });
    // While metadata loads the conversation is unknown; nothing is dropped.
    expect(read('a', '').threads).toHaveLength(1);
  });

  it('moves focus to the neighbour when the focused tab closes, then to the tasks', () => {
    const { read, update } = createPanels();
    for (const session of ['one', 'two', 'three']) {
      update('a', (state) => openBotPanelSession(state, id(session)));
    }
    update('a', (state) => openBotPanelSession(state, id('two')));
    const close = (session: string) =>
      update('a', (state) => closeBotPanelTab(state, getPanelSessionTabId(id(session))));
    close('two');
    expect(read('a').activeTabId).toBe(getPanelSessionTabId(id('three')));
    close('one');
    expect(read('a').activeTabId).toBe(getPanelSessionTabId(id('three')));
    close('three');
    expect(read('a').activeTabId).toBe(BOT_TASK_BOARD_PANEL_TAB_ID);
  });

  it('forgets the least recently used Bot past its bound', () => {
    const { read, update, store } = createPanels();
    for (let index = 0; index < 101; index += 1) {
      update(`bot-${index}`, (state) => openBotPanelSession(state, id('one')));
      update('bot-0', (state) => openBotPanelSession(state, id(`s-${index}`)));
    }
    expect(store.get(botSidePanelsAtom).size).toBe(100);
    expect(read('bot-1').sessionIds).toEqual([]);
    expect(read('bot-0').sessionIds.length).toBeGreaterThan(1);
  });
});
