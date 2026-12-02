import * as stylex from '@stylexjs/stylex';
import type {
  CoordinatorActionSpec,
  SessionHistory,
  SessionHistoryParsed,
  SessionId,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CornerDownRight,
  Hand,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import coordinatorIdleAvatarUrl from '../../assets/coordinator-avatar/idle.png';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import {
  buildSupersededCoordinatorCardKeys,
  collectPendingCoordinatorDecisions,
  streamItemsFromCoordinatorHistory,
  type PendingCoordinatorDecisionItem,
} from './coordinator-action-engine';
import { CoordinatorDecisionOptionsList } from './coordinator-action-bar';
import { useCoordinatorConversation } from './coordinator-conversation';
import { formatTaskNumber } from './project-board';

/** How long a newly arrived decision stays expanded in the capsule before it settles. */
export const NEEDS_YOU_PEEK_MS = 6000;

const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';
const SPRING = 'cubic-bezier(0.34, 1.56, 0.64, 1)';
const INK_HOVER = `color-mix(in oklab, ${colors.label}, ${colors.background} 10%)`;
const INK_MUTED = `color-mix(in oklab, ${colors.background} 62%, ${colors.label})`;

const islandPop = stylex.keyframes({
  '0%': { opacity: 0, transform: 'translateY(-8px) scale(0.7, 0.8)' },
  '60%': { opacity: 1, transform: 'translateY(0) scale(1.03, 1.03)' },
  '100%': { opacity: 1, transform: 'translateY(0) scale(1, 1)' },
});

const islandRise = stylex.keyframes({
  '0%': { opacity: 0, transform: 'translateY(-6px) scale(0.96)' },
  '100%': { opacity: 1, transform: 'translateY(0) scale(1)' },
});

const dotPulse = stylex.keyframes({
  '0%': { boxShadow: `0 0 0 0 color-mix(in oklab, transparent, ${colors.warning} 70%)` },
  '70%': { boxShadow: `0 0 0 6px color-mix(in oklab, transparent, ${colors.warning} 0%)` },
  '100%': { boxShadow: `0 0 0 0 color-mix(in oklab, transparent, ${colors.warning} 0%)` },
});

const styles = stylex.create({
  anchorOverlay: {
    position: 'absolute',
    top: space[2],
    left: 0,
    right: 0,
    zIndex: 25,
    display: 'flex',
    justifyContent: 'center',
    paddingInline: space[3],
    pointerEvents: 'none',
  },

  capsule: {
    pointerEvents: 'auto',
    boxSizing: 'border-box',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    maxWidth: '100%',
    minWidth: 0,
    height: 32,
    paddingInlineStart: 10,
    paddingInlineEnd: 12,
    borderWidth: 0,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: { default: colors.label, ':hover': INK_HOVER },
    boxShadow: shadow.medium,
    color: colors.background,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    cursor: 'pointer',
    transformOrigin: 'top center',
    animationName: { default: islandRise, [REDUCED_MOTION]: 'none' },
    animationDuration: duration.regular,
    animationTimingFunction: ease.standard,
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
  },
  capsuleDot: {
    width: 8,
    height: 8,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.warning,
    animationName: { default: dotPulse, [REDUCED_MOTION]: 'none' },
    animationDuration: '2s',
    animationIterationCount: 'infinite',
  },
  capsuleCount: {
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  capsuleChevron: {
    flexShrink: 0,
    color: INK_MUTED,
  },

  peek: {
    pointerEvents: 'auto',
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    width: 'min(480px, 100%)',
    minWidth: 0,
    paddingBlock: 8,
    paddingInlineStart: 8,
    paddingInlineEnd: 14,
    borderWidth: 0,
    borderRadius: 24,
    cornerShape: corner.round,
    backgroundColor: { default: colors.label, ':hover': INK_HOVER },
    boxShadow: shadow.large,
    color: colors.background,
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    transformOrigin: 'top center',
    animationName: { default: islandPop, [REDUCED_MOTION]: 'none' },
    animationDuration: '460ms',
    animationTimingFunction: SPRING,
  },
  peekAvatar: {
    width: 32,
    height: 32,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: `color-mix(in oklab, ${colors.background} 92%, transparent)`,
    objectFit: 'contain',
  },
  avatarCover: {
    borderRadius: radius.full,
    objectFit: 'cover',
  },
  peekBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    flex: 1,
    minWidth: 0,
  },
  peekEyebrow: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    color: colors.warning,
  },
  peekTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
  },
  peekAction: {
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    height: 26,
    paddingInline: 12,
    borderRadius: radius.full,
    backgroundColor: `color-mix(in oklab, ${colors.background} 18%, transparent)`,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
  },

  panel: {
    pointerEvents: 'auto',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    width: 'min(560px, 100%)',
    maxHeight: 'min(70vh, 640px)',
    overflowY: 'auto',
    minWidth: 0,
    padding: space[3],
    borderRadius: 22,
    cornerShape: corner.shape,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.large,
    color: colors.label,
    transformOrigin: 'top center',
    animationName: { default: islandPop, [REDUCED_MOTION]: 'none' },
    animationDuration: '380ms',
    animationTimingFunction: SPRING,
  },
  topBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  titleGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  panelAvatar: {
    width: 28,
    height: 28,
    flexShrink: 0,
    objectFit: 'contain',
  },
  titleText: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
  },
  eyebrow: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    color: colors.warning,
    fontVariantNumeric: 'tabular-nums',
  },
  taskLine: {
    display: 'flex',
    alignItems: 'baseline',
    gap: 6,
    minWidth: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: { default: colors.label, ':hover': colors.accent },
    textAlign: 'start',
    cursor: 'pointer',
  },
  taskLineStatic: {
    cursor: 'default',
    color: colors.label,
  },
  taskNum: {
    flexShrink: 0,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  taskTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  topRight: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  bubbleQuoteBox: {
    boxSizing: 'border-box',
    maxHeight: 168,
    overflowY: 'auto',
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.large,
    borderStartStartRadius: radius.mini,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    minWidth: 0,
  },
  composerRow: {
    display: 'flex',
    alignItems: 'flex-end',
    gap: space[1.5],
    minWidth: 0,
    padding: 4,
    paddingInlineStart: space[3],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: {
      default: shadow.inset,
      ':focus-within': `${shadow.inset}, 0 0 0 2px ${colors.accent}`,
    },
    transitionProperty: 'box-shadow',
    transitionDuration: duration.fast,
  },
  composerField: {
    boxSizing: 'border-box',
    flex: 1,
    minWidth: 0,
    minHeight: 28,
    maxHeight: 96,
    resize: 'none',
    paddingBlock: 5,
    paddingInline: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontFamily: 'inherit',
    outline: 'none',
    '::placeholder': {
      color: colors.tertiaryLabel,
    },
  },
  spinner: {
    width: 14,
    height: 14,
  },
  waitingSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minWidth: 0,
  },
  waitingHeading: {
    paddingInline: 4,
    paddingBottom: 2,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
  },
  waitingRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    height: 34,
    paddingInline: space[2],
    borderWidth: 0,
    borderRadius: radius.medium,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    textAlign: 'start',
    cursor: 'pointer',
  },
  waitingIcon: {
    flexShrink: 0,
    color: colors.accent,
  },
  waitingChevron: {
    flexShrink: 0,
    marginInlineStart: 'auto',
    color: colors.tertiaryLabel,
  },
});

/** A child conversation blocked on the person's approval, outside any coordinator decision. */
export type CoordinatorWaitingChild = {
  readonly key: string;
  readonly sessionId: string;
  readonly taskNumber: number | null;
  readonly title: string;
};

export type CoordinatorNeedsYouPeek =
  | { readonly kind: 'decision'; readonly item: PendingCoordinatorDecisionItem }
  | { readonly kind: 'waiting'; readonly child: CoordinatorWaitingChild };

export type CoordinatorNeedsYouController = {
  readonly isOpen: boolean;
  readonly pendingItems: readonly PendingCoordinatorDecisionItem[];
  readonly waitingChildren: readonly CoordinatorWaitingChild[];
  /** Decisions plus waiting children: everything the island says needs you. */
  readonly totalCount: number;
  readonly activeIndex: number;
  readonly activeItem: PendingCoordinatorDecisionItem | null;
  /** What just arrived and is announced in the expanded capsule. */
  readonly peek: CoordinatorNeedsYouPeek | null;
  readonly toggle: () => void;
  readonly open: (key?: string) => void;
  readonly close: () => void;
  readonly dismissPeek: () => void;
  readonly goPrev: () => void;
  readonly goNext: () => void;
};

export function useCoordinatorNeedsYouController(options: {
  enabled: boolean;
  sessionId: SessionId;
  history: readonly (SessionHistory | SessionHistoryParsed)[];
  hasPendingLocalUserMessage?: boolean;
}): CoordinatorNeedsYouController {
  const { enabled, sessionId, history, hasPendingLocalUserMessage = false } = options;
  const { t } = useTranslation();
  const coordinator = useCoordinatorConversation();
  const [isOpen, setIsOpen] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [peekKey, setPeekKey] = useState<string | null>(null);
  const prevCountRef = useRef(0);
  const seenKeysRef = useRef<Set<string> | null>(null);

  const pendingItems = useMemo<PendingCoordinatorDecisionItem[]>(() => {
    if (!enabled || !coordinator) return [];
    const streamItems = streamItemsFromCoordinatorHistory(sessionId, history);
    const superseded = buildSupersededCoordinatorCardKeys({
      items: streamItems,
      tasksById: coordinator.tasks,
      hasPendingLocalUserMessage,
    });
    return collectPendingCoordinatorDecisions({
      items: streamItems,
      supersededCardKeys: superseded,
      tasksById: coordinator.tasks,
      supportedCommands: coordinator.supportedActionCommands,
      activeThreadRootId: coordinator.activeThreadRootId,
      translate: (key, fallback, opts) =>
        String(t(key as never, { defaultValue: fallback, ...opts } as never)),
    });
  }, [coordinator, enabled, hasPendingLocalUserMessage, history, sessionId, t]);

  const waitingChildren = useMemo<CoordinatorWaitingChild[]>(() => {
    if (!enabled || !coordinator) return [];
    const out: CoordinatorWaitingChild[] = [];
    const seen = new Set<string>();
    for (const row of coordinator.tasks.values()) {
      for (const member of row.members) {
        if (!member.isWaitingPermission || seen.has(member.session.id)) continue;
        seen.add(member.session.id);
        out.push({
          key: `wait:${member.session.id}`,
          sessionId: member.session.id,
          taskNumber: row.taskNumber,
          title:
            row.workItemTitle?.trim() ||
            member.session.title?.trim() ||
            t('sessions.untitled', 'Untitled session'),
        });
      }
    }
    return out;
  }, [coordinator, enabled, t]);
  const totalCount = pendingItems.length + waitingChildren.length;

  useEffect(() => {
    setIsOpen(false);
    setActiveKey(null);
    setPeekKey(null);
    prevCountRef.current = 0;
    seenKeysRef.current = null;
  }, [sessionId]);

  useEffect(() => {
    if (prevCountRef.current > 0 && totalCount === 0 && isOpen) {
      setIsOpen(false);
    }
    prevCountRef.current = totalCount;
  }, [isOpen, totalCount]);

  // Announce only decisions that arrive while the conversation is open: the
  // first computed set is what was already waiting, so it stays in the capsule.
  useEffect(() => {
    if (!enabled) return;
    const keys = [
      ...waitingChildren.map((child) => child.key),
      ...pendingItems.map((item) => item.key),
    ];
    const seen = seenKeysRef.current;
    if (seen === null) {
      seenKeysRef.current = new Set(keys);
      return;
    }
    let newest: string | null = null;
    for (const key of keys) {
      if (!seen.has(key)) {
        seen.add(key);
        newest = key;
      }
    }
    if (newest) setPeekKey(newest);
  }, [enabled, pendingItems, waitingChildren]);

  useEffect(() => {
    if (!peekKey) return undefined;
    const timer = setTimeout(() => setPeekKey(null), NEEDS_YOU_PEEK_MS);
    return () => clearTimeout(timer);
  }, [peekKey]);

  const activeIndex = useMemo(() => {
    if (pendingItems.length === 0) return 0;
    if (activeKey) {
      const idx = pendingItems.findIndex((item) => item.key === activeKey);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [activeKey, pendingItems]);

  const activeItem = pendingItems[activeIndex] ?? null;
  const peek = useMemo<CoordinatorNeedsYouPeek | null>(() => {
    if (isOpen || !peekKey) return null;
    const item = pendingItems.find((candidate) => candidate.key === peekKey);
    if (item) return { kind: 'decision', item };
    const child = waitingChildren.find((candidate) => candidate.key === peekKey);
    return child ? { kind: 'waiting', child } : null;
  }, [isOpen, peekKey, pendingItems, waitingChildren]);

  const toggle = useCallback(() => {
    setPeekKey(null);
    setIsOpen((prev) => !prev);
  }, []);

  const open = useCallback((key?: string) => {
    if (key) setActiveKey(key);
    setPeekKey(null);
    setIsOpen(true);
  }, []);

  const close = useCallback(() => {
    setIsOpen(false);
  }, []);

  const dismissPeek = useCallback(() => {
    setPeekKey(null);
  }, []);

  const goPrev = useCallback(() => {
    if (pendingItems.length <= 1) return;
    const prevIdx = (activeIndex - 1 + pendingItems.length) % pendingItems.length;
    setActiveKey(pendingItems[prevIdx]?.key ?? null);
  }, [activeIndex, pendingItems]);

  const goNext = useCallback(() => {
    if (pendingItems.length <= 1) return;
    const nextIdx = (activeIndex + 1) % pendingItems.length;
    setActiveKey(pendingItems[nextIdx]?.key ?? null);
  }, [activeIndex, pendingItems]);

  return {
    isOpen,
    pendingItems,
    waitingChildren,
    totalCount,
    activeIndex,
    activeItem,
    peek,
    toggle,
    open,
    close,
    dismissPeek,
    goPrev,
    goNext,
  };
}

function resolveItemTask(item: PendingCoordinatorDecisionItem | null) {
  const task = item?.card.linkedTasks[0];
  return {
    task,
    number: task ? formatTaskNumber(task.taskNumber) : null,
    title: task?.workItemTitle?.trim() || task?.session?.title?.trim() || null,
  };
}

const firstLine = (body: string): string =>
  body
    .split('\n')
    .map((line) => line.replace(/[*_`#>]/g, '').trim())
    .find(Boolean) ?? '';

/**
 * The Needs-You Dynamic Island, floating centred over the top of the
 * coordinator conversation. It rests as a small ink capsule with the count,
 * springs open to announce a decision that just arrived, and expands into the
 * full decision panel on click. Nothing renders while nothing waits on you.
 */
export function CoordinatorNeedsYouIslandBanner({
  controller,
  onJumpToTurn,
}: {
  controller: CoordinatorNeedsYouController;
  onJumpToTurn?: (turnId: string) => void;
}) {
  const { t } = useTranslation();
  const coordinator = useCoordinatorConversation();
  const [inFlightActionId, setInFlightActionId] = useState<string | null>(null);
  const [draftByKey, setDraftByKey] = useState<Record<string, string>>({});
  const [isSubmittingReply, setIsSubmittingReply] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const {
    isOpen,
    pendingItems,
    waitingChildren,
    totalCount,
    activeIndex,
    activeItem,
    peek,
    close,
    goPrev,
    goNext,
  } = controller;

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('[data-base-ui-portal], [role="menu"]')) {
        return;
      }
      close();
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [close, isOpen]);

  if (!isOpen && totalCount === 0) return null;

  const countLabel = t('projectMode.needsYouIsland.count', {
    count: totalCount,
    defaultValue: '{{count}} need you',
  });

  if (!isOpen) {
    if (peek) {
      const peekTaskNumber =
        peek.kind === 'decision'
          ? resolveItemTask(peek.item).number
          : formatTaskNumber(peek.child.taskNumber);
      const peekText =
        peek.kind === 'decision'
          ? firstLine(peek.item.bubbleBody) || peek.item.card.title
          : peek.child.title;
      const peekEyebrow =
        peek.kind === 'decision'
          ? t('projectMode.needsYouIsland.peekEyebrow', 'Needs your call')
          : t('projectMode.board.statusPermission', 'Waiting for you to approve a request');
      return (
        <div ref={rootRef} {...stylex.props(styles.anchorOverlay)}>
          <button
            type="button"
            data-coordinator-needs-you-btn=""
            data-coordinator-needs-you-peek=""
            aria-label={`${t('projectMode.needsYouIsland.button', 'Needs your input')}: ${peekText}`}
            onClick={() => {
              if (peek.kind === 'decision') controller.open(peek.item.key);
              else {
                controller.dismissPeek();
                coordinator?.openTask(peek.child.sessionId);
              }
            }}
            {...stylex.props(styles.peek)}
          >
            <img
              src={coordinator?.botAvatarUrl || coordinatorIdleAvatarUrl}
              alt=""
              width={32}
              height={32}
              draggable={false}
              {...stylex.props(
                styles.peekAvatar,
                Boolean(coordinator?.botAvatarUrl) && styles.avatarCover
              )}
            />
            <span {...stylex.props(styles.peekBody)}>
              <span {...stylex.props(styles.peekEyebrow)}>
                <span>{peekEyebrow}</span>
                {peekTaskNumber ? <span>· {peekTaskNumber}</span> : null}
              </span>
              <span {...stylex.props(styles.peekTitle)}>{peekText}</span>
            </span>
            <span {...stylex.props(styles.peekAction)}>
              {t('projectMode.needsYouIsland.peekAction', 'View')}
            </span>
          </button>
        </div>
      );
    }
    return (
      <div ref={rootRef} {...stylex.props(styles.anchorOverlay)}>
        <button
          type="button"
          onClick={controller.toggle}
          aria-expanded={false}
          aria-label={`${t('projectMode.needsYouIsland.button', 'Needs your input')} (${totalCount})`}
          data-coordinator-needs-you-btn=""
          {...stylex.props(styles.capsule)}
        >
          <span {...stylex.props(styles.capsuleDot)} aria-hidden="true" />
          <span {...stylex.props(styles.capsuleCount)}>{countLabel}</span>
          <ChevronDown size={13} aria-hidden="true" {...stylex.props(styles.capsuleChevron)} />
        </button>
      </div>
    );
  }

  const currentDraft = activeItem ? (draftByKey[activeItem.key] ?? '') : '';

  const advanceBeforeResolve = () => {
    if (pendingItems.length <= 1) return;
    const nextIdx = activeIndex + 1 < pendingItems.length ? activeIndex + 1 : activeIndex - 1;
    const nextCandidate = pendingItems[nextIdx];
    if (nextCandidate) {
      if (nextIdx > activeIndex) goNext();
      else goPrev();
    }
  };

  const handleSelectAction = (action: CoordinatorActionSpec) => {
    if (!activeItem || !coordinator?.onExecuteBubbleAction) return;
    setInFlightActionId(action.id);
    Promise.resolve(
      coordinator.onExecuteBubbleAction({
        turnId: activeItem.turnId,
        bubbleId: activeItem.bubbleId,
        bubbleBody: activeItem.bubbleBody,
        bubbleReplyTo: activeItem.bubbleReplyTo,
        activeThreadRootId: coordinator.activeThreadRootId,
        cardKind: activeItem.card.kind,
        action,
      })
    )
      .then(() => {
        advanceBeforeResolve();
      })
      .finally(() => {
        setInFlightActionId((prev) => (prev === action.id ? null : prev));
      });
  };

  const handleSkipForNow = () => {
    if (!activeItem || !coordinator?.onDismissBubbleCard) return;
    setInFlightActionId('__dismiss__');
    Promise.resolve(
      coordinator.onDismissBubbleCard({
        turnId: activeItem.turnId,
        bubbleId: activeItem.bubbleId,
      })
    )
      .then(() => {
        advanceBeforeResolve();
      })
      .finally(() => {
        setInFlightActionId((prev) => (prev === '__dismiss__' ? null : prev));
      });
  };

  const handleSubmitCustomReply = async () => {
    if (!activeItem || !coordinator?.onSubmitCardFeedback) return;
    const trimmed = currentDraft.trim();
    if (!trimmed || isSubmittingReply) return;
    setIsSubmittingReply(true);
    try {
      const ok = await coordinator.onSubmitCardFeedback({
        turnId: activeItem.turnId,
        bubbleId: activeItem.bubbleId,
        cardTitle: activeItem.card.title,
        bubbleBody: activeItem.bubbleBody,
        bubbleReplyTo: activeItem.bubbleReplyTo,
        activeThreadRootId: coordinator.activeThreadRootId,
        feedback: trimmed,
      });
      if (ok) {
        setDraftByKey((prev) => {
          const next = { ...prev };
          delete next[activeItem.key];
          return next;
        });
        advanceBeforeResolve();
      }
    } finally {
      setIsSubmittingReply(false);
    }
  };

  const activeTask = resolveItemTask(activeItem);
  const canOpenTask = Boolean(activeTask.task?.session);

  return (
    <div ref={rootRef} {...stylex.props(styles.anchorOverlay)}>
      <div
        role="dialog"
        aria-label={t('projectMode.needsYouIsland.button', 'Needs your input')}
        data-coordinator-needs-you-island=""
        {...stylex.props(styles.panel)}
      >
        <div {...stylex.props(styles.topBar)}>
          <div {...stylex.props(styles.titleGroup)}>
            <img
              src={coordinator?.botAvatarUrl || coordinatorIdleAvatarUrl}
              alt=""
              width={28}
              height={28}
              draggable={false}
              {...stylex.props(
                styles.panelAvatar,
                Boolean(coordinator?.botAvatarUrl) && styles.avatarCover
              )}
            />
            <div {...stylex.props(styles.titleText)}>
              <span {...stylex.props(styles.eyebrow)}>
                {pendingItems.length > 1
                  ? `${t('projectMode.needsYouIsland.button', 'Needs your input')} · ${activeIndex + 1} / ${pendingItems.length}`
                  : t('projectMode.needsYouIsland.button', 'Needs your input')}
              </span>
              {activeTask.number || activeTask.title ? (
                <button
                  type="button"
                  disabled={!canOpenTask}
                  title={activeTask.title ?? undefined}
                  onClick={() => {
                    if (activeTask.task?.session) coordinator?.openTask(activeTask.task.session.id);
                  }}
                  {...stylex.props(styles.taskLine, !canOpenTask && styles.taskLineStatic)}
                >
                  {activeTask.number ? (
                    <span {...stylex.props(styles.taskNum)}>{activeTask.number}</span>
                  ) : null}
                  {activeTask.title ? (
                    <span {...stylex.props(styles.taskTitle)}>{activeTask.title}</span>
                  ) : null}
                </button>
              ) : activeItem ? (
                <span {...stylex.props(styles.taskLine, styles.taskLineStatic)}>
                  <span {...stylex.props(styles.taskTitle)}>{activeItem.card.title}</span>
                </span>
              ) : null}
            </div>
          </div>

          <div {...stylex.props(styles.topRight)}>
            {activeItem && onJumpToTurn ? (
              <Button
                size="small"
                variant="ghost"
                onClick={() => {
                  onJumpToTurn(activeItem.turnId);
                  close();
                }}
              >
                <CornerDownRight size={13} aria-hidden="true" />
                {t('projectMode.needsYouIsland.jumpToMessage', 'Jump to message')}
              </Button>
            ) : null}
            {pendingItems.length > 1 ? (
              <>
                <Button
                  icon
                  size="small"
                  variant="ghost"
                  onClick={goPrev}
                  title={t('projectMode.needsYouIsland.prev', 'Previous')}
                  aria-label={t('projectMode.needsYouIsland.prev', 'Previous')}
                >
                  <ChevronLeft size={15} aria-hidden="true" />
                </Button>
                <Button
                  icon
                  size="small"
                  variant="ghost"
                  onClick={goNext}
                  title={t('projectMode.needsYouIsland.next', 'Next')}
                  aria-label={t('projectMode.needsYouIsland.next', 'Next')}
                >
                  <ChevronRight size={15} aria-hidden="true" />
                </Button>
              </>
            ) : null}
            <Button
              icon
              size="small"
              variant="ghost"
              onClick={close}
              title={t('common.close', 'Close')}
              aria-label={t('common.close', 'Close')}
            >
              <X size={15} aria-hidden="true" />
            </Button>
          </div>
        </div>

        {!activeItem ? null : (
          <>
            <div {...stylex.props(styles.bubbleQuoteBox)} data-coordinator-island-quote="">
              <MarkdownRenderer text={activeItem.bubbleBody} size="sm" isStreaming={false} flush />
            </div>

            <CoordinatorDecisionOptionsList
              layout="list"
              actions={activeItem.card.actions}
              inFlightId={inFlightActionId}
              onSelectAction={coordinator?.onExecuteBubbleAction ? handleSelectAction : undefined}
              onSkipForNow={coordinator?.onDismissBubbleCard ? handleSkipForNow : undefined}
            />

            <div {...stylex.props(styles.composerRow)}>
              <textarea
                rows={1}
                value={currentDraft}
                disabled={isSubmittingReply || Boolean(inFlightActionId)}
                placeholder={t(
                  'projectMode.needsYouIsland.inputPlaceholder',
                  'None of these? Type your own reply to this message…'
                )}
                onChange={(event) => {
                  const val = event.target.value;
                  setDraftByKey((prev) => ({ ...prev, [activeItem.key]: val }));
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !isImeComposingKeyboardEvent(event)
                  ) {
                    event.preventDefault();
                    void handleSubmitCustomReply();
                  }
                }}
                {...stylex.props(styles.composerField)}
              />
              <Button
                icon
                size="small"
                shape="pill"
                variant="primary"
                disabled={!currentDraft.trim() || isSubmittingReply || Boolean(inFlightActionId)}
                onClick={() => void handleSubmitCustomReply()}
                title={t('projectMode.needsYouIsland.sendReply', 'Send reply')}
                aria-label={t('projectMode.needsYouIsland.sendReply', 'Send reply')}
              >
                {isSubmittingReply ? (
                  <Spinner label={null} {...stylex.props(styles.spinner)} />
                ) : (
                  <ArrowUp size={15} aria-hidden="true" />
                )}
              </Button>
            </div>
          </>
        )}

        {waitingChildren.length > 0 ? (
          <div {...stylex.props(styles.waitingSection)} data-coordinator-island-waiting="">
            <span {...stylex.props(styles.waitingHeading)}>
              {t('projectMode.board.statusPermission', 'Waiting for you to approve a request')}
            </span>
            {waitingChildren.map((child) => (
              <button
                key={child.key}
                type="button"
                onClick={() => {
                  close();
                  coordinator?.openTask(child.sessionId);
                }}
                {...stylex.props(styles.waitingRow)}
              >
                <Hand size={13} aria-hidden="true" {...stylex.props(styles.waitingIcon)} />
                {child.taskNumber !== null ? (
                  <span {...stylex.props(styles.taskNum)}>
                    {formatTaskNumber(child.taskNumber)}
                  </span>
                ) : null}
                <span {...stylex.props(styles.taskTitle)}>{child.title}</span>
                <ChevronRight
                  size={14}
                  aria-hidden="true"
                  {...stylex.props(styles.waitingChevron)}
                />
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
