import type { SessionMeta } from '@lody/shared';
import { describe, expect, it } from 'vitest';
import { closePersistedSessionTab } from '../src/lib/session-tab-close';

async function closeTab(
  meta: Partial<SessionMeta> | undefined,
  options?: { canDelete?: boolean }
) {
  const state = { deleted: false, closed: false };
  const outcome = await closePersistedSessionTab(meta, {
    canDelete: options?.canDelete,
    deleteSession: async () => {
      state.deleted = true;
    },
    markClosed: async () => {
      state.closed = true;
    },
  });
  return { outcome, ...state };
}

const KEPT = { outcome: 'closed', deleted: false, closed: true };

describe('closePersistedSessionTab', () => {
  // Phones publish the first message without `lastMessageAt`; the daemon only
  // writes that field when the first turn ends.
  it.each<[string, Partial<SessionMeta>]>([
    ['a first message sent from a phone', { latestUserMsgId: 'turn-1' }],
    ['a first turn that is running', { processingUserMsgId: 'turn-1' }],
    ['a first turn that was handled', { lastHandledUserMsgId: 'turn-1' }],
    ['a queued message', { messageQueueUpdatedAt: 1_000 }],
    ['a recorded last message', { lastMessageAt: 1_000 }],
    [
      'a used side chat',
      { childSessionPlacement: 'side-panel', lastMessageAt: 1_000, title: 'Side chat' },
    ],
  ])('keeps a conversation with %s', async (_name, meta) => {
    expect(await closeTab(meta)).toEqual(KEPT);
  });

  it('keeps a conversation whose metadata is not available yet', async () => {
    expect(await closeTab(undefined)).toEqual(KEPT);
  });

  it('deletes a conversation nobody ever used when deletion is allowed', async () => {
    expect(await closeTab({ title: 'New conversation' })).toEqual({
      outcome: 'deleted',
      deleted: true,
      closed: false,
    });
  });

  it('closes an unused conversation without deleting when deletion is not allowed', async () => {
    expect(
      await closeTab(
        { childSessionPlacement: 'side-panel', title: 'Unused side chat' },
        { canDelete: false }
      )
    ).toEqual(KEPT);
  });
});
