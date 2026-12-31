import { useEffect, type MutableRefObject, type RefObject } from 'react';
import { useAtom } from 'jotai';
import type { SessionId } from '@lody/shared';
import { conversationSearchJumpTargetAtom } from '@/atoms';
import type { ConversationRange, ConversationView } from '@/lib/conversation-view';

const CONTEXT_RADIUS = 30;
const HIGHLIGHT_DURATION_MS = 2200;

export interface ConversationSearchJumpChatStream {
  scrollToIndex: (index: number, smooth?: boolean) => void;
  revealContent?: (content: Range | Element, options?: { smooth?: boolean }) => void;
}

export interface UseConversationSearchJumpOptions {
  readonly sessionId: SessionId;
  readonly conversationView: ConversationView | null | undefined;
  readonly chatStreamRef: RefObject<ConversationSearchJumpChatStream | null>;
  readonly messageAreaRef: RefObject<HTMLDivElement | null>;
  readonly suppressStickyAutoScrollRef: MutableRefObject<boolean>;
}

/**
 * Handles cross-session message navigation triggered from workspace conversation
 * search: locates the turn, loads ~30 messages before and after it, retries
 * virtualized scrolling until the hydrated row commits, briefly highlights the
 * target message, and clears the consumed jump target so revisiting the session
 * never replays an old jump.
 */
export function useConversationSearchJump({
  sessionId,
  conversationView,
  chatStreamRef,
  messageAreaRef,
  suppressStickyAutoScrollRef,
}: UseConversationSearchJumpOptions): void {
  const [jumpTarget, setJumpTarget] = useAtom(conversationSearchJumpTargetAtom);

  useEffect(() => {
    if (!jumpTarget || jumpTarget.sessionId !== sessionId || !conversationView) {
      return undefined;
    }

    const activeNonce = jumpTarget.nonce;
    let cancelled = false;
    let revealed = false;
    let directoryLease: ConversationRange | undefined;
    let rangeLease: ConversationRange | undefined;
    let revealTimer: ReturnType<typeof setTimeout> | undefined;
    let highlightTimer: ReturnType<typeof setTimeout> | undefined;
    let highlightedEl: HTMLElement | null = null;

    const clearConsumedTarget = () => {
      setJumpTarget((current) => (current?.nonce === activeNonce ? null : current));
    };

    const clearHighlight = () => {
      if (highlightedEl) {
        highlightedEl.removeAttribute('data-search-jump-highlighted');
        highlightedEl = null;
      }
    };

    const run = async () => {
      suppressStickyAutoScrollRef.current = true;
      await conversationView.ready;
      if (cancelled) return;

      let targetIndex = conversationView.indexOf(jumpTarget.messageId);
      if (targetIndex < 0 && conversationView.acquireDirectory) {
        directoryLease = conversationView.acquireDirectory(jumpTarget.messageId);
        await directoryLease.ready;
        if (cancelled) return;
        targetIndex = conversationView.indexOf(jumpTarget.messageId);
      }

      if (targetIndex < 0) {
        suppressStickyAutoScrollRef.current = false;
        clearConsumedTarget();
        return;
      }

      const from = Math.max(0, targetIndex - CONTEXT_RADIUS);
      const to = Math.min(conversationView.turnCount, targetIndex + CONTEXT_RADIUS + 1);
      rangeLease = conversationView.acquireRange(from, to);
      await rangeLease.ready;
      if (cancelled) return;

      chatStreamRef.current?.scrollToIndex(targetIndex, false);

      let attempts = 0;
      const maxAttempts = 24;
      const escapedId =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(jumpTarget.messageId)
          : jumpTarget.messageId.replace(/"/g, '\\"');

      const tryReveal = () => {
        if (cancelled) return;
        const root = messageAreaRef.current;
        const target = root?.querySelector(
          `[data-conversation-turn-id="${escapedId}"]`
        ) as HTMLElement | null;

        if (target) {
          revealed = true;
          // Route reveal through the scroll engine instead of raw `scrollIntoView`
          // so the engine remains the viewport's sole scrollTop writer and clears
          // the top inset / edge fades cleanly.
          chatStreamRef.current?.revealContent?.(target, { smooth: false });
          highlightedEl = target;
          target.setAttribute('data-search-jump-highlighted', 'true');
          if (typeof target.animate === 'function') {
            target.animate(
              [
                {
                  backgroundColor:
                    'color-mix(in oklab, transparent, var(--color-accent, #f59e0b) 24%)',
                },
                { backgroundColor: 'transparent' },
              ],
              { duration: HIGHLIGHT_DURATION_MS, easing: 'ease-out' }
            );
          }
          highlightTimer = setTimeout(() => {
            clearHighlight();
            clearConsumedTarget();
          }, HIGHLIGHT_DURATION_MS);
          suppressStickyAutoScrollRef.current = false;
          return;
        }

        if (attempts >= maxAttempts) {
          suppressStickyAutoScrollRef.current = false;
          clearConsumedTarget();
          return;
        }
        // Re-issue scrollToIndex after React / useConversationVersion commits the
        // newly hydrated rows so virtualRows includes the target index.
        const latestIndex = conversationView.indexOf(jumpTarget.messageId);
        if (latestIndex >= 0) {
          chatStreamRef.current?.scrollToIndex(latestIndex, false);
        }
        attempts += 1;
        revealTimer = setTimeout(() => {
          requestAnimationFrame(tryReveal);
        }, 50);
      };

      revealTimer = setTimeout(() => {
        requestAnimationFrame(tryReveal);
      }, 60);
    };

    void run().catch(() => {
      suppressStickyAutoScrollRef.current = false;
      clearConsumedTarget();
    });

    return () => {
      cancelled = true;
      if (revealTimer !== undefined) clearTimeout(revealTimer);
      if (highlightTimer !== undefined) clearTimeout(highlightTimer);
      clearHighlight();
      if (revealed) clearConsumedTarget();
      directoryLease?.release();
      rangeLease?.release();
      suppressStickyAutoScrollRef.current = false;
    };
  }, [
    chatStreamRef,
    conversationView,
    jumpTarget,
    messageAreaRef,
    sessionId,
    setJumpTarget,
    suppressStickyAutoScrollRef,
  ]);
}
