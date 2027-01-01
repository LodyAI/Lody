import { describe, expect, it } from 'vitest';
import type { BotBoardDoc, BotId, BotTicketDoc } from '@lody/shared';
import {
  buildReverseBlockerIndex,
  filterBoardTicketsByFolder,
  resolveTicketBlockerSummaries,
} from '../src/components/bot/bot-kanban-section';

const BOT_ID = 'bot-1' as BotId;

const makeBoard = (overrides: Partial<BotBoardDoc> = {}): BotBoardDoc => ({
  v: 1,
  id: 'board-1',
  botId: BOT_ID,
  name: 'Sprint',
  statuses: [
    { id: 'todo', label: 'To do', category: 'unstarted' },
    { id: 'doing', label: 'In progress', category: 'started' },
    { id: 'done', label: 'Done', category: 'completed' },
  ],
  folders: [
    { id: 'api', label: 'API' },
    { id: 'ui', label: 'UI' },
  ],
  createdAt: 1000,
  updatedAt: 1000,
  ...overrides,
});

const makeTicket = (overrides: Partial<BotTicketDoc> & { id: string }): BotTicketDoc => ({
  v: 1,
  boardId: 'board-1',
  botId: BOT_ID,
  statusId: 'todo',
  title: overrides.id,
  description: '',
  statusUpdates: [],
  prerequisiteIds: [],
  dispatchState: 'idle',
  createdAt: 1000,
  updatedAt: 1000,
  ...overrides,
});

describe('bot-kanban-section helpers', () => {
  it('resolves unresolved blocker titles and falls back to ID for missing tickets', () => {
    const board = makeBoard();
    const tDone = makeTicket({ id: 't-done', statusId: 'done', title: 'Schema ready' });
    const tOpen = makeTicket({ id: 't-open', statusId: 'doing', title: 'Auth middleware' });
    const tOtherBoard = makeTicket({
      id: 't-other-board',
      boardId: 'board-2',
      statusId: 'done',
      title: 'Other board ticket',
    });
    const tBlocked = makeTicket({
      id: 't-blocked',
      title: 'Ship API',
      prerequisiteIds: ['t-done', 't-open', 't-missing', 't-other-board'],
    });
    const ticketsMap = {
      [tDone.id]: tDone,
      [tOpen.id]: tOpen,
      [tOtherBoard.id]: tOtherBoard,
      [tBlocked.id]: tBlocked,
    };

    expect(resolveTicketBlockerSummaries(board, tBlocked, ticketsMap)).toEqual([
      { id: 't-open', label: 'Auth middleware' },
      { id: 't-missing', label: 't-missing' },
      { id: 't-other-board', label: 'Other board ticket' },
    ]);
  });

  it('builds reverse blocker counts excluding completed tickets, other boards, duplicates, and self-refs', () => {
    const board = makeBoard();
    const tRoot = makeTicket({ id: 't-root', statusId: 'doing', title: 'Root task' });
    const tDependentA = makeTicket({
      id: 't-a',
      statusId: 'todo',
      title: 'Dependent A',
      prerequisiteIds: ['t-root', 't-root'],
      createdAt: 2000,
    });
    const tDependentB = makeTicket({
      id: 't-b',
      statusId: 'doing',
      title: 'Dependent B',
      prerequisiteIds: ['t-root'],
      createdAt: 1500,
    });
    const tCompleted = makeTicket({
      id: 't-done',
      statusId: 'done',
      title: 'Already shipped',
      prerequisiteIds: ['t-root'],
    });
    const tOtherBoard = makeTicket({
      id: 't-other',
      boardId: 'board-2',
      statusId: 'todo',
      title: 'Foreign board',
      prerequisiteIds: ['t-root'],
    });
    const tSelfRef = makeTicket({
      id: 't-self',
      statusId: 'todo',
      title: 'Self loop',
      prerequisiteIds: ['t-self'],
    });

    const reverse = buildReverseBlockerIndex(board, {
      [tRoot.id]: tRoot,
      [tDependentA.id]: tDependentA,
      [tDependentB.id]: tDependentB,
      [tCompleted.id]: tCompleted,
      [tOtherBoard.id]: tOtherBoard,
      [tSelfRef.id]: tSelfRef,
    });

    expect(reverse.get('t-root')?.map((ticket) => ticket.id)).toEqual(['t-b', 't-a']);
    expect(reverse.get('t-self')).toBeUndefined();
  });

  it('filters board tickets by folder when a folder is selected', () => {
    const tApi = makeTicket({ id: 't-1', folderId: 'api' });
    const tUi = makeTicket({ id: 't-2', folderId: 'ui' });
    const tNone = makeTicket({ id: 't-3' });
    const tickets = [tApi, tUi, tNone];

    expect(filterBoardTicketsByFolder(tickets, null).map((t) => t.id)).toEqual([
      't-1',
      't-2',
      't-3',
    ]);
    expect(filterBoardTicketsByFolder(tickets, 'api').map((t) => t.id)).toEqual(['t-1']);
    expect(filterBoardTicketsByFolder(tickets, 'ui').map((t) => t.id)).toEqual(['t-2']);
    expect(filterBoardTicketsByFolder(tickets, 'missing')).toEqual([]);
  });
});
