import { atom } from 'jotai';
import type { SessionId } from '@lody/shared';

export interface ConversationSearchJumpTarget {
  readonly sessionId: SessionId;
  readonly messageId: string;
  readonly query: string;
  readonly nonce: number;
}

/**
 * Target message requested by workspace-wide conversation search.
 * SessionChatInterface loads ~30 messages before and after this turn,
 * scrolls to it, and briefly highlights it.
 */
export const conversationSearchJumpTargetAtom = atom<ConversationSearchJumpTarget | null>(null);
